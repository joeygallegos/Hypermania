const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { randomUUID } = require("node:crypto");

async function listen(server) { server.listen(0, "127.0.0.1"); await once(server, "listening"); return `http://127.0.0.1:${server.address().port}`; }
const frame = (delta, finish_reason = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`;
const terminal = frame({}, "stop") + "data: [DONE]\n\n";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fixture(t, { vision = false, legacyCapabilities = false, showFailure = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "hypermania-backend-"));
  const calls = [];
  const closed = new Set();
  const releases = new Map();
  async function mock(name, req, res) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    if (req.url === "/v1/models") {
      res.end(JSON.stringify({ data: [{ id: "mock-model", ...(legacyCapabilities ? {} : { architecture: { input_modalities: vision ? ["text", "image"] : ["text"] } }) }] })); return;
    }
    if (req.url === "/props") { res.end(JSON.stringify({ modalities: { vision } })); return; }
    if (req.url === "/api/tags") { res.end(JSON.stringify({ models: [{ name: "mock-model" }] })); return; }
    if (req.url === "/api/show") {
      if (showFailure) { res.writeHead(500); res.end('{"error":"Metadata unavailable"}'); }
      else res.end(JSON.stringify({ capabilities: ["completion"] }));
      return;
    }
    const prompt = body.messages?.at(-1)?.content;
    calls.push({ name, route: req.url, body, prompt });
    res.once("close", () => closed.add(prompt));
    if (prompt === "hold-headers") return;
    if (prompt === "shared-progress") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      releases.set("reasoning", () => res.write(frame({ reasoning_content: "private thought" })));
      releases.set("answer", () => res.write(frame({ content: "private answer" })));
      releases.set("done", () => res.end(terminal));
      return;
    }
    if (prompt === "http-error") { res.writeHead(500); res.end('{"error":{"message":"PRIVATE_SENTINEL"}}'); return; }
    if (req.url === "/api/chat") {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.end('{"message":{"content":"Ollama answer"},"done":true}\n'); return;
    }
    res.writeHead(200, { "Content-Type": prompt === "wrong-type" ? "application/json" : "text/event-stream" });
    if (prompt === "malformed") { res.end("data: PRIVATE_SENTINEL\n\n"); return; }
    if (prompt === "sse-error") { res.end('data: {"error":{"message":"PRIVATE_SENTINEL"}}\n\n'); return; }
    if (prompt === "truncated") { res.end(frame({ content: "partial" })); return; }
    if (prompt === "hold-stream") { res.write(frame({ content: "partial" })); return; }
    if (prompt === "reasoning-only") { res.end(frame({ reasoning_content: "Consider the facts." }) + terminal); return; }
    res.write(frame({ reasoning_content: "Reason 🙂" }) + frame({ content: "First" }));
    if (prompt === "incremental") {
      releases.set(prompt, () => res.end(frame({ content: " second" }) + terminal)); return;
    }
    res.end(frame({ content: " answer" }) + terminal);
  }
  const a = http.createServer((req, res) => mock("A", req, res));
  const b = http.createServer((req, res) => mock("B", req, res));
  const aBase = await listen(a);
  const bBase = await listen(b);
  const reservation = http.createServer();
  const base = await listen(reservation);
  await new Promise((resolve) => reservation.close(resolve));
  const logFile = path.join(directory, "test.log");
  const child = spawn(process.execPath, [path.resolve(__dirname, "../server.js")], {
    env: { ...process.env, PORT: new URL(base).port, HYPERMANIA_DATA_FILE: path.join(directory, "test.sqlite"),
      HYPERMANIA_LOG_FILE: logFile, OLLAMA_BASE: bBase, LLAMA_CPP_BASE: aBase, HYPERMANIA_ORIGIN: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode === null) { const exited = once(child, "exit"); child.kill(); await exited; }
    for (const server of [a, b]) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`Startup timed out: ${output}`)), 5000);
    child.stdout.on("data", (chunk) => { output += chunk; if (output.includes("Writing debug log")) { clearTimeout(timer); resolve(); } });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Exited ${code}: ${output}`)); });
  });
  async function request(route, method = "GET", payload, headers = {}) {
    return fetch(base + route, { method, headers: { "Content-Type": "application/json", ...headers }, body: payload === undefined ? undefined : JSON.stringify(payload) });
  }
  async function config(changes) {
    const headers = { "X-Hypermania-Storage": "1" };
    const current = await (await request("/api/inference/config", "GET", undefined, headers)).json();
    const saved = await request("/api/inference/config", "PUT", { revision: current.revision, mutationId: randomUUID(), value: { ...current.value, ...changes } }, headers);
    assert.equal(saved.status, 200);
    return saved.json();
  }
  await config({ backend: "llama.cpp" });
  async function turn(model = "mock-model", id = randomUUID()) {
    const response = await request("/api/inference/turns", "POST", { id, model });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }
  async function start(turnId, prompt, overrides = {}) {
    const body = { turnId, model: "mock-model", messages: [{ role: "user", content: prompt }], ...overrides };
    const response = await request("/api/chat/jobs", "POST", body);
    assert.equal(response.status, 202, await response.clone().text());
    return response.json();
  }
  async function wait(id, predicate = (job) => job.status !== "running") {
    for (let attempt = 0; attempt < 100; attempt++) {
      const job = await (await request(`/api/chat/jobs/${id}`)).json();
      if (predicate(job)) return job;
      await pause(10);
    }
    throw new Error("Timed out waiting for job");
  }
  return { request, config, turn, start, wait, calls, closed, releases, aBase, bBase, logFile };
}

