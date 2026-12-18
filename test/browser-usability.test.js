const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const app = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
const settings = fs.readFileSync(path.join(__dirname, "../public/settings.js"), "utf8");

class Element {
  constructor(tag = "div") { this.tag = tag; this.children = []; this.listeners = {}; this.dataset = {}; this.value = ""; }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.append(node); }
  insertBefore(node, before) { this.children.splice(this.children.indexOf(before), 0, node); }
  replaceChildren(...nodes) { this.children = nodes; }
  addEventListener(name, callback) { this.listeners[name] = callback; }
  removeAttribute() {}
  focus() { this.focused = true; }
  querySelector(selector) {
    for (const child of this.children) {
      if (selector.startsWith(".") ? child.className?.split(" ").includes(selector.slice(1)) : child.tag === selector) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }
}

function errors() {
  const nodes = {
    errorBox: new Element(), errorMessage: new Element("strong"), errorHint: new Element(),
    modelReadiness: new Element(), modelReadinessText: new Element(), retryModels: new Element("button"),
  };
  const explanation = new Element(); explanation.className = "error-explanation";
  explanation.append(nodes.errorHint); nodes.errorBox.append(nodes.errorMessage, explanation);
  const state = { modelReady: false };
  let sends = 0;
  let refreshes = 0;
  const context = vm.createContext({ state, el: (id) => nodes[id],
    document: { createElement: (tag) => new Element(tag) },
    window: { hypermaniaOllamaErrors: require("../public/ollama-errors") },
    loadModels: async () => { refreshes++; }, sendChat: async () => { sends++; },
    updateSendState() {},
  });
  vm.runInContext(app.slice(app.indexOf("function ensureErrorControls("), app.indexOf("function scrollMessagesToBottom(")), context);
  vm.runInContext(app.slice(app.indexOf("function renderModelReadiness("), app.indexOf("async function refreshInferenceSettings(")), context);
  return { context, state, nodes, explanation, sends: () => sends, refreshes: () => refreshes };
}

test("model-not-ready errors expose no misleading request retry and clearing resets recovery state", () => {
  const h = errors();
  h.context.showError("Settings changed", "Refresh models", { retry: true, needsModelRefresh: true, referenceId: "safe-reference" });
  assert.equal(h.state.errorNeedsModelRefresh, true);
  assert.equal(h.nodes.errorBox.querySelector(".error-retry").hidden, true);
  assert.equal(h.nodes.errorBox.querySelector(".error-copy-reference").hidden, false);
  h.context.clearError();
  assert.equal(h.state.errorNeedsModelRefresh, false);
  assert.equal(h.nodes.errorBox.hidden, true);
});

test("an expired response keeps its error while discovery makes Retry available", async () => {
  const h = errors();
  h.context.showError("The response could not be completed.", "This response is no longer available.", {
    retry: true, referenceId: "safe-reference",
  });
  const retry = h.nodes.errorBox.querySelector(".error-retry");
  assert.equal(h.state.errorNeedsModelRefresh, false);
  assert.equal(retry.hidden, true);
  h.context.renderModelReadiness("Refresh models", true);
  assert.equal(h.nodes.retryModels.hidden, false);
  assert.equal(retry.hidden, true);

  h.state.modelReady = true;
  h.context.renderModelReadiness();
  assert.equal(h.nodes.retryModels.hidden, true);
  assert.equal(h.nodes.errorBox.hidden, false);
  assert.equal(h.nodes.errorHint.textContent, "This response is no longer available.");
  assert.equal(retry.hidden, false);
  assert.equal(h.sends(), 0);
  await retry.listeners.click();
  assert.equal(h.sends(), 1);
});

test("retry always unlocks after an early exit and a stale click refreshes without resending", async () => {
  const h = errors();
  h.state.modelReady = true;
  h.context.showError("Failed", "Try again", { retry: true });
  const retry = h.nodes.errorBox.querySelector(".error-retry");
  await retry.listeners.click();
  assert.equal(h.sends(), 1);
  assert.equal(retry.disabled, false);
  h.state.modelReady = false;
  await retry.listeners.click();
  assert.equal(h.refreshes(), 1);
  assert.equal(h.sends(), 1, "a changed model must be reviewed before sending");
  assert.equal(retry.disabled, false);
});

