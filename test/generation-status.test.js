const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
const monitorSource = source.slice(source.indexOf("function pdfPreparationStatus("), source.indexOf("function supportsVision("));
const streamSource = source.slice(source.indexOf("async function streamChat("), source.indexOf("async function fetchChatOnce("));

function harness() {
  let now = 0;
  let interval;
  const labels = [];
  const state = { activeRequestId: "test-request" };
  const context = {
    state,
    Date: { now: () => now },
    setInterval: (callback) => { interval = callback; return 1; },
    clearInterval: () => { interval = null; },
    setBusy: (_, label) => { if (label) labels.push(label); },
    debugLog() {},
    fetch: async () => ({ ok: true }),
  };
  vm.createContext(context);
  vm.runInContext(monitorSource, context);
  return { context, state, labels, advance: (ms) => { now += ms; }, tick: () => interval(), label: () => labels.at(-1) };
}

test("duration formatting handles seconds, minute/hour boundaries, and long waits", () => {
  const { context } = harness();
  for (const [seconds, expected] of [[0, "0s"], [25, "25s"], [59, "59s"], [60, "1m0s"],
    [530, "8m50s"], [3599, "59m59s"], [3600, "1h0m0s"], [5000, "1h23m20s"],
    [5425, "1h30m25s"], [90061, "25h1m1s"]]) {
    assert.equal(context.formatGenerationElapsed(seconds), expected);
  }
});

test("waiting keeps time since model output even when health checks succeed", async () => {
  const h = harness();
  h.context.beginGenerationMonitor();
  h.context.renderGenerationStatus();
  assert.equal(h.label(), "Waiting for Ollama…");
  h.advance(7999);
  await h.tick();
  assert.equal(h.label(), "Waiting for Ollama…");
  h.advance(1);
  await h.tick();
  assert.equal(h.label(), "Waiting for Ollama — no model output yet (8s)");
  h.advance(5345000);
  await h.tick();
  assert.equal(h.label(), "Waiting for Ollama — no model output yet (1h29m13s)");
});

test("PDF analysis shows failed batch progress and time since the last batch update", async () => {
  const h = harness();
  h.context.beginGenerationMonitor();
  const progress = { phase: "extracting", totalBatches: 65, completedBatches: 0, failedBatches: 0,
    totalDocuments: 11, completedDocuments: 0, sourcePages: 87, processedPages: 0 };
  h.context.updateDocumentProgress(progress);
  h.advance(600000);
  // Polling the same snapshot must not mask a long-running batch.
  h.context.updateDocumentProgress({ ...progress });
  await h.tick();
  assert.equal(h.label(), "Analyzing PDFs — 0/65 batches attempted, 0/11 documents complete (10m0s since last batch update)");

  h.context.updateDocumentProgress({ ...progress, failedBatches: 2 });
  h.advance(5000);
  await h.tick();
  assert.equal(h.label(), "Analyzing PDFs — 2/65 batches attempted, 0 complete, 2 failed, 0/11 documents complete (5s since last batch update)");

  h.context.updateDocumentProgress({ ...progress, failedBatches: 2 }, {documentIndex:1,totalDocuments:11,batchIndex:3,totalDocumentBatches:6});
  await h.tick();
  assert.match(h.label(), /PDF 1\/11, batch 3\/6/);

  h.context.updateDocumentProgress({ ...progress, completedBatches: 63, failedBatches: 2, completedDocuments: 10 });
  await h.tick();
  assert.match(h.label(), /65\/65 batches attempted, 63 complete, 2 failed, 10\/11 documents complete/);

  h.context.updateDocumentProgress({ ...progress, phase: "aggregating", completedBatches: 63, failedBatches: 2, completedDocuments: 10 });
  h.advance(13000);
  await h.tick();
  assert.equal(h.label(), "Combining document evidence… (13s elapsed)");
});

