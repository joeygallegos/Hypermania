const { test } = require("node:test");
const assert = require("node:assert/strict");
const { llamaRequest, llamaRecords, modelInfo } = require("../inference-backend");

const snapshot = { backend: "llama.cpp", model: "model", capabilities: ["completion", "vision"] };
const event = (delta, finish_reason = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\r\n\r\n`;
const complete = event({}, "stop") + "data: [DONE]\r\n\r\n";

test("Ollama capability annotations query show directly without repeated model lists or cross-endpoint caching", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push({ url: String(url), body: JSON.parse(options.body) });
    return new Response(JSON.stringify({ capabilities: ["completion"] }));
  });
  for (const model of ["one", "two", "three"]) {
    await modelInfo({ backend: "ollama", ollamaBase: "http://first.local" }, model);
  }
  await modelInfo({ backend: "ollama", ollamaBase: "http://second.local" }, "one");
  assert.deepEqual(requests.map((request) => request.url), [
    "http://first.local/api/show", "http://first.local/api/show", "http://first.local/api/show", "http://second.local/api/show",
  ]);
  assert.deepEqual(requests.map((request) => request.body.model), ["one", "two", "three", "one"]);
});
async function decode(text, size = 1) {
  const bytes = Buffer.isBuffer(text) ? text : Buffer.from(text);
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += size) controller.enqueue(bytes.subarray(offset, offset + size));
      controller.close();
    }, cancel() { cancelled = true; },
  });
  const records = [];
  for await (const record of llamaRecords(stream)) records.push(JSON.parse(record.toString()));
  return { records, cancelled };
}

test("llama requests translate images, sampling and output limits without context or local provenance", () => {
  const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64");
  const result = llamaRequest({ model: "model", messages: [
    { role: "system", content: "Instruction" }, { role: "user", content: "Page", images: [image], documentIds: ["local"] },
    { role: "assistant", content: "Earlier answer", model: "older-model", backend: "ollama", thinking: "private reasoning" },
  ], options: { num_ctx: 8192, num_predict: 256, temperature: 0.2, top_p: 0.9, seed: 42 }, think: false }, snapshot);
  assert.equal(result.max_tokens, 256);
  assert.equal(result.temperature, 0.2);
  assert.equal(result.reasoning_effort, "none");
  assert.equal(result.num_ctx, undefined);
  assert.equal(result.options, undefined);
  assert.deepEqual(result.messages[2], { role: "assistant", content: "Earlier answer" });
  assert.equal(result.messages[1].content[1].image_url.url, `data:image/png;base64,${image}`);
  for (const images of [["http://localhost/private"], ["/private/image.png"], ["AAAA"], [null]]) {
    assert.throws(() => llamaRequest({ model: "model", messages: [{ role: "user", content: "", images }] }, snapshot));
  }
  assert.throws(() => llamaRequest({ model: "other", messages: [] }, snapshot), /differs/);
  assert.throws(() => llamaRequest({ model: "model", messages: [{ role: "user", content: "", images: [image] }] },
    { ...snapshot, capabilities: [] }), /does not support image/);
});

test("fragmented UTF-8 SSE preserves reasoning and content and converts terminal markers", async () => {
  const text = ": heartbeat\r\n\r\n" + event({ role: "assistant" }) + event({ reasoning_content: "Consider 🙂" })
    + event({ content: "Answer 🙂" }) + event({}, "stop")
    + 'data: {"choices":[],"usage":{"completion_tokens":2}}\r\n\r\n' + "data: [DONE]\r\n\r\n";
  for (const size of [1, 2, 7, 1024]) {
    const { records } = await decode(text, size);
    assert.equal(records.map((record) => record.message?.thinking || "").join(""), "Consider 🙂");
    assert.equal(records.map((record) => record.message?.content || "").join(""), "Answer 🙂");
    assert.equal(records.at(-1).done, true);
  }
});

test("SSE supports multiline data and both LF and CR event separators", async () => {
  const text = 'data: {"choices":\ndata: [{"delta":{"content":"ok"},"finish_reason":null}]}\n\n' + complete;
  assert.equal((await decode(text)).records[0].message.content, "ok");
  assert.equal((await decode((event({ content: "ok" }) + complete).replace(/\r\n/g, "\r"))).records[0].message.content, "ok");
});

test("malformed, truncated, tool-call, oversized and error streams fail without exposing upstream text", async () => {
  const sentinel = "PRIVATE_OUTPUT_SENTINEL";
  for (const text of [
    `data: ${sentinel}\n\n`, `data: {"error":{"message":"${sentinel}"}}\n\n`,
    event({ content: sentinel }), event({}, "stop"), "data: [DONE]\n\n", "", "data: {}\n\n",
    event({ content: [] }) + complete, event([]) + complete, event({ role: "user" }) + complete,
    event({ tool_calls: [{}] }) + complete, event({ function_call: {} }) + complete,
    event({}, "tool_calls") + "data: [DONE]\n\n", `data: ${"x".repeat(262145)}`,
    "data:\n".repeat(45000), Buffer.from([255, 10, 10]),
  ]) {
    await assert.rejects(() => decode(text, 1024), (error) => error.code === "LLAMA_STREAM_ERROR" && !error.message.includes(sentinel));
  }
});

test("a complete stream closes a still-open upstream and a length finish remains a successful response", async () => {
  let cancelled = false;
  const stream = new ReadableStream({ start(controller) { controller.enqueue(Buffer.from(event({ content: "limited" }, "length") + "data: [DONE]\n\n")); },
    cancel() { cancelled = true; } });
  const records = [];
  for await (const record of llamaRecords(stream)) records.push(JSON.parse(record.toString()));
  assert.equal(cancelled, true);
  assert.equal(records.at(-1).done, true);
  assert.equal(records.at(-1).done_reason, "length");
});