test("partial PDF analysis is only offered explicitly for a recoverable extraction failure", async () => {
  const h = errors();
  h.state.modelReady = true;
  let partialRequests = 0;
  h.context.runChat = async (recovered,cachedOnly) => {
    assert.equal(recovered,undefined);assert.equal(cachedOnly,true);partialRequests++;
  };
  h.context.showError("PDF extraction failed", "Some evidence is available", {retry:true,canUsePartial:true});
  const partial = h.nodes.errorBox.querySelector(".error-partial");
  assert.equal(partial.hidden,false);
  await partial.listeners.click();assert.equal(partialRequests,1);assert.equal(h.sends(),0);
  h.context.showError("Other failure", "Retry", {retry:true});
  assert.equal(partial.hidden,true);
  h.context.clearError();assert.equal(partial.hidden,true);
});

test("PDF model selector lists discovered models with sizes and preserves unavailable saved choices",async()=>{
  const select=new Element("select");
  let saved="missing";
  let savedBackend;
  const context=vm.createContext({
    el:()=>select,document:{createElement:tag=>new Element(tag)},
    pdfModels:[{name:"small",size:9000000000},{name:"large",size:18000000000}],pdfBackend:"ollama",
    preferences:{getPdfModel:()=>saved,setPdfModel:async(model,backend)=>{saved=model;savedBackend=backend;return true;}},setNotice(){},
  });
  vm.runInContext(settings.slice(settings.indexOf("function renderPdfModelOptions("),settings.indexOf("async function loadModels(")),context);
  context.renderPdfModelOptions();
  assert.deepEqual(select.children.map(option=>option.textContent),["Use chat model","small (9.0 GB)","large (18.0 GB)","missing (unavailable)"]);
  assert.equal(select.value,"missing");assert.equal(select.children.at(-1).disabled,true);
  select.value="small";await context.savePdfModel();assert.equal(saved,"small");assert.equal(savedBackend,"ollama");
  select.value="";await context.savePdfModel();assert.equal(saved,"");
});

test("error recovery actions stay outside the scrollable diagnostic explanation", () => {
  const h = errors();
  h.state.modelReady = true;
  h.context.showError("Upstream failure", "Explanation", { retry: true, referenceId: "reference", ollamaError: "Details", upstreamStatus: 500 });
  assert.equal(h.nodes.errorBox.children[0], h.nodes.errorMessage);
  assert.equal(h.nodes.errorBox.children[1].className, "error-actions");
  assert.equal(h.nodes.errorBox.children[2], h.explanation);
  assert.equal(h.explanation.querySelector(".error-actions"), null);
  assert.ok(h.explanation.querySelector(".ollama-error-details"));
});

test("Settings thinking controls honor reported capabilities and supported values", () => {
  const nodes = { thinkMode: new Element("select"), thinkHint: new Element() };
  const context = vm.createContext({ activeModel: "gpt-oss", activeModelInfo: {},
    preferences: { getThinkMode: () => "high" }, el: (id) => nodes[id], document: { createElement: (tag) => new Element(tag) } });
  vm.runInContext(settings.slice(settings.indexOf("function isGptOssModel("), settings.indexOf("async function fetchModelInfo(")), context);
  for (const info of [{ capabilities: ["completion"] }, { capabilities: ["thinking"], thinking: { values: [false] } }, { capabilitiesKnown: false }]) {
    context.activeModelInfo = info;
    context.renderThinkOptions();
    assert.equal(nodes.thinkMode.disabled, true);
  }
  context.activeModelInfo = { capabilities: ["thinking"], thinking: { values: [false, true] } };
  context.renderThinkOptions();
  assert.equal(nodes.thinkMode.disabled, false);
  assert.deepEqual(nodes.thinkMode.children.map((option) => option.value), ["auto", "off", "on"]);
  assert.equal(nodes.thinkMode.value, "auto", "an unsupported saved effort must not select an unoffered fallback");
  context.activeModelInfo = { capabilities: ["thinking"], thinking: { values: ["low", "high"] } };
  context.renderThinkOptions();
  assert.deepEqual(nodes.thinkMode.children.map((option) => option.value), ["auto", "low", "high"]);
});