test("thinking and answer phases survive silence and reset between sends", async () => {
  const h = harness();
  h.context.beginGenerationMonitor();
  h.context.touchGeneration("thinking");
  assert.equal(h.label(), "Thinking…");
  h.advance(30000);
  await h.tick();
  assert.equal(h.label(), "Waiting for more reasoning — no new output for 30s");
  h.context.touchGeneration("answer");
  assert.equal(h.label(), "Generating answer…");
  h.advance(65000);
  await h.tick();
  assert.equal(h.label(), "Waiting for more answer text — no new output for 1m5s");
  h.context.endGenerationMonitor("Done.");
  h.context.beginGenerationMonitor();
  h.context.renderGenerationStatus();
  assert.equal(h.label(), "Waiting for Ollama…");
  h.context.touchGeneration("answer");
  assert.equal(h.label(), "Generating answer…");
});

test("health failures recover without claiming generation progress", async () => {
  const h = harness();
  h.context.fetch = async () => { throw new Error("offline"); };
  h.context.beginGenerationMonitor();
  h.advance(10000);
  await h.tick();
  await h.tick();
  assert.equal(h.label(), "Cannot reach Ollama — no new model output for 10s");
  h.context.fetch = async () => ({ ok: true });
  await h.tick();
  assert.equal(h.label(), "Waiting for Ollama — no model output yet (10s)");
  h.context.fetch = async () => ({ ok: false, status: 503 });
  await h.tick();
  await h.tick();
  h.context.touchGeneration("thinking");
  assert.equal(h.label(), "Thinking…");
});

test("a pending health check cannot overlap or overwrite recovery and later operations", async () => {
  const h = harness();
  let resolveHealth;
  let requests = 0;
  h.context.fetch = () => { requests++; return new Promise((resolve) => { resolveHealth = resolve; }); };
  h.context.beginGenerationMonitor();
  const pending = h.tick();
  await h.tick();
  assert.equal(requests, 1);
  h.state.generationSession.reconnecting = true;
  h.context.setBusy(true, "Reconnecting to response…");
  h.advance(10000);
  await h.tick();
  assert.equal(h.label(), "Reconnecting to response…");
  h.context.stopGenerationMonitor();
  h.context.setBusy(true, "Polishing final answer…");
  resolveHealth({ ok: false, status: 503 });
  await pending;
  assert.equal(h.label(), "Polishing final answer…");
  assert.equal(h.state.generationSession, null);
  h.context.beginGenerationMonitor();
  h.context.touchGeneration("answer");
  assert.equal(h.label(), "Generating answer…");
  h.context.endGenerationMonitor("Request failed. Your message is ready to retry.");
  h.context.touchGeneration("thinking");
  assert.equal(h.label(), "Request failed. Your message is ready to retry.");
});

test("late health checks from a previous send cannot change the next send", async () => {
  const h = harness();
  let rejectHealth;
  h.context.fetch = () => new Promise((_, reject) => { rejectHealth = reject; });
  h.context.beginGenerationMonitor();
  const pending = h.tick();
  h.context.beginGenerationMonitor();
  h.context.touchGeneration("answer");
  rejectHealth(new Error("late failure"));
  await pending;
  assert.equal(h.state.generationPingFailures, 0);
  assert.equal(h.label(), "Generating answer…");
});

test("PDF labels retain exact filenames and attachment position", () => {
  const h = harness();
  for (const name of ["1234.pdf", "<img src=x onerror=alert(1)>.pdf", "資料".repeat(200) + ".pdf"]) {
    assert.equal(h.context.pdfPreparationStatus({ name }, 2, 3), `Preparing ${name} (2 of 3)…`);
  }
  // The shared UI sink uses textContent for both live and visible labels.
  const busySource = source.slice(source.indexOf("function setBusy("), source.indexOf("function ensureErrorControls("));
  assert.match(busySource, /status\.textContent = statusText/);
  assert.match(busySource, /state\.assistantWaitLabel\.textContent = statusText/);
  assert.doesNotMatch(busySource, /innerHTML/);
});

