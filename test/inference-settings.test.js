const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function harness() {
  const nodes = new Map();
  const notices = [];
  const requests = [];
  const el = (id) => {
    if (!nodes.has(id)) nodes.set(id, { value: "", textContent: "" });
    return nodes.get(id);
  };
  let conflict = false;
  const value = { backend: "ollama", ollamaBase: "http://localhost:11434", llamaCppBase: "http://localhost:8080" };
  const context = vm.createContext({ el, crypto: {}, window: {},
    setNotice: (notice) => notices.push(notice), loadModels: async () => {},
    fetch: async (url, options) => {
      requests.push({ url, ...options });
      const payload = options.method ? JSON.parse(options.body) : null;
      const result = conflict && payload ? { error: "Saved data changed in another browser. Reload before saving." }
        : { revision: payload ? 2 : 1, value: payload?.value || value };
      return { ok: !(conflict && payload), json: async () => result, text: async () => JSON.stringify(result) };
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../public/server-storage.js"), "utf8"), context);
  const source = fs.readFileSync(path.join(__dirname, "../public/settings.js"), "utf8");
  vm.runInContext(source.slice(source.indexOf("let inferenceConfig;"), source.indexOf("async function saveSystemInstruction()")), context);
  return { context, el, requests, notices, setConflict() { conflict = true; } };
}

test("endpoint saving works on HTTP aliases without crypto.randomUUID and keeps the reserved endpoint", async () => {
  const h = harness();
  await h.context.loadOllamaConfig();
  h.el("ollamaBase").value = "http://new.lan:11434";
  await h.context.saveOllamaConfig();
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].method, "PUT");
  const payload = JSON.parse(h.requests[1].body);
  assert.equal(payload.revision, 1);
  assert.match(payload.mutationId, /^[a-f0-9-]{36}$/);
  assert.equal(payload.value.llamaCppBase, "http://localhost:8080");
  assert.equal(h.el("saveOllamaBase").disabled, false);
  assert.match(h.el("ollamaBaseHint").textContent, /saved/i);
});

test("a conflicting endpoint save preserves editor text and explains reloading", async () => {
  const h = harness();
  await h.context.loadOllamaConfig();
  h.setConflict();
  h.el("ollamaBase").value = "http://my-draft.lan:11434";
  await h.context.saveOllamaConfig();
  assert.equal(h.el("ollamaBase").value, "http://my-draft.lan:11434");
  assert.match(h.notices[0], /Reload/);
  assert.equal(h.el("saveOllamaBase").disabled, false);
});

test("Settings saves backend and both endpoints atomically and preserves all fields on conflict", async () => {
  const h = harness();
  await h.context.loadOllamaConfig();
  h.el("inferenceBackend").value = "llama.cpp";
  h.el("ollamaBase").value = "http://ollama.lan:11434";
  h.el("llamaCppBase").value = "http://cpp.lan:8080";
  await h.context.saveOllamaConfig();
  assert.deepEqual(JSON.parse(h.requests[1].body).value,
    { backend: "llama.cpp", ollamaBase: "http://ollama.lan:11434", llamaCppBase: "http://cpp.lan:8080" });
  assert.equal(h.el("contextSize").disabled, true);
  h.setConflict();
  h.el("inferenceBackend").value = "ollama";
  h.el("ollamaBase").value = "http://my-edit.lan:11434";
  h.el("llamaCppBase").value = "http://other-cpp.lan:8080";
  await h.context.saveOllamaConfig();
  assert.equal(h.el("inferenceBackend").value, "ollama");
  assert.equal(h.el("ollamaBase").value, "http://my-edit.lan:11434");
  assert.equal(h.el("llamaCppBase").value, "http://other-cpp.lan:8080");
  assert.equal(h.context.hasUnsavedConnection(), true);
});

test("a late Reload connection response cannot replace a newer save", async () => {
  const h = harness();
  await h.context.loadOllamaConfig();
  const original = h.context.fetch;
  let release;
  h.context.fetch = async (url, options) => {
    const response = await original(url, options);
    if (!options.method) return { ...response, json: () => new Promise((resolve) => { release = async () => resolve(await response.json()); }) };
    return response;
  };
  const reload = h.context.loadOllamaConfig();
  while (!release) await Promise.resolve();
  h.el("inferenceBackend").value = "llama.cpp";
  await h.context.saveOllamaConfig();
  await release();
  assert.equal(await reload, false);
  assert.equal(h.el("inferenceBackend").value, "llama.cpp");
  assert.equal(h.el("contextSize").disabled, true);
  assert.equal(vm.runInContext("inferenceConfig.revision", h.context), 2);
});

test("connection acknowledgment preserves fields edited while a save is pending", async () => {
  const h = harness();
  await h.context.loadOllamaConfig();
  const original = h.context.fetch;
  let release;
  h.context.fetch = async (url, options) => {
    const response = await original(url, options);
    if (options.method) return { ...response, json: () => new Promise((resolve) => { release = async () => resolve(await response.json()); }) };
    return response;
  };
  h.el("inferenceBackend").value = "llama.cpp";
  const saving = h.context.saveOllamaConfig();
  while (!release) await Promise.resolve();
  h.el("ollamaBase").value = "http://new-draft.lan:11434";
  await release(); await saving;
  assert.equal(h.el("ollamaBase").value, "http://new-draft.lan:11434");
  assert.equal(h.context.hasUnsavedConnection(), true);
  assert.equal(vm.runInContext("inferenceConfig.revision", h.context), 2);
});

test("connection reload preserves edits begun after the read started", async () => {
  const h = harness();
  await h.context.loadOllamaConfig();
  const original = h.context.fetch;
  let release;
  h.context.fetch = async (url, options) => {
    const response = await original(url, options);
    return { ...response, json: () => new Promise((resolve) => { release = async () => resolve(await response.json()); }) };
  };
  const reload = h.context.loadOllamaConfig();
  while (!release) await Promise.resolve();
  h.el("llamaCppBase").value = "http://newer-draft.lan:8080";
  await release(); await reload;
  assert.equal(h.el("llamaCppBase").value, "http://newer-draft.lan:8080");
  assert.equal(h.context.hasUnsavedConnection(), true);
});

test("a saved but unavailable backend keeps model discovery failure visible", async () => {
  const h = harness();
  await h.context.loadOllamaConfig();
  h.context.loadModels = async () => false;
  h.el("inferenceBackend").value = "llama.cpp";
  await h.context.saveOllamaConfig();
  assert.match(h.notices.at(-1), /Connection saved.*Models are unavailable/);
  assert.equal(h.el("inferenceBackend").value, "llama.cpp");
});