test("a second browser can discover a saved prompt and track its job without receiving job handles or output", async (t) => {
  const f = await fixture(t);
  const turn = await f.turn();
  const id = randomUUID();
  const storageHeaders = { "X-Hypermania-Storage": "1" };
  const chatRoute = `/api/storage/conversations/${id}`;
  const listRoute = "/api/storage/conversations?progress=1";
  const date = new Date().toISOString();
  const summary = { id, title: "Phone chat", model: "mock-model", createdAt: date, updatedAt: date, revision: 0 };
  const prompt = { role: "user", content: "shared-progress" };
  const payload = { summary, revision: 0, mutationId: randomUUID(), schemaVersion: 2, history: [prompt], documents: [], blobLengths: {} };
  const saved = await f.request(chatRoute, "PUT", payload, storageHeaders);
  assert.equal(saved.status, 200);
  const savedChat = { id, revision: 1 };
  const crossSite = await f.request("/api/chat/jobs", "POST", { savedChat, turnId: turn.id }, { Origin: "https://example.org" });
  assert.equal(crossSite.status, 403);
  assert.equal((await f.request(listRoute)).status, 403);

  const job = await f.start(turn.id, prompt.content, { savedChat });
  const fromDesktop = async () => (await (await f.request(listRoute, "GET", undefined, storageHeaders)).json())[0];
  const waitForPhase = async (phase) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const chat = await fromDesktop();
      if (chat.progress === phase) return chat;
      await pause(10);
    }
    assert.fail(`Never observed ${phase}`);
  };
  assert.equal((await fromDesktop()).progress, "waiting");
  const opened = await (await f.request(chatRoute, "GET", undefined, storageHeaders)).json();
  assert.deepEqual(opened.history, [prompt]);
  for (let attempt = 0; attempt < 100 && !f.releases.has("reasoning"); attempt++) await pause(10);
  assert.ok(f.releases.has("reasoning"), "the phone job reached the model server");
  f.releases.get("reasoning")();
  await waitForPhase("thinking");
  f.releases.get("answer")();
  const running = await waitForPhase("generating");
  assert.equal(running.id, id);
  assert.equal(running.revision, 1);
  assert.doesNotMatch(JSON.stringify(running), /private (?:answer|thought)/);
  assert.ok(!JSON.stringify(running).includes(job.id));
  assert.equal(f.calls[0].body.savedChat, undefined);
  f.releases.get("done")();
  await waitForPhase("complete");

  const answer = { role: "assistant", content: "private answer" };
  const completed = await f.request(chatRoute, "PUT", { ...payload, revision: 1, summary: { ...summary, revision: 1 },
    mutationId: randomUUID(), history: [prompt, answer] }, storageHeaders);
  assert.equal(completed.status, 200);
  assert.equal((await fromDesktop()).progress, undefined);
  assert.deepEqual((await (await f.request(chatRoute, "GET", undefined, storageHeaders)).json()).history, [prompt, answer]);
});