test("real stream polling handles empty polls, reasoning, reconnect, and answer catch-up", async () => {
  const h = harness();
  const observations = [];
  let step = 0;
  let offset = 0;
  let submittedBody;
  const chunks = ["", JSON.stringify({ message: { thinking: "considering" } }) + "\n", null, "",
    JSON.stringify({ message: { content: "answer" } })];
  Object.assign(h.context, {
    buildRequestBody: (_model, messages) => ({ messages }), traceHeaders: () => ({}),
    makeConversationId: () => "test-stage",
    CHAT_JOB_HIDDEN_POLL_MS: 2000, CHAT_JOB_POLL_MS: 400,
    CHAT_JOB_FETCH_TIMEOUT_MS: 15000, CHAT_JOB_VISIBLE_RETRY_MS: 30000,
    AbortController, cleanThinkingText: (text) => text,
    setTimeout: (callback, ms) => { if (ms < 15000) queueMicrotask(callback); return 1; },
    clearTimeout() {},
    document: { hidden: false, addEventListener() {}, removeEventListener() {} },
    fetch: async (url, options) => {
      if (url === "/api/chat/jobs") {
        submittedBody = JSON.parse(options.body);
        return { ok: true, json: async () => ({ id: "job" }) };
      }
      observations.push(h.label());
      const data = chunks[step++];
      if (data === null) throw new Error("disconnected");
      h.advance(10000);
      offset += data.length;
      return { ok: true, json: async () => ({ data, offset, status: step === chunks.length ? "complete" : "running" }) };
    },
  });
  vm.runInContext(streamSource, h.context);
  h.context.beginGenerationMonitor();
  const messages = [
    { role: "system", content: "Use the earlier discussion." },
    { role: "user", content: "Review this image.", images: ["aW1hZ2U="] },
    { role: "assistant", content: "The image shows a tree." },
    { role: "user", content: "What kind of tree?" },
  ];
  const result = await h.context.streamChat("mock-model", messages, true);
  assert.deepEqual(submittedBody.messages, messages);
  assert.deepEqual(JSON.parse(JSON.stringify(h.context.state.lastChatRequest.body)), submittedBody);
  assert.equal(result.thinking, "considering");
  assert.equal(result.content, "answer");
  assert.ok(observations.includes("Waiting for Ollama — no model output yet (10s)"));
  assert.ok(observations.includes("Thinking…"));
  assert.ok(observations.includes("Reconnecting to response…"));
  assert.ok(observations.includes("Waiting for more reasoning — no new output for 10s"));
  assert.equal(h.label(), "Generating answer…");
});

test("stream completion stops the monitor before fallback and saving", () => {
  // Guard the integration ordering; timer behavior itself is exercised above.
  assert.match(source, /await streamChat\([^\n]+\);\s*\}\s*\/\/[^\n]+\n\s*stopGenerationMonitor\(\);\s*if \(!reply && !recovered\?\.answer\)/);
});

test("thinking preview waits for complete prose, retains it between sentences, and limits cadence", () => {
  const h = harness();
  h.context.beginGenerationMonitor();
  h.context.touchGeneration("thinking", "Compare the ");
  assert.equal(h.label(), "Thinking…");
  h.context.touchGeneration("thinking", "layout constraints.");
  assert.equal(h.label(), "Thinking: Compare the layout constraints.");
  h.advance(500);
  h.context.touchGeneration("thinking", " Check the sidebar. Check the composer. Now consider");
  assert.equal(h.label(), "Thinking: Compare the layout constraints.");
  h.advance(1499);
  h.context.renderGenerationStatus();
  assert.equal(h.label(), "Thinking: Compare the layout constraints.");
  h.advance(1);
  h.context.renderGenerationStatus();
  assert.equal(h.label(), "Thinking: Check the composer.");
  h.advance(2000);
  h.context.touchGeneration("thinking", " the messages.");
  assert.equal(h.label(), "Thinking: Now consider the messages.");
});

