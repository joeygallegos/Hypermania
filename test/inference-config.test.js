const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { createStorageApi } = require("../storage-api");
const { environmentConfig, normalizeConfig } = require("../inference-config");

function fixture(t, publicOrigin) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "hypermania-inference-"));
  const filename = path.join(directory, "test.sqlite");
  let body;
  let limit;
  const options = { filename, publicOrigin, log: async () => {}, readBody: async (_req, max) => {
    limit = max;
    if (body.length > max) throw Object.assign(new Error("Too large"), { statusCode: 413 });
    return Buffer.from(body);
  } };
  let handle = createStorageApi(options);
  t.after(() => { handle.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return {
    reopen() { handle.close(); handle = createStorageApi(options); },
    config() { return handle.inferenceConfig(); },
    async request({ method = "GET", route = "/api/inference/config", payload, headers = {}, address = "127.0.0.1" } = {}) {
      body = typeof payload === "string" ? payload : JSON.stringify(payload);
      const result = {};
      await handle({ method, url: route, socket: { remoteAddress: address },
        headers: { host: "localhost:3111", "content-type": "application/json", "x-hypermania-storage": "1", ...headers } },
      { writeHead(status, responseHeaders) { result.status = status; result.headers = responseHeaders; },
        end(content) { result.body = JSON.parse(content); } });
      result.limit = limit;
      return result;
    },
  };
}

test("inference settings persist independently, reject conflicts, and safely replay lost acknowledgments", async (t) => {
  const f = fixture(t);
  const initial = (await f.request()).body;
  assert.deepEqual(initial, { revision: 0, value: environmentConfig() });
  const value = { backend: "ollama", ollamaBase: "http://ollama.lan:11434/", llamaCppBase: "http://127.0.0.1:8081" };
  const payload = { revision: 0, mutationId: randomUUID(), value };
  const saved = await f.request({ method: "PUT", payload });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.revision, 1);
  assert.equal(saved.body.value.ollamaBase, "http://ollama.lan:11434");
  assert.equal(saved.headers["Access-Control-Allow-Origin"], undefined);
  assert.equal(saved.headers["Cache-Control"], "no-store");
  f.reopen();
  assert.deepEqual(f.config(), saved.body);
  assert.deepEqual((await f.request({ method: "PUT", payload })).body, saved.body);
  assert.equal((await f.request({ method: "PUT", payload: { ...payload, mutationId: randomUUID() } })).status, 409);
  const prefs = await f.request({ route: "/api/storage/preferences" });
  assert.equal(prefs.body.revision, 0);
  assert.equal(prefs.body.value.ollamaBase, undefined);
  assert.equal((await f.request({ method: "PUT", payload: { ...payload, revision: 1, mutationId: randomUUID() } })).body.revision, 1);
});

test("saved configuration takes precedence even over invalid environment defaults", async (t) => {
  const f = fixture(t);
  const value = environmentConfig({ OLLAMA_BASE: "http://saved.lan:11434", LLAMA_CPP_BASE: "http://saved.lan:8080" });
  await f.request({ method: "PUT", payload: { revision: 0, mutationId: randomUUID(), value } });
  const previous = process.env.OLLAMA_BASE;
  try {
    process.env.OLLAMA_BASE = "invalid";
    f.reopen();
    assert.deepEqual(f.config().value, value);
  } finally {
    if (previous === undefined) delete process.env.OLLAMA_BASE;
    else process.env.OLLAMA_BASE = previous;
  }
});

test("configuration mutations enforce local, same-origin JSON access before writing", async (t) => {
  const f = fixture(t);
  const payload = { revision: 0, mutationId: randomUUID(), value: environmentConfig() };
  for (const options of [
    { address: "192.168.1.2", headers: { "x-forwarded-for": "127.0.0.1" } },
    { headers: { origin: "https://evil.example" } },
    { headers: { "sec-fetch-site": "cross-site" } },
    { headers: { "x-hypermania-storage": "" } },
    { headers: { host: "evil.example:3111", origin: "http://evil.example:3111", "sec-fetch-site": "same-origin" } },
  ]) {
    assert.equal((await f.request({ method: "PUT", payload, ...options })).status, 403);
  }
  assert.equal((await f.request({ method: "PUT", payload, headers: { "content-type": "text/plain" } })).status, 415);
  assert.equal((await f.request({ method: "PUT", payload: "{" })).status, 400);
  assert.equal((await f.request({ method: "PUT", payload: " ".repeat(16385) })).status, 413);
  assert.equal((await f.request({ method: "OPTIONS" })).status, 405);
  assert.equal(f.config().revision, 0);
  assert.equal((await f.request({ method: "PUT", payload, headers: { origin: "http://localhost:3111" } })).status, 200);
});

test("legacy Ollama configuration shares durable values and invalidates modern stale edits", async (t) => {
  const f = fixture(t);
  const route = "/api/ollama/config";
  const response = await f.request({ route, method: "POST", headers: { "x-hypermania-storage": "" },
    payload: { ollamaBase: "http://legacy.lan:11434" } });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { ollamaBase: "http://legacy.lan:11434" });
  f.reopen();
  assert.deepEqual((await f.request({ route, headers: { "x-hypermania-storage": "" } })).body, response.body);
  assert.equal((await f.request({ route, method: "POST", payload: { ollamaBase: "http://other.lan" },
    headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal((await f.request({ method: "PUT", payload: { revision: 0, mutationId: randomUUID(), value: environmentConfig() } })).status, 409);
});

test("explicit origins permit trusted aliases without trusting forwarded headers", async (t) => {
  const f = fixture(t, "http://trusted.example:3111");
  const payload = { revision: 0, mutationId: randomUUID(), value: environmentConfig() };
  assert.equal((await f.request({ method: "PUT", payload, headers: { origin: "http://evil.example:3111",
    host: "evil.example:3111", "x-forwarded-host": "trusted.example:3111" } })).status, 403);
  assert.equal((await f.request({ method: "PUT", payload, headers: { origin: "http://trusted.example:3111",
    host: "trusted.example:3111" } })).status, 200);
});

test("endpoint validation rejects credentials, extra fields, and unknown backends", () => {
  const defaults = environmentConfig({});
  assert.equal(defaults.llamaCppBase, "http://127.0.0.1:8080");
  for (const endpoint of [null, "file:///tmp/model", "http://user:secret@localhost", "http://localhost/path", "http://localhost?q=1", "http://localhost#fragment"]) {
    assert.throws(() => normalizeConfig({ ...defaults, ollamaBase: endpoint }));
  }
  assert.throws(() => normalizeConfig({ ...defaults, secret: "extra" }));
  assert.equal(normalizeConfig({ ...defaults, backend: "llama.cpp" }).backend, "llama.cpp");
  assert.throws(() => normalizeConfig({ ...defaults, backend: "unknown" }), /Backend/);
});