test("llama jobs translate streaming and survive lost acknowledgments and offset reconnection", async (t) => {
  const f = await fixture(t);
  const turn = await f.turn();
  const jobId = randomUUID();
  const first = await f.start(turn.id, "incremental", { jobId, options: { num_ctx: 8192, num_predict: 256 } });
  const partial = await f.wait(first.id, (job) => job.data.includes("First"));
  assert.equal(partial.status, "running");
  assert.equal((await f.start(turn.id, "incremental", { jobId, options: { num_ctx: 8192, num_predict: 256 } })).id, first.id);
  assert.equal(f.calls.length, 1);
  await f.config({ llamaCppBase: f.bBase });
  f.releases.get("incremental")();
  const final = await f.wait(first.id);
  assert.equal(final.status, "complete");
  assert.equal(final.backend, "llama.cpp");
  const missed = await (await f.request(`/api/chat/jobs/${first.id}?offset=${partial.offset}`)).json();
  assert.equal(partial.data + missed.data, final.data);
  const records = final.data.trim().split("\n").map(JSON.parse);
  assert.equal(records.map((record) => record.message?.content || "").join(""), "First second");
  assert.equal(records.map((record) => record.message?.thinking || "").join(""), "Reason 🙂");
  assert.equal(f.calls[0].body.max_tokens, 256);
  assert.equal(f.calls[0].body.num_ctx, undefined);
  assert.equal(f.calls[0].body.turnId, undefined);
  assert.equal(f.calls[0].name, "A", "an endpoint edit cannot move a running stream");
  const nextTurn = await f.turn();
  const nextJob = await f.start(nextTurn.id, "new endpoint");
  assert.equal((await f.wait(nextJob.id)).status, "complete");
  assert.equal(f.calls.at(-1).name, "B");
});

test("all follow-up stages stay pinned while subsequent turns use changed backend settings", async (t) => {
  const f = await fixture(t);
  const turn = await f.turn();
  const initial = await f.start(turn.id, "reasoning-only");
  assert.equal((await f.wait(initial.id)).status, "complete");
  await f.config({ backend: "ollama", llamaCppBase: f.bBase });
  assert.deepEqual(await f.turn("mock-model", turn.id), turn, "lost reservation acknowledgments keep the original snapshot");
  const polished = await f.start(turn.id, "polish", { think: false });
  assert.equal((await f.wait(polished.id)).status, "complete");
  assert.equal(f.calls.at(-1).name, "A");
  assert.equal(f.calls.at(-1).route, "/v1/chat/completions");
  assert.equal(f.calls.at(-1).body.reasoning_effort, "none");
  const next = await f.turn();
  assert.equal(next.backend, "ollama");
  const nextJob = await f.start(next.id, "next turn");
  assert.equal((await f.wait(nextJob.id)).status, "complete");
  assert.equal(f.calls.at(-1).name, "B");
  assert.equal(f.calls.at(-1).route, "/api/chat");
  assert.equal((await f.request("/api/chat/jobs", "POST", { turnId: turn.id, model: "different" })).status, 400);
});

for (const prompt of ["hold-headers", "hold-stream"]) {
  test(`Stop aborts llama.cpp ${prompt} and remains idempotent`, async (t) => {
    const f = await fixture(t);
    const turn = await f.turn();
    const job = await f.start(turn.id, prompt);
    for (let attempt = 0; attempt < 100 && !f.calls.length; attempt++) await pause(10);
    assert.equal(f.calls.length, 1);
    assert.equal((await (await f.request(`/api/chat/jobs/${job.id}/cancel`, "POST")).json()).status, "canceled");
    assert.equal((await (await f.request(`/api/chat/jobs/${job.id}/cancel`, "POST")).json()).status, "canceled");
    for (let attempt = 0; attempt < 100 && !f.closed.has(prompt); attempt++) await pause(10);
    assert.equal(f.closed.has(prompt), true);
    assert.equal((await f.wait(job.id)).status, "canceled");
  });
}