test("preview skips code and markup, retaining fence state across chunks and long blocks", () => {
  const h = harness();
  h.context.beginGenerationMonitor();
  for (const text of ["`", "`", "`js\n", "This looks like prose. ".repeat(400) + "\n", "`", "``\n"]) {
    h.context.touchGeneration("thinking", text);
  }
  assert.equal(h.label(), "Thinking…");
  h.context.touchGeneration("thinking", "<img src=x onerror=alert(1)> Hidden markup. a = b; Code. ");
  assert.equal(h.label(), "Thinking…");
  h.context.touchGeneration("thinking", "Compare the available space.");
  assert.equal(h.label(), "Thinking: Compare the available space.");
});

test("shorter nested fences cannot expose code, even when every marker arrives separately", () => {
  for (const marker of ["`", "~"]) {
    const h = harness();
    h.context.beginGenerationMonitor();
    const code = `${marker.repeat(4)}text\n${marker.repeat(3)}\nHidden code sentence.\n${marker.repeat(3)}\n`;
    for (const character of code) h.context.touchGeneration("thinking", character);
    assert.equal(h.label(), "Thinking…");
    assert.equal(h.state.generationSession.preview.candidate, "");
    for (const character of `  ${marker.repeat(5)} \t\n`) h.context.touchGeneration("thinking", character);
    h.context.touchGeneration("thinking", "Compare the available space.");
    assert.equal(h.label(), "Thinking: Compare the available space.");
  }
});

test("inline markers and invalid closing lines keep fenced content suppressed", () => {
  const h = harness();
  h.context.beginGenerationMonitor();
  for (const text of [
    "```js\nconst marker = \"```\";\n// First code sentence. Second code sentence.\n",
    "``` trailing text\nStill inside code.\n",
    "    ```\nIndented marker cannot close this block.\n",
    "~~~\nA different marker cannot close this block.\n",
  ]) {
    h.context.touchGeneration("thinking", text);
    assert.equal(h.state.generationSession.preview.candidate, "");
    assert.equal(h.label(), "Thinking…");
  }
  h.context.touchGeneration("thinking", "```\r");
  h.context.touchGeneration("thinking", "\nCompare the sidebar.");
  assert.equal(h.label(), "Thinking: Compare the sidebar.");
});

test("preview bounds unfinished input and long display text, including non-English sentences", () => {
  const h = harness();
  h.context.beginGenerationMonitor();
  h.context.touchGeneration("thinking", "x".repeat(100000));
  assert.ok(h.state.generationSession.preview.buffer.length <= 2048);
  h.context.touchGeneration("thinking", ".");
  assert.equal(h.label(), "Thinking…");
  h.context.touchGeneration("thinking", "画面の幅を確認します。次に余白を確認します！");
  assert.equal(h.label(), "Thinking: 次に余白を確認します！");
  h.advance(2000);
  h.context.touchGeneration("thinking", "Compare " + "the available space ".repeat(30) + ".");
  const excerpt = h.label().slice("Thinking: ".length);
  assert.ok(Array.from(excerpt).length <= 161);
  assert.ok(excerpt.endsWith("…"));
  assert.ok(!excerpt.endsWith(" …"));
});

