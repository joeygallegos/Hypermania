// Optional browser verification using an existing Playwright installation.
// All services, browser profiles, and data are isolated; no real Ollama/PDF tools run.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { randomUUID } = require("node:crypto");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { chromium } = require(process.env.HYPERMANIA_PLAYWRIGHT || "playwright");
const { openStorage } = require("../storage");
const root = path.resolve(__dirname, "..");
const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

async function waitForFixture(promise, description) {
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for ${description}.`)), 15000);
    });
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function holdSaveAcknowledgment(tab) {
  const saveRoute = "**/api/storage/conversations/*";
  const first = Promise.withResolvers();
  const released = Promise.withResolvers();
  const replay = Promise.withResolvers();
  let committed = false;
  await tab.route(saveRoute, async (route) => {
    if (route.request().method() !== "PUT") return route.continue();
    const payload = route.request().postDataJSON();
    // Exercise answer save recovery. The submitted user message now has an
    // earlier independent commit before generation.
    if (payload.history.at(-1)?.role !== "assistant") return route.continue();
    const response = await route.fetch();
    if (!committed) {
      committed = true;
      first.resolve({ payload, status: response.status() });
      await released.promise;
      // The original page has reloaded. Discard its withheld response.
      await route.abort().catch(() => {});
    } else {
      replay.resolve({ payload, status: response.status() });
      await route.fulfill({ response });
    }
  });
  return {
    first: first.promise, replay: replay.promise, release: released.resolve,
    remove: () => tab.unroute(saveRoute),
  };
}

(async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "hypermania-browser-"));
  const database = path.join(directory, "test.sqlite");
  const heldReplies = new Map();
  const modelRequests = new Map();
  const record = (message) => `${JSON.stringify({ message, done: false })}\n`;
  const done = `${JSON.stringify({ done: true })}\n`;
  function holdReply(prompt, firstChunk, lastChunk = "") {
    let release;
    const finished = new Promise((resolve) => { release = resolve; });
    heldReplies.set(prompt, { firstChunk, lastChunk, finished });
    return release;
  }
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    const prompt = payload.messages?.at(-1)?.content;
    if (req.url === "/api/chat") {
      modelRequests.set(prompt, (modelRequests.get(prompt) || 0) + 1);
      const held = heldReplies.get(prompt);
      if (held) {
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        res.write(held.firstChunk);
        await held.finished;
        if (!res.destroyed) res.end(held.lastChunk + done);
        return;
      }
      if (prompt === "Recover the answer polishing stage") {
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        res.end(record({ thinking: "Compare the two alternatives and summarize the result." }) + done);
        return;
      }
    }
    if (req.url === "/api/chat" && payload.messages?.at(-1)?.content === "Trigger synthetic failure") {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "SYNTHETIC_PRIVATE_ERROR <img src=x onerror=alert(1)> E:\\Models\\draft.gguf" }));
      return;
    }
    if (req.url === "/v1/models") {
      res.end(JSON.stringify({ data: [{ id: "synthetic-llama", architecture: { input_modalities: ["text"] } }] }));
    } else if (req.url === "/v1/chat/completions") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "Synthetic llama.cpp answer." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    } else if (req.url === "/api/tags") res.end(JSON.stringify({ models: [{ name: "synthetic-model" }] }));
    else if (req.url === "/api/show") res.end(JSON.stringify({ details: { family: "synthetic" }, capabilities: ["completion", "vision"] }));
    else {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      const content = payload.messages?.at(-1)?.content === "Check currency formatting"
        ? '1. **The "Dining Cap":** Redirect the saved $400+ directly to your Fidelity card. This one move covers your entire extra $200 payoff goal and more.\n\nMath check: $55 / 2$.'
        : "Synthetic saved answer.";
      res.end(`${JSON.stringify({ message: { role: "assistant", content }, done: false })}\n${JSON.stringify({ done: true })}\n`);
    }
  });
  let child, browser;
  try {
    const upstreamPort = await listen(upstream);
    const portProbe = http.createServer();
    const port = await listen(portProbe);
    await new Promise((resolve) => portProbe.close(resolve));
    const base = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, ["server.js"], { cwd: root, env: { ...process.env,
      PORT: String(port), OLLAMA_BASE: `http://127.0.0.1:${upstreamPort}`, LLAMA_CPP_BASE: `http://127.0.0.1:${upstreamPort}`,
      HYPERMANIA_DATA_FILE: database, HYPERMANIA_LOG_FILE: path.join(directory, "test.log"), HYPERMANIA_ORIGIN: "",
    }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    for (let attempt = 0; attempt < 100; attempt++) {
      if (child.exitCode !== null) throw new Error(`Test server exited: ${output}`);
      try { if ((await fetch(base)).ok) break; } catch { /* Wait for isolated startup. */ }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    browser = await chromium.launch({ channel: "msedge", headless: true });
    const first = await browser.newContext({ viewport: { width: 1149, height: 773 } });
    const second = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await first.newPage();
    const mobile = await second.newPage();
    page.on("dialog", (dialog) => dialog.accept());
    mobile.on("dialog", (dialog) => dialog.accept());
    const errors = [];
    const trackErrors = (tab) => tab.on("pageerror", (error) => errors.push(error.message));
    [page, mobile].forEach(trackErrors);
    const waitForInitialChat = (tab) => tab.waitForFunction(() => !document.querySelector("#prompt").disabled
      && document.querySelector("#model").value === "synthetic-model");

    await mobile.goto(base);
    await waitForInitialChat(mobile);
    await mobile.locator("#prompt").fill("Check composer tab order");
    await mobile.waitForFunction(() => !document.querySelector("#send").disabled);
    await mobile.locator("#prompt").focus();
    // Tab across the first visual row, then the options on the second row.
    for (const selector of ["#attachmentToggle", "#expandComposer", "#send", "#keepWorking", "#requestHelp summary"]) {
      await mobile.keyboard.press("Tab");
      assert.equal(await mobile.locator(selector).evaluate((node) => node === document.activeElement), true, selector);
    }
    await mobile.locator("#prompt").fill("");
    console.log("PASS: portrait composer Tab order follows the visual rows");

    const landscape = await second.newPage();
    landscape.on("dialog", (dialog) => dialog.accept());
    trackErrors(landscape);
    await landscape.setViewportSize({ width: 568, height: 320 });
    await landscape.goto(base);
    await waitForInitialChat(landscape);
    const landscapeDraft = "Check landscape composer";
    await landscape.locator("#prompt").fill(landscapeDraft);
    await landscape.waitForFunction(() => !document.querySelector("#send").disabled);
    const assertVisibleInLandscape = async (selector) => {
      // Check the actual hit target before Playwright can scroll it into view for a click.
      const visible = await landscape.locator(selector).evaluate((node) => {
        const rect = node.getBoundingClientRect();
        const viewport = window.visualViewport;
        return rect.top >= 0 && rect.bottom <= viewport.height && rect.left >= 0 && rect.right <= viewport.width
          && node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      });
      assert.equal(visible, true, `${selector} must be in view at 568 × 320`);
    };
    await assertVisibleInLandscape("#send");
    await landscape.locator("#attachmentToggle").click();
    assert.equal(await landscape.locator("#attachmentTray").isVisible(), true);
    await assertVisibleInLandscape("#send");
    await landscape.locator("#expandComposer").click();
    assert.equal(await landscape.locator("#expandComposer").getAttribute("aria-expanded"), "true");
    await assertVisibleInLandscape("#send");
    const finishLandscapeReply = holdReply(landscapeDraft, record({ content: "Wait for Stop." }));
    await landscape.locator("#send").click();
    await landscape.locator("#stopResponse").waitFor();
    await assertVisibleInLandscape("#stopResponse");
    await landscape.locator("#stopResponse").click();
    finishLandscapeReply();
    await landscape.waitForFunction((draft) => document.querySelector("#prompt").value === draft, landscapeDraft);
    await landscape.locator(".mobile-history-link").click();
    await landscape.locator("#historyDialog .conversation-delete").click();
    await landscape.locator("#historyDialog .conversation-delete").waitFor({ state: "hidden" });
    await landscape.close();
    console.log("PASS: Send and Stop stay in view at 568 × 320 with attachments and the expanded composer");

    await page.goto(base);
    await waitForInitialChat(page);
    const storageRoute = "**/api/storage/conversations/*";
    await page.route(storageRoute, (route) => route.request().method() === "PUT"
      ? route.fulfill({ status: 503, json: { error: "Temporary storage outage" } }) : route.continue());
    await page.locator("#prompt").fill("Synthetic question");
    await page.locator("#send").click();
    await page.getByText("The message could not be saved.", { exact: true }).waitFor();
    assert.equal(modelRequests.get("Synthetic question"), undefined);
    assert.equal(await page.locator("#prompt").inputValue(), "Synthetic question");
    await page.unroute(storageRoute);
    await page.locator("#retrySave").click();
    await page.waitForFunction(() => !document.querySelector("#send").disabled);
    assert.equal(modelRequests.get("Synthetic question"), undefined);
    await page.locator("#send").click();
    await page.waitForFunction(() => !document.querySelector("#prompt").disabled
      && document.querySelectorAll(".conversation-open").length === 1);
    assert.equal(await page.getByText("Synthetic question", { exact: true }).count(), 1);
    await mobile.goto(base);
    await mobile.waitForFunction(() => document.querySelector("#messages").textContent.includes("Synthetic saved answer."));
    console.log("PASS: real chat save and second-browser/mobile reload");
    await page.locator("#prompt").fill("Check currency formatting");
    await page.locator("#send").click();
    await page.waitForFunction(() => !document.querySelector("#prompt").disabled
      && document.querySelector("#messages").textContent.includes("entire extra $200 payoff goal and more."));
    assert.match(await page.locator("#messages").textContent(), /saved \$400\+ directly to your Fidelity card/);
    assert.equal(await page.locator("#messages .katex").count(), 1, "only the intentional formula should render as math");
    console.log("PASS: financial prose retains currency/spaces alongside a correctly rendered formula");

    await page.locator("#prompt").fill("Trigger synthetic failure");
    await page.locator("#send").click();
    await page.waitForFunction(() => document.querySelector("#errorMessage").textContent === "Ollama returned a 500 error.");
    const detail = page.locator(".ollama-error-details");
    assert.equal(await detail.evaluate((node) => node.open), false);
    await detail.locator("summary").click();
    assert.match(await detail.locator("pre").textContent(), /SYNTHETIC_PRIVATE_ERROR <img/);
    assert.equal(await detail.locator("img").count(), 0);
    assert.equal(await page.locator("#prompt").inputValue(), "Trigger synthetic failure");
    await page.getByRole("button", { name: "Retry request" }).click();
    await page.waitForFunction(() => document.querySelector("#errorMessage").textContent === "Ollama returned a 500 error.");
    assert.equal(await page.getByText("Trigger synthetic failure", { exact: true }).count(), 1);
    assert.doesNotMatch(fs.readFileSync(path.join(directory, "test.log"), "utf8"), /SYNTHETIC_PRIVATE_ERROR/);
    await page.locator("#prompt").fill("");
    await page.locator("#newChat").click();
    assert.equal(await detail.evaluate((node) => node.hidden), true);
    assert.equal(await detail.locator("pre").textContent(), "");
    console.log("PASS: specific Ollama failure headline, collapsed literal details, retained draft, clear/reset, and no private error in logs");
    await mobile.reload();
    await waitForInitialChat(mobile);
    assert.equal(await mobile.getByText("Trigger synthetic failure", { exact: true }).count(), 1);
    await mobile.locator("#prompt").fill("Trigger synthetic failure");
    await mobile.locator("#send").click();
    await mobile.waitForFunction(() => document.querySelector("#errorMessage").textContent === "Ollama returned a 500 error.");
    await mobile.locator(".ollama-error-details summary").click();
    assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.match(await mobile.locator(".ollama-error-details pre").textContent(), /SYNTHETIC_PRIVATE_ERROR/);
    // Opening the diagnostics must leave recovery and Send reachable even on a short phone viewport.
    for (const height of [844, 600]) {
      await mobile.setViewportSize({ width: 390, height });
      // The browser dispatches viewport resize asynchronously. Measure after the
      // app has applied its height calculation and the browser has laid it out.
      await mobile.waitForFunction((expected) => window.innerHeight === expected
        && document.body.style.getPropertyValue("--chat-viewport-height") === `${expected}px`, height);
      for (const selector of [".error-retry", ".error-copy-reference", "#send"]) {
        const control = mobile.locator(selector);
        const bounds = await control.boundingBox();
        assert.ok(bounds && bounds.y >= 0 && bounds.y + bounds.height <= height,
          `${selector} is off-screen at 390 × ${height}: ${JSON.stringify(bounds)}`);
      }
    }
    await mobile.setViewportSize({ width: 390, height: 844 });
    await mobile.locator("#prompt").fill("");
    console.log("PASS: mobile diagnostics keep retry, copy reference, and Send visible at both viewport heights");

    await page.reload();
    await page.waitForFunction(() => document.querySelector("#messages").textContent.includes("Synthetic saved answer."));
    const settings = await first.newPage();
    trackErrors(settings);
    await settings.goto(`${base}/settings.html`);
    await settings.waitForFunction(() => document.querySelector("#ollamaBase").value.startsWith("http"));
    const validEndpoint = await settings.locator("#ollamaBase").inputValue();
    await settings.locator("#ollamaBase").fill("invalid hostname");
    await settings.locator("#saveOllamaBase").click();
    await settings.getByText("Inference endpoints must be complete HTTP(S) URLs.", { exact: true }).waitFor();
    assert.equal(await settings.locator("#ollamaBase").inputValue(), "invalid hostname");
    assert.equal(await settings.locator("#ollamaBaseHint").textContent(), "Your connection edits are still here.");
    await settings.locator("#ollamaBase").fill(validEndpoint);
    console.log("PASS: rejected endpoint keeps its draft and gives validation feedback without a reload prompt");
    const changeBackend = async (backend) => {
      await settings.locator("#inferenceBackend").selectOption(backend);
      const acknowledgment = settings.waitForResponse((response) => response.url().endsWith("/api/inference/config")
        && response.request().method() === "PUT" && response.ok());
      await settings.locator("#saveOllamaBase").click();
      await acknowledgment;
    };
    await page.locator("#prompt").fill("Keep this draft through a backend switch");
    // Reproduce a background tab that missed the Settings change. All jobs and
    // discovery requests still go to the real isolated Hypermania server.
    const oldConfig = await (await page.request.get(`${base}/api/inference/config`, {
      headers: { "X-Hypermania-Storage": "1" },
    })).json();
    await page.route("**/api/inference/config", (route) => route.fulfill({ json: oldConfig }));
    await changeBackend("llama.cpp");
    await page.locator("#send").click();
    await page.locator("#retryModels").waitFor({ state: "visible" });
    await page.locator(".error-retry").waitFor({ state: "hidden" });
    await page.unroute("**/api/inference/config");
    await page.locator("#retryModels").click();
    await page.waitForFunction(() => document.querySelector("#model").value === "synthetic-llama"
      && document.querySelector("#errorBox").hidden && !document.querySelector("#send").disabled);
    assert.equal(await page.locator("#prompt").inputValue(), "Keep this draft through a backend switch");
    assert.doesNotMatch(await page.locator("#messages").textContent(), /Synthetic llama\.cpp answer/);
    await page.locator("#send").click();
    await page.waitForFunction(() => document.querySelector("#messages").textContent.includes("Synthetic llama.cpp answer.")
      && !document.querySelector("#prompt").disabled);
    assert.match(await page.locator("#messages").textContent(), /Model: synthetic-llama · llama\.cpp/);
    await changeBackend("ollama");
    await settings.close();
    console.log("PASS: stale backend recovers with one action and preserves the draft until explicitly sent");

    await Promise.all([page.reload(), mobile.reload()]);
    for (const tab of [page, mobile]) {
      await tab.waitForFunction(() => document.querySelector("#messages").textContent.includes("Synthetic llama.cpp answer.")
        && document.querySelector("#model").value === "synthetic-model");
    }
    await mobile.locator("#prompt").fill("Save the newer chat revision");
    const newerSave = mobile.waitForResponse((response) => response.url().includes("/api/storage/conversations/")
      && response.request().method() === "PUT" && response.ok());
    await mobile.locator("#send").click();
    await newerSave;
    await mobile.waitForFunction(() => !document.querySelector("#prompt").disabled);
    await page.locator("#prompt").fill("Send from the older chat revision");
    await page.locator("#send").click();
    await page.waitForFunction(() => document.querySelector("#errorMessage").textContent.includes("could not be saved"));
    assert.match(await page.locator("#messages").textContent(), /Send from the older chat revision/);
    assert.match(await page.locator("#messages").textContent(), /Synthetic llama\.cpp answer\./);
    assert.equal(await page.locator("#retrySave").isVisible(), true);
    await mobile.reload();
    await mobile.waitForFunction(() => document.querySelector("#messages").textContent.includes("Save the newer chat revision"));
    assert.doesNotMatch(await mobile.locator("#messages").textContent(), /Send from the older chat revision/);
    console.log("PASS: a stale submission stays local and cannot overwrite the newer revision");

    const recoveredPrompt = "Keep streaming across a tab reload";
    const finishStreaming = holdReply(recoveredPrompt, record({ content: "Recovered partial." }), record({ content: " Final suffix." }));
    await mobile.locator("#prompt").fill(recoveredPrompt);
    await mobile.locator("#send").click();
    await mobile.getByText("Recovered partial.", { exact: true }).waitFor();
    await page.reload();
    await waitForInitialChat(page);
    assert.equal(await page.getByText(recoveredPrompt, { exact: true }).count(), 1);
    assert.equal(await page.getByText("Recovered partial.", { exact: true }).count(), 0);
    // The same browser event guards tab closure and reload. Check the guard
    // directly, then let the browser accept the reload and verify recovery.
    assert.ok(await mobile.evaluate(() => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    }));
    await mobile.reload();
    await mobile.getByText("Recovered partial.", { exact: true }).waitFor();
    await mobile.locator("#stopResponse").waitFor({ state: "visible" });
    assert.equal(modelRequests.get(recoveredPrompt), 1);
    finishStreaming();
    await mobile.getByText("Recovered partial. Final suffix.", { exact: true }).waitFor();
    await mobile.waitForFunction(() => !document.querySelector("#prompt").disabled);
    await mobile.reload();
    await mobile.getByText("Recovered partial. Final suffix.", { exact: true }).waitFor();
    assert.equal(await mobile.getByText(recoveredPrompt, { exact: true }).count(), 1);
    assert.equal(await mobile.getByText("Recovered partial. Final suffix.", { exact: true }).count(), 1);
    assert.equal(modelRequests.get(recoveredPrompt), 1);
    console.log("PASS: closing an active tab warns; accepting reload recovers and saves the same job once");

    const polishPrompt = "Recover the answer polishing stage";
    const polishRequest = `Write the final answer only for this request. Keep it concise and polished.\n\nUser request:\n${polishPrompt}`;
    const finishPolishing = holdReply(polishRequest, record({ content: "Recovered polished answer." }));
    const polishStarted = mobile.waitForResponse((response) => {
      const request = response.request();
      return request.method() === "POST" && request.url().endsWith("/api/chat/jobs")
        && request.postDataJSON().messages.at(-1).content === polishRequest && response.ok();
    });
    await mobile.locator("#prompt").fill(polishPrompt);
    await mobile.locator("#send").click();
    const { id: polishJobId } = await (await polishStarted).json();
    const resumedPolish = mobile.waitForResponse((response) => response.request().method() === "GET"
      && response.url().includes(`/api/chat/jobs/${polishJobId}?offset=0`) && response.ok());
    await mobile.reload();
    await resumedPolish;
    finishPolishing();
    await mobile.getByText("Recovered polished answer.", { exact: true }).waitFor();
    await mobile.waitForFunction(() => !document.querySelector("#prompt").disabled);
    assert.equal(modelRequests.get(polishPrompt), 1);
    assert.equal(modelRequests.get(polishRequest), 1);
    console.log("PASS: reload during polishing resumes the follow-up job without restarting either generation stage");

    const stopPrompt = "  Stop the recovered image request  ";
    const finishStopped = holdReply(stopPrompt.trim(), record({ content: "Discard this provisional answer." }));
    const imageFixture = {
      name: "recovery-fixture.png", mimeType: "image/png",
      buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jA3sAAAAASUVORK5CYII=", "base64"),
    };
    await mobile.locator("#images").setInputFiles(imageFixture);
    await mobile.locator("#attachmentToggle").filter({ hasText: "Show 1 image attached" }).waitFor();
    await mobile.locator("#prompt").fill(stopPrompt);
    await mobile.locator("#send").click();
    await mobile.getByText("Discard this provisional answer.", { exact: true }).waitFor();
    await mobile.reload();
    await mobile.getByText("Discard this provisional answer.", { exact: true }).waitFor();
    await mobile.locator("#stopResponse").click();
    await mobile.locator("#responseNotice").filter({ hasText: "Stopped. Your message and attachments are ready to send again." }).waitFor();
    assert.equal(await mobile.locator("#prompt").inputValue(), stopPrompt);
    assert.match(await mobile.locator("#attachmentToggle").textContent(), /1 image attached/);
    assert.equal(await mobile.getByText("Discard this provisional answer.", { exact: true }).count(), 0);
    assert.equal(modelRequests.get(stopPrompt.trim()), 1);
    finishStopped();
    // Start the next check with the same saved conversation and no pending image.
    await mobile.reload();
    await mobile.getByText("Recovered partial. Final suffix.", { exact: true }).waitFor();
    assert.equal(await mobile.getByText(stopPrompt.trim()).count(), 1);
    assert.equal(await mobile.getByText("Discard this provisional answer.", { exact: true }).count(), 0);
    console.log("PASS: Stop preserves the submitted image message and restores its draft without saving partial output");

    const savingPrompt = "Reload after the database commits";
    const saving = await holdSaveAcknowledgment(mobile);
    await mobile.locator("#images").setInputFiles(imageFixture);
    await mobile.locator("#attachmentToggle").filter({ hasText: "Show 1 image attached" }).waitFor();
    await mobile.locator("#prompt").fill(savingPrompt);
    await mobile.locator("#send").click();
    const committed = await waitForFixture(saving.first, "the first server commit");
    assert.equal(committed.status, 200);
    await mobile.reload();
    saving.release();
    const replay = await waitForFixture(saving.replay, "the save replay after reload");
    assert.deepEqual(replay.payload, committed.payload);
    assert.equal(replay.status, 200);
    assert.equal(Object.keys(replay.payload.blobLengths).length, 2, "the mutation reuses both stored images, including the stopped message's image");
    await mobile.waitForFunction(() => !document.querySelector("#prompt").disabled);
    assert.equal(modelRequests.get(savingPrompt), 1);
    assert.equal(await mobile.getByText(savingPrompt).count(), 1);
    await saving.remove();
    console.log("PASS: reload during save replays the original mutation and acknowledges the existing commit");

    const followUp = "Recover a text-only follow-up with a previously saved image";
    const finishFollowUp = holdReply(followUp, record({ content: "Attachment follow-up answered." }));
    const redundantUploads = [];
    const checkUploads = (request) => {
      if (request.method() === "PUT" && request.url().includes("/api/storage/chunks/")) redundantUploads.push(request.url());
    };
    mobile.on("request", checkUploads);
    await mobile.locator("#prompt").fill(followUp);
    await mobile.locator("#send").click();
    await mobile.getByText("Attachment follow-up answered.", { exact: true }).waitFor();
    await mobile.reload();
    await mobile.getByText("Attachment follow-up answered.", { exact: true }).waitFor();
    const followUpSaved = mobile.waitForResponse((response) => response.url().includes("/api/storage/conversations/")
      && response.request().method() === "PUT" && response.ok());
    finishFollowUp();
    await followUpSaved;
    await mobile.waitForFunction(() => !document.querySelector("#prompt").disabled);
    mobile.off("request", checkUploads);
    assert.deepEqual(redundantUploads, []);
    console.log("PASS: a recovered text-only follow-up reuses the saved image without uploads");

    const expiredPrompt = "  Restore the draft when the retained job is gone  ";
    const finishExpired = holdReply(expiredPrompt.trim(), record({ content: "Output from the expired fixture." }));
    await mobile.locator("#prompt").fill(expiredPrompt);
    await mobile.locator("#send").click();
    await mobile.getByText("Output from the expired fixture.", { exact: true }).waitFor();
    const jobRoute = /\/api\/chat\/jobs\/[^/?]+\?offset=/;
    await mobile.route(jobRoute, (route) => route.fulfill({ status: 404, json: { error: "This response is no longer available." } }));
    await mobile.reload();
    // Wait for discovery before checking the error. Earlier versions briefly
    // displayed the right banner, then cleared it as if discovery had failed.
    await mobile.waitForFunction(() => document.querySelector("#modelReadiness").hidden
      && document.querySelector("#model").value === "synthetic-model" && !document.querySelector("#prompt").disabled);
    await mobile.getByText("The response could not be completed.", { exact: true }).waitFor();
    assert.equal(await mobile.locator("#prompt").inputValue(), expiredPrompt);
    assert.match(await mobile.locator("#errorHint").textContent(), /no longer available/);
    const retry = mobile.getByRole("button", { name: "Retry request" });
    await retry.waitFor();
    assert.equal(await retry.isEnabled(), true);
    assert.equal(modelRequests.get(expiredPrompt.trim()), 1);
    await mobile.unroute(jobRoute);
    finishExpired();
    await mobile.locator("#prompt").fill("");
    console.log("PASS: a missing retained job restores the draft and never generates another response automatically");

    const recoveryTab = await first.newPage();
    recoveryTab.on("dialog", (dialog) => dialog.accept());
    trackErrors(recoveryTab);
    const storageHeaders = { "X-Hypermania-Storage": "1", "Content-Type": "application/json" };
    for (const action of ["deleted", "updated"]) {
      await recoveryTab.goto(base);
      await recoveryTab.waitForFunction(() => document.querySelector("#model").value === "synthetic-model"
        && !document.querySelector("#prompt").disabled);
      await recoveryTab.locator("#newChat").click();
      const prompt = `A chat ${action} after saving`;
      const awaitingReceipt = await holdSaveAcknowledgment(recoveryTab);
      await recoveryTab.locator("#prompt").fill(prompt);
      await recoveryTab.locator("#send").click();
      const initial = await waitForFixture(awaitingReceipt.first, `the commit of the ${action} chat`);
      assert.equal(initial.status, 200);
      const { id } = initial.payload.summary;
      const conversationUrl = `${base}/api/storage/conversations/${id}`;
      const saved = await (await mobile.request.get(conversationUrl, { headers: storageHeaders })).json();
      const deleteSaved = (revision) => mobile.request.delete(conversationUrl, {
        headers: storageHeaders, data: { revision, mutationId: randomUUID() },
      });
      const latestTitle = "Latest title from the other browser";
      if (action === "deleted") {
        assert.equal((await deleteSaved(saved.summary.revision)).status(), 200);
      } else {
        const { summary, schemaVersion, history, documents, blobLengths } = saved;
        const updated = await mobile.request.put(conversationUrl, {
          headers: storageHeaders,
          data: { summary: { ...summary, title: latestTitle }, revision: summary.revision, schemaVersion,
            history: [...history, { role: "user", content: "Newer saved turn" }], documents, blobLengths,
            mutationId: randomUUID() },
        });
        assert.equal(updated.status(), 200);
      }
      await recoveryTab.reload();
      awaitingReceipt.release();
      const oldReceipt = await waitForFixture(awaitingReceipt.replay, `the receipt for the ${action} chat`);
      assert.deepEqual(oldReceipt.payload, initial.payload);
      assert.equal(oldReceipt.status, 200, "the historical receipt remains an idempotent success");
      await recoveryTab.getByText(action === "deleted"
        ? "This chat was deleted after this response was saved." : "This chat changed after this response was saved.").waitFor();
      await recoveryTab.waitForFunction(() => !document.querySelector("#prompt").disabled);
      assert.match(await recoveryTab.locator("#messages").textContent(), new RegExp(prompt));
      assert.match(await recoveryTab.locator("#activeChatTitle").textContent(), /local copy/);
      assert.equal(await recoveryTab.locator("#retrySave").isVisible(), false);
      assert.equal(await recoveryTab.locator("#send").isEnabled(), false);
      assert.equal(await recoveryTab.locator(".conversation-open").filter({ hasText: prompt }).count(), 0);
      assert.equal(modelRequests.get(prompt), 1);
      await awaitingReceipt.remove();
      if (action === "updated") {
        assert.equal(await recoveryTab.locator(".conversation-open").filter({ hasText: latestTitle }).count(), 1);
        assert.equal((await deleteSaved(saved.summary.revision + 1)).status(), 200);
      }
    }
    await recoveryTab.close();
    console.log("PASS: save replay preserves the local answer and respects a chat deleted or updated elsewhere");

    await page.goto(`${base}/prompts.html`);
    await page.waitForFunction(() => Boolean(window.hypermaniaPromptsReady));
    await page.evaluate(() => window.hypermaniaPromptsReady);
    await page.locator("#savedPromptTitle").fill("Shared prompt");
    await page.locator("#savedPromptContent").fill("Original prompt text");
    await page.locator("#savedPromptForm button[type=submit]").click();
    await page.waitForFunction(() => document.querySelector("#savedPromptsStatus").textContent === "Prompt saved.");
    await mobile.goto(`${base}/prompts.html`);
    await mobile.locator("#savedPromptList button").press("Enter");
    assert.equal(await mobile.locator("#savedPromptContent").inputValue(), "Original prompt text");
    assert.equal(await mobile.locator("#savedPromptTitle").evaluate((node) => node === document.activeElement), true);
    await mobile.keyboard.press("Tab");
    assert.equal(await mobile.locator("#savedPromptContent").evaluate((node) => node === document.activeElement), true);
    console.log("PASS: keyboard selection focuses the saved prompt name and Tab reaches its text");
    await page.locator("#savedPromptContent").fill("Newer version");
    await page.locator("#savedPromptForm button[type=submit]").click();
    await page.waitForFunction(() => document.querySelectorAll("#savedPromptVersions details").length === 2);
    await mobile.locator("#savedPromptContent").fill("Stale edit");
    await mobile.locator("#savedPromptForm button[type=submit]").click();
    await mobile.waitForFunction(() => document.querySelector("#savedPromptsStatus").textContent.includes("another browser"));
    assert.equal(await mobile.locator("#savedPromptContent").inputValue(), "Stale edit");
    await mobile.locator("#reloadSavedPrompts").click();
    await mobile.locator("#savedPromptList button").click();
    await mobile.locator("#savedPromptContent").fill("Stale edit");
    await mobile.locator("#savedPromptForm button[type=submit]").click();
    await mobile.waitForFunction(() => document.querySelector("#savedPromptsStatus").textContent === "Prompt saved.");
    console.log("PASS: shared prompt versions, stale conflict, and reload/reapply recovery");

    await page.goto(`${base}/settings.html`);
    await page.waitForFunction(() => document.querySelector("#systemInstruction").value.length > 0);
    await page.locator("#systemInstruction").fill("Shared server instruction");
    await page.locator("#saveSystemInstruction").click();
    await page.waitForFunction(() => document.querySelector("#instructionSaveState").textContent === "Saved");
    await mobile.goto(`${base}/settings.html`);
    await mobile.waitForFunction(() => document.querySelector("#systemInstruction").value === "Shared server instruction");
    console.log("PASS: preferences shared across independent browser contexts");

    await page.evaluate(async () => {
      const request = indexedDB.open("hypermania-chats", 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("conversations", { keyPath: "id" });
        request.result.createObjectStore("conversationData", { keyPath: "id" });
      };
      const db = await new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = reject; });
      const tx = db.transaction(["conversations", "conversationData"], "readwrite");
      for (const [id, schemaVersion] of [["old-key", 1], ["pdf-key", 2]]) {
        tx.objectStore("conversations").put({ id, title: `Imported ${id}`, model: "synthetic-model", revision: 1, createdAt: "2025-01-01", updatedAt: "2025-01-01" });
        tx.objectStore("conversationData").put({ id, schemaVersion,
          history: [{ role: "user", content: "Legacy question", ...(schemaVersion === 2 ? { documentIds: ["pdf"] } : {}) }],
          ...(schemaVersion === 2 ? { documents: [{ id: "pdf", name: "Synthetic.pdf", pages: [{ number: 1, text: "Native text", image: "AAAA" }] }] } : {}),
        });
      }
      await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = reject; });
      db.close();
      localStorage.setItem("hypermania.prompts.v1", JSON.stringify([{ id: "old-prompt", versions: [{ title: "Legacy prompt", content: "Legacy text", savedAt: "2025-01-01" }] }]));
    });
    await page.locator("#importBrowserData").click();
    await page.waitForFunction(() => document.querySelector("#browserImportStatus").textContent.includes("3 imported, 0 already imported, 0 need attention"));
    await page.locator("#importBrowserData").click();
    await page.waitForFunction(() => document.querySelector("#browserImportStatus").textContent.includes("0 imported, 3 already imported, 0 need attention"));
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("hypermania.prompts.v1"))[0].versions[0].content), "Legacy text");
    await mobile.goto(base);
    await mobile.waitForFunction(() => document.querySelectorAll(".conversation-open").length === 3);
    console.log("PASS: schema-v1/v2 browser import, dated prompts, repeat-import deduplication, originals retained");
    assert.deepEqual(errors, []);
    await browser.close(); browser = null;
    const exited = once(child, "exit"); child.kill(); await exited; child = null;
    const restored = openStorage(database);
    assert.equal(restored.list().length, 3);
    assert.equal(restored.settings("preferences").value.systemInstruction, "Shared server instruction");
    restored.close();
    console.log("PASS: process-stop reopen preserves shared data; zero browser page errors");
  } finally {
    if (browser) await browser.close();
    if (child && child.exitCode === null) { const exited = once(child, "exit"); child.kill(); await exited; }
    await new Promise((resolve) => upstream.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