test("llama errors fail visibly without fallback, leaked upstream text or Ollama diagnostics", async (t) => {
  const f = await fixture(t);
  const turn = await f.turn();
  for (const prompt of ["http-error", "malformed", "truncated", "sse-error", "wrong-type"]) {
    const job = await f.start(turn.id, prompt);
    const result = await f.wait(job.id);
    assert.equal(result.status, "failed");
    assert.equal(result.ollamaError, undefined);
    assert.equal(result.error.includes("PRIVATE_SENTINEL"), false);
    if (prompt === "http-error") assert.equal(result.upstreamStatus, 500);
  }
  assert.equal(f.calls.every((call) => call.name === "A"), true);
  assert.equal(fs.readFileSync(f.logFile, "utf8").includes("PRIVATE_SENTINEL"), false);
});

test("model discovery rejects unavailable models, stale settings and unsupported uploaded images", async (t) => {
  const f = await fixture(t);
  const models = await (await f.request("/api/inference/models")).json();
  assert.equal(models.backend, "llama.cpp");
  assert.equal(models.models[0].name, "mock-model");
  for (const id of [[randomUUID()], {}, 1, null]) {
    assert.equal((await f.request("/api/inference/turns", "POST", { id, model: "mock-model" })).status, 400);
  }
  assert.equal((await f.request("/api/inference/turns", "POST", { id: randomUUID(), model: "missing" })).status, 400);
  assert.equal((await f.request("/api/inference/turns", "POST", { id: randomUUID(), model: "mock-model", revision: 0 })).status, 409);
  const turn = await f.turn();
  const job = await f.start(turn.id, "image", { messages: [{ role: "user", content: "Image", images: ["iVBORw0KGgo="] }] });
  assert.match((await f.wait(job.id)).error, /does not support image/);
  assert.equal(f.calls.length, 0);
});

test("legacy llama capability discovery accepts mocked PDF page images only when vision is reported", async (t) => {
  const f = await fixture(t, { vision: true, legacyCapabilities: true });
  const turn = await f.turn();
  assert.equal(turn.capabilities.includes("vision"), true);
  const job = await f.start(turn.id, "PDF", { messages: [{ role: "user", content: "PDF page", images: ["iVBORw0KGgo="] }] });
  assert.equal((await f.wait(job.id)).status, "complete");
  assert.equal(f.calls[0].body.messages[0].content[1].image_url.url, "data:image/png;base64,iVBORw0KGgo=");
  assert.equal((await f.request(`/api/inference/turns/${turn.id}`, "DELETE")).status, 200);
  assert.equal((await f.request("/api/chat/jobs", "POST", { turnId: turn.id, model: "mock-model" })).status, 409);
});

test("Ollama text continues when show fails, while unknown image/thinking controls stay disabled", async (t) => {
  const f = await fixture(t, { showFailure: true });
  await f.config({ backend: "ollama" });
  const turn = await f.turn();
  assert.deepEqual(turn.capabilities, []);
  const text = await f.start(turn.id, "text only", { think: true });
  assert.equal((await f.wait(text.id)).status, "complete");
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].route, "/api/chat");
  assert.equal(f.calls[0].body.think, undefined);
  const image = await f.start(turn.id, "image", { messages: [{ role: "user", content: "Image", images: ["iVBORw0KGgo="] }] });
  assert.match((await f.wait(image.id)).error, /Image support could not be verified/);
  assert.equal(f.calls.length, 1, "unverified images never reach inference");
  assert.equal((await f.request("/api/inference/turns", "POST", { id: randomUUID(), model: "missing" })).status, 400);
});
