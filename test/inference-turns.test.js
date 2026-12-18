const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createInferenceTurns } = require("../inference-turns");

function fixture(t, options = {}) {
  let time = 0;
  let config = { revision: 1, value: { backend: "llama.cpp", llamaCppBase: "http://original.local", ollamaBase: "http://ollama.local" } };
  let release;
  let queries = 0;
  const active = new Set();
  t.mock.method(globalThis, "fetch", async () => {
    queries++;
    if (options.hold) await new Promise((resolve) => { release = resolve; });
    return new Response(JSON.stringify({ data: [{ id: "model", architecture: { input_modalities: ["text", "image"] } }] }));
  });
  const registry = createInferenceTurns({ configuration: () => config, isActive: (id) => active.has(id), now: () => time, limit: 2, retentionMs: 100 });
  return { registry, active, queries: () => queries, release: () => release(), advance: (ms) => { time += ms; },
    switchConfig() { config = { revision: 2, value: { ...config.value, llamaCppBase: "http://new.local" } }; } };
}

test("concurrent reservation retries share discovery and retain the config captured before metadata yields", async (t) => {
  const f = fixture(t, { hold: true });
  const first = f.registry.create("id", "model", 1);
  f.switchConfig();
  const retry = f.registry.create("id", "model", 1);
  assert.equal(f.queries(), 1);
  f.release();
  const [a, b] = await Promise.all([first, retry]);
  assert.equal(a, b);
  assert.equal(a.endpoint, "http://original.local");
  assert.equal(a.revision, 1);
  assert.equal(Object.isFrozen(a), true);
  assert.equal(Object.isFrozen(a.capabilities), true);
  await assert.rejects(f.registry.create("id", "different", 1), /different request/);
  await assert.rejects(f.registry.create("new", "model", 1), /settings changed/);
});

test("separate PDF model is pinned at turn creation, resolved lazily, and cannot silently fall back",async(t)=>{
  let selected="small";
  const requests=[];
  const config={revision:1,value:{backend:"ollama",ollamaBase:"http://original.local",llamaCppBase:"http://cpp.local"}};
  t.mock.method(globalThis,"fetch",async(url,options)=>{
    if(url.pathname==="/api/tags")return new Response(JSON.stringify({models:[{name:"chat"},{name:"small"}]}));
    const {model}=JSON.parse(options.body);requests.push(model);
    return new Response(JSON.stringify({capabilities:["completion"],model_info:{"general.architecture":"test","test.context_length":model==="small"?4096:65536}}));
  });
  const registry=createInferenceTurns({configuration:()=>config,isActive:()=>false,getPdfModel:()=>selected});
  const main=await registry.create("first","chat");assert.deepEqual(requests,["chat"]);
  selected="missing";
  const extracted=await registry.getDocument("first");assert.equal(extracted.model,"small");assert.equal(extracted.contextLimit,4096);
  assert.equal(main.model,"chat");assert.equal(main.contextLimit,65536);
  assert.deepEqual(requests,["chat","small"]);
  assert.equal(await registry.getDocument("first"),extracted);
  await registry.create("second","chat");await assert.rejects(registry.getDocument("second"),/PDF extraction model is unavailable/);
  selected="";const fallback=await registry.create("third","chat");assert.equal(await registry.getDocument("third"),fallback);
});

test("active turns survive retention, finish refreshes expiry, and release supports repeated sequential sends", async (t) => {
  const f = fixture(t);
  await f.registry.create("active", "model");
  f.active.add("active");
  f.advance(1000);
  assert.equal(f.registry.get("active").model, "model");
  assert.throws(() => f.registry.release("active"), /still active/);
  f.active.delete("active");
  f.registry.touch("active");
  f.advance(99);
  assert.equal(f.registry.get("active").model, "model");
  f.registry.release("active");
  for (let i = 0; i < 100; i++) {
    await f.registry.create(`sequential-${i}`, "model");
    f.registry.release(`sequential-${i}`);
  }
  assert.throws(() => f.registry.get("active"), /no longer available/);
  await f.registry.create("expires", "model");
  f.advance(101);
  assert.throws(() => f.registry.get("expires"), /no longer available/);
});

test("reservations enforce capacity and failed discovery does not leak a slot", async (t) => {
  const f = fixture(t);
  await assert.rejects(f.registry.create("missing", "missing"), /unavailable/);
  await f.registry.create("one", "model");
  await f.registry.create("two", "model");
  await assert.rejects(f.registry.create("three", "model"), /Too many/);
  f.registry.release("one");
  assert.equal((await f.registry.create("three", "model")).model, "model");
});

test("cleanup by known ID disposes pending discovery after an acknowledgment is lost", async (t) => {
  const f = fixture(t, { hold: true });
  const pending = f.registry.create("pending", "model");
  f.registry.release("pending");
  f.release();
  await assert.rejects(pending, /no longer available/);
  assert.throws(() => f.registry.get("pending"), /no longer available/);
});

test("browser cleanup retains failed acknowledgments for recovery on a later send", async () => {
  let connected = false;
  let calls = 0;
  const state = {};
  const context = vm.createContext({ state, AbortSignal,
    setTimeout(callback) { callback(); },
    fetch: async (_url, options) => { calls++; assert.equal(options.method, "DELETE"); if (!connected) throw new Error("offline"); return { ok: true }; },
  });
  const source = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
  vm.runInContext(source.slice(source.indexOf("async function releaseInferenceTurn("), source.indexOf("async function sendChat()")), context);
  await context.releaseInferenceTurn("known-id");
  assert.equal(calls, 3);
  assert.equal(state.pendingTurnReleases.has("known-id"), true);
  connected = true;
  await context.releaseInferenceTurn("known-id");
  assert.equal(state.pendingTurnReleases.size, 0);
});

test("overlapping browser cleanup retries share one DELETE request", async () => {
  const state = {};
  let release;
  let calls = 0;
  const context = vm.createContext({ state, AbortSignal, setTimeout,
    fetch: () => { calls++; return new Promise((resolve) => { release = resolve; }); },
  });
  const source = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
  vm.runInContext(source.slice(source.indexOf("async function releaseInferenceTurn("), source.indexOf("async function sendChat()")), context);
  const first = context.releaseInferenceTurn("same-turn");
  const second = context.releaseInferenceTurn("same-turn");
  assert.equal(calls, 1);
  release({ ok: true });
  await Promise.all([first, second]);
  assert.equal(state.pendingTurnReleases.size, 0);
  assert.equal(state.turnReleaseTasks.size, 0);
});
