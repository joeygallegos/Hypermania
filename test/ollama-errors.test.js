const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeOllamaError, isOllamaContextOverflow } = require("../public/ollama-errors");
const { readOllamaError } = require("../ollama-error-response");

function response(text) {
  return { body: new ReadableStream({ start(controller) { controller.enqueue(Buffer.from(text)); controller.close(); } }) };
}

test("upstream detail text is bounded, literal, and stripped of unsafe controls", () => {
  assert.equal(normalizeOllamaError("  failed\r\nE:\\Models\\file\u0000\u001b  "), "failed\nE:\\Models\\file");
  assert.equal(normalizeOllamaError("<script>literal</script>"), "<script>literal</script>");
  assert.equal(normalizeOllamaError("X".repeat(5000)).length, 2000);
  assert.match(normalizeOllamaError("X".repeat(5000)), /Details truncated/);
  for (const value of [null, {}, [], 12]) assert.equal(normalizeOllamaError(value), "");
});

test("HTTP errors capture only a top-level string error field and fall back for arbitrary bodies", async () => {
  assert.equal(await readOllamaError(response('{"error":"Model failed 🙂","other":"PRIVATE"}')), "Model failed 🙂");
  for (const text of ["<html>upstream failure</html>", "{bad JSON", '{"error":{"message":"private"}}', '{"message":"private"}', "null"]) {
    assert.equal(await readOllamaError(response(text)), "");
  }
  const bounded = await readOllamaError(response(JSON.stringify({ error: "A".repeat(4000) })));
  assert.equal(bounded.length, 2000);
  assert.equal(await readOllamaError(response(JSON.stringify({ error: "A".repeat(70 * 1024) }))), "");
});

test("context recovery guidance is limited to Ollama's context-overflow response", () => {
  const overflow = "request (41544 tokens) exceeds the available context size (32768 tokens)";
  assert.equal(isOllamaContextOverflow(400, `${overflow}, try increasing it`), true);
  assert.equal(isOllamaContextOverflow(400, overflow), true);
  assert.equal(isOllamaContextOverflow(500, overflow), false);
  assert.equal(isOllamaContextOverflow(400, "model not found"), false);
  assert.equal(isOllamaContextOverflow(400, `unrelated error: ${overflow}`), false);
});

test("a stalled or broken error response cannot prevent failure reporting", async () => {
  let canceled = false;
  const body = new ReadableStream({ cancel() { canceled = true; } });
  assert.equal(await readOllamaError({ body }, 10), "");
  await Promise.resolve();
  assert.equal(canceled, true);
  const broken = new ReadableStream({ start(controller) { controller.error(new Error("PRIVATE")); } });
  assert.equal(await readOllamaError({ body: broken }), "");
  assert.equal(await readOllamaError({}), "");
});