test("activity preview yields to lifecycle warnings, cannot regress answers, and resets per send", () => {
  const h = harness();
  h.context.beginGenerationMonitor();
  h.context.touchGeneration("thinking", "Compare the widths.");
  h.state.stopRequested = true;
  h.context.setBusy(true, "Stopping response…");
  h.context.touchGeneration("thinking", "Inspect the remaining controls.");
  assert.equal(h.label(), "Stopping response…");
  h.state.stopRequested = false;
  h.state.generationSession.reconnecting = true;
  h.context.setBusy(true, "Reconnecting to response…");
  h.advance(2000);
  h.context.renderGenerationStatus();
  assert.equal(h.label(), "Reconnecting to response…");
  h.state.generationSession.reconnecting = false;
  h.state.generationPingFailures = 2;
  h.context.renderGenerationStatus();
  assert.match(h.label(), /^Cannot reach Ollama/);
  h.state.generationPingFailures = 0;
  h.advance(8000);
  h.context.renderGenerationStatus();
  assert.match(h.label(), /^Waiting for more reasoning/);
  h.context.touchGeneration("answer");
  assert.equal(h.state.generationSession.preview, null);
  h.context.touchGeneration("thinking", "This late sentence must not appear.");
  assert.equal(h.label(), "Generating answer…");
  h.context.endGenerationMonitor("Stopped.");
  h.context.touchGeneration("thinking", "Old output.");
  assert.equal(h.label(), "Stopped.");
  h.context.beginGenerationMonitor();
  h.context.touchGeneration("thinking", "An incomplete new thought");
  assert.equal(h.label(), "Thinking…");
});

async function runThinkingStream(h, chunks, renderOutput = true) {
  let index = 0;
  let offset = 0;
  let creations = 0;
  const observed = [];
  Object.assign(h.context, {
    buildRequestBody: (_model, messages) => ({ messages }), traceHeaders: () => ({}),
    makeConversationId: () => "test-preview-stage",
    CHAT_JOB_HIDDEN_POLL_MS: 2000, CHAT_JOB_POLL_MS: 400,
    CHAT_JOB_FETCH_TIMEOUT_MS: 15000, AbortController,
    cleanThinkingText: (text) => text,
    setTimeout: (callback, ms) => { if (ms < 15000) queueMicrotask(callback); return 1; },
    clearTimeout() {},
    document: { hidden: false, addEventListener() {}, removeEventListener() {} },
    fetch: async (url) => {
      if (url === "/api/chat/jobs") {
        creations++;
        return { ok: true, json: async () => ({ id: "job" }) };
      }
      observed.push(h.label());
      const data = chunks[index++];
      h.advance(2000);
      offset += data.length;
      return { ok: true, json: async () => ({ data, offset, status: index === chunks.length ? "complete" : "running" }) };
    },
  });
  vm.runInContext(streamSource, h.context);
  h.context.beginGenerationMonitor();
  const result = await h.context.streamChat("mock-model", [], true, {}, renderOutput);
  observed.push(h.label());
  return { result, observed, creations };
}

test("stream batches coalesce to latest prose and trailing reasoning cannot revive an answer preview", async () => {
  const h = harness();
  const line = (message) => JSON.stringify({ message }) + "\n";
  const first = "Compare the sidebar.";
  const latest = "Compare the message area.";
  const late = "Late reasoning should remain hidden.";
  const { result, observed, creations } = await runThinkingStream(h, [
    line({ thinking: first }) + line({ thinking: latest }),
    line({ content: "The answer." }) + JSON.stringify({ message: { thinking: late } }),
  ]);
  assert.ok(observed.includes(`Thinking: ${latest}`));
  assert.ok(!observed.includes(`Thinking: ${first}`));
  assert.ok(!observed.includes(`Thinking: ${late}`));
  assert.equal(observed.at(-1), "Generating answer…");
  assert.equal(result.thinking, first + latest + late);
  assert.equal(result.content, "The answer.");
  assert.equal(creations, 1);
});

test("unterminated final reasoning record is previewed and hidden follow-up streams stay silent", async () => {
  const data = JSON.stringify({ message: { thinking: "Compare the final constraint." } });
  const visible = harness();
  const result = await runThinkingStream(visible, [data]);
  assert.equal(result.observed.at(-1), "Thinking: Compare the final constraint.");
  const hidden = harness();
  const followup = await runThinkingStream(hidden, [data], false);
  assert.ok(!followup.observed.some((label) => label?.startsWith("Thinking")));
  assert.equal(hidden.state.generationSession.phase, "waiting");
  assert.equal(hidden.state.generationSession.preview.candidate, "");
  assert.equal(followup.result.thinking, "Compare the final constraint.");
});
