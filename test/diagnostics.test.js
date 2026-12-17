const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");

const diagnosticsHeader = { "X-Hypermania-Diagnostics": "1" };
const storageHeader = { "X-Hypermania-Storage": "1" };
const secret = "PRIVATE_DIAGNOSTICS_FIXTURE";

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "hypermania-diagnostics-"));
  const logFile = path.join(directory, "test.log");
  const pending = new Map();
  const mock = http.createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts).toString());
    const prompt = body.messages.at(-1).content;
    if (prompt.startsWith("hold")) {
      pending.set(prompt, res);
      return;
    }
    if (prompt === "upstream-error") {
      res.writeHead(500);
      res.end(JSON.stringify({ error: secret }));
      return;
    }
    res.end(JSON.stringify({ message: { content: secret }, done: true }) + "\n");
  });
  const ollamaPort = await listen(mock);
  let child;
  let base;
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
  }
  t.after(async () => {
    await stop();
    mock.closeAllConnections();
    await new Promise((resolve) => mock.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });
  async function start(cidr = "127.0.0.1/32", selectedLog = logFile) {
    const reservation = http.createServer();
    const port = await listen(reservation);
    await new Promise((resolve) => reservation.close(resolve));
    const app = spawn(process.execPath, [path.join(__dirname, "../server.js")], { env: { ...process.env,
      PORT: String(port), HYPERMANIA_LOG_FILE: selectedLog, HYPERMANIA_DATA_FILE: path.join(directory, "test.sqlite"),
      HYPERMANIA_DIAGNOSTICS_CIDR: cidr, HYPERMANIA_ORIGIN: "", OLLAMA_BASE: `http://127.0.0.1:${ollamaPort}`,
    } });
    child = app;
    base = `http://127.0.0.1:${port}`;
    await new Promise((resolve, reject) => {
      let output = "";
      const deadline = setTimeout(() => reject(new Error(`Hypermania did not start. ${output}`)), 5000);
      app.once("exit", (code) => { clearTimeout(deadline); reject(new Error(`Hypermania exited with ${code}. ${output}`)); });
      app.stderr.on("data", (chunk) => { output += chunk; });
      app.stdout.on("data", (chunk) => {
        output += chunk;
        if (output.includes("Writing debug log")) { clearTimeout(deadline); resolve(); }
      });
    });
  }
  async function request(route, { method = "GET", headers = {}, body, signal } = {}) {
    return fetch(`${base}${route}`, { method, headers: body ? { ...headers, "Content-Type": "application/json" } : headers,
      body: body === undefined ? undefined : JSON.stringify(body), signal });
  }
  async function read(route) {
    const response = await request(route, { headers: diagnosticsHeader });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("access-control-allow-origin"), null);
    return response.json();
  }
  async function rawRequest(route, headers = diagnosticsHeader) {
    return new Promise((resolve, reject) => {
      const req = http.request(base, { path: route, headers }, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
        res.on("error", reject);
      });
      req.on("error", reject);
      req.end();
    });
  }
  return { start, stop, request, rawRequest, read, pending, logFile, dataFile: path.join(directory, "test.sqlite"),
    attemptLogFile: path.join(directory, "test.sqlite.attempts.log") };
}

async function eventually(getValue) {
  for (let index = 0; index < 100; index++) {
    const value = await getValue();
    if (value) return value;
    await delay(25);
  }
  assert.fail("Timed out waiting for the diagnostic event.");
}

function trace(requestId, threadId) {
  return { "X-Hypermania-Request-Id": requestId, "X-Hypermania-Thread-Id": threadId };
}

function jobBody(jobId, content, savedChat) {
  return { jobId, model: "mock", messages: [{ role: "user", content }], savedChat };
}

test("a pending answer exposes Ollama progress and preview, then a committed receipt hides the attempts", async (t) => {
  const f = await fixture(t);
  await f.start();
  const requestId = randomUUID();
  const threadId = randomUUID();
  const conversationId = "imported-conversation";
  const route = `/api/storage/conversations/${conversationId}`;
  const summary = { id: conversationId, threadId, title: "Chat", model: "mock", revision: 0,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  const prompt = { summary, mutationId: randomUUID(), revision: 0, schemaVersion: 2,
    history: [{ role: "user", content: secret }], documents: [], blobLengths: {} };
  const savedPrompt = await f.request(route, { method: "PUT", headers: storageHeader, body: prompt });
  assert.equal(savedPrompt.status, 200);
  const jobId = randomUUID();
  const first = jobBody(jobId, "hold-preview", { id: conversationId, revision: 1 });
  const start = (body) => f.request("/api/chat/jobs", { method: "POST", headers: trace(requestId, threadId), body });
  assert.equal((await start(first)).status, 202);
  const upstream = await eventually(() => f.pending.get("hold-preview"));
  assert.equal((await start(first)).status, 202, "replaying admission does not dispatch a second request");
  const attemptsRoute = `/api/chat/attempts?requestId=${requestId}`;
  const logsRoute = `/api/logs?requestId=${requestId}`;
  const chatRoute = `/api/chat/logs?threadId=${threadId}&requestId=${requestId}`;
  const waiting = await f.read(attemptsRoute);
  assert.equal(waiting.attempts.length, 1);
  assert.equal(waiting.attempts[0].turnSaveStatus, "no_commit_recorded");
  assert.equal(waiting.attempts[0].upstreamContact, "unconfirmed");
  assert.equal(waiting.attempts[0].jobId, jobId);
  const timeline = await f.read(logsRoute);
  assert.equal(timeline.jobs[0].phase, "waiting");
  assert.equal(timeline.jobs[0].lastOutputAt, null);

  upstream.write(JSON.stringify({ message: { thinking: secret } }) + "\n");
  const thinking = await eventually(async () => {
    const current = await f.read(logsRoute);
    return current.jobs[0]?.phase === "thinking" && current.jobs[0];
  });
  assert.ok(thinking.lastOutputAt);
  upstream.write(JSON.stringify({ message: { content: secret } }) + "\n");
  const transcript = await eventually(async () => {
    const current = await f.read(chatRoute);
    return current.retainedOutputs[0]?.content && current;
  });
  assert.equal(transcript.messages[0].content, secret);
  assert.equal(transcript.retainedOutputs[0].thinking, secret);
  assert.equal(transcript.retainedOutputs[0].jobId, jobId);
  upstream.end(JSON.stringify({ done: true }) + "\n");

  const fallback = randomUUID();
  assert.equal((await start(jobBody(fallback, "fallback", first.savedChat))).status, 202);
  const attempts = await eventually(async () => {
    const current = await f.read(attemptsRoute);
    return current.attempts.length === 2 && current.attempts.every((attempt) => attempt.status === "complete") && current.attempts;
  });
  assert.equal(new Set(attempts.map(({ attemptId }) => attemptId)).size, 2);
  assert.ok(attempts.every(({ upstreamContact }) => upstreamContact === "responded"));
  assert.doesNotMatch(JSON.stringify(await f.read(logsRoute)), new RegExp(secret));
  assert.doesNotMatch(JSON.stringify(attempts), new RegExp(secret));

  const answer = { ...prompt, answerRequestId: requestId, revision: 1, mutationId: randomUUID(),
    history: [...prompt.history, { role: "assistant", content: secret, thinking: secret, backend: "ollama" }] };
  const save = (body) => f.request(route, { method: "PUT", headers: { ...storageHeader, ...trace(requestId, threadId) }, body });
  assert.equal((await save({ ...answer, revision: 0 })).status, 409);
  assert.ok((await f.read(logsRoute)).events.some((event) => event.source === "storage"
    && event.event === "operation_failed" && event.status === 409));
  assert.equal((await f.read(attemptsRoute)).attempts.length, 2);
  assert.equal((await save(answer)).status, 200);
  assert.equal((await save(answer)).status, 200, "the identical mutation represents a lost acknowledgment retry");
  assert.deepEqual((await f.read(attemptsRoute)).attempts, []);
  const committed = await f.read(`${attemptsRoute}&includeCommitted=1`);
  assert.ok(committed.attempts.every((attempt) => attempt.turnSaveStatus === "committed" && attempt.committedRevision === 2));
  const saved = await f.read(`/api/chat/logs?conversationId=${conversationId}&limit=1`);
  assert.equal(saved.messages[0].thinking, secret);
  assert.equal(saved.nextBefore, 1);
  assert.deepEqual(saved.retainedOutputs, []);
  assert.equal((await f.read(`/api/chat/logs?conversationId=${conversationId}&before=${saved.nextBefore}`)).messages[0].role, "user");

  // A physical redispatch after the answer committed must not inherit the earlier receipt.
  const redispatch = randomUUID();
  assert.equal((await start(jobBody(redispatch, "hold-redispatch", { id: conversationId, revision: 2 }))).status, 202);
  await eventually(() => f.pending.get("hold-redispatch"));
  const uncommitted = (await f.read(attemptsRoute)).attempts;
  assert.equal(uncommitted.length, 1);
  assert.equal(uncommitted[0].jobId, redispatch);
  const staleRedispatch = randomUUID();
  assert.equal((await start(jobBody(staleRedispatch, "hold-stale-revision", first.savedChat))).status, 202);
  await eventually(() => f.pending.get("hold-stale-revision"));
  assert.ok((await f.read(attemptsRoute)).attempts.some((attempt) => attempt.jobId === staleRedispatch));
});

test("diagnostic log readers refuse file aliases and the static server cannot follow an outside link", async (t) => {
  const f = await fixture(t);
  await f.start();
  const requestId = randomUUID();
  const outside = path.join(path.dirname(f.logFile), "other-private.log");
  const record = `${new Date(Date.now() - 1000).toISOString()} ${JSON.stringify({ source: "client", event: "generation_idle", requestId, idleSeconds: 8123 })}\n`;
  await fs.writeFile(outside, record);
  await fs.rm(f.logFile, { force: true });
  await fs.link(outside, f.logFile);
  const result = await f.read(`/api/logs?requestId=${requestId}`);
  assert.deepEqual(result.events, []);
  assert.equal(result.coverage.logReadFailed, true);
  assert.equal((await f.request("/api/log", { method: "POST", body: { event: "generation_idle", idleSeconds: 1 } })).status, 204);
  assert.equal(await fs.readFile(outside, "utf8"), record);

  const alias = path.resolve(__dirname, "../public", `diagnostics-test-${randomUUID()}`);
  try { await fs.symlink(path.dirname(outside), alias, process.platform === "win32" ? "junction" : "dir"); }
  catch (error) {
    if (error.code === "EPERM" || error.code === "EACCES") { t.skip("Filesystem link creation is unavailable."); return; }
    throw error;
  }
  t.after(() => fs.rm(alias, { force: true }));
  const exposed = await f.rawRequest(`/${path.basename(alias)}/other-private.log`, {});
  assert.equal(exposed.status, 403);
  assert.doesNotMatch(exposed.body, new RegExp(requestId));
});

test("diagnostic paths stay pinned if a log parent is replaced while the server runs", async (t) => {
  const f = await fixture(t);
  const parent = path.join(path.dirname(f.logFile), "original");
  const foreign = path.join(path.dirname(f.logFile), "foreign");
  await fs.mkdir(parent);
  await fs.mkdir(foreign);
  const selectedLog = path.join(parent, "configured.log");
  await f.start("127.0.0.1/32", selectedLog);
  const requestId = randomUUID();
  await fs.writeFile(path.join(foreign, "configured.log"), `${new Date(Date.now() - 1000).toISOString()} ${JSON.stringify({ source: "client", event: "generation_idle", requestId, idleSeconds: 8123 })}\n`);
  await fs.rename(parent, `${parent}-old`);
  try { await fs.symlink(foreign, parent, process.platform === "win32" ? "junction" : "dir"); }
  catch (error) {
    if (error.code === "EPERM" || error.code === "EACCES") { t.skip("Filesystem link creation is unavailable."); return; }
    throw error;
  }
  const result = await f.read(`/api/logs?requestId=${requestId}`);
  assert.deepEqual(result.events, []);
  assert.equal(result.coverage.logReadFailed, true);
});

test("log pulling rejects path parameters, traversal encodings and legacy route aliases", async (t) => {
  const f = await fixture(t);
  await f.start();
  const requests = [
    "/api/logs?file=../../storage.js", "/api/logs?path=C%3A%5CWindows%5Cwin.ini",
    "/api/logs?format=raw", "/api/chat/attempts?filename=private.log",
    "/api/logs?requestId=..%2F..%2Fdata%2Fhypermania.sqlite", "/api/logs?threadId=%252e%252e%252f",
    "/api/chat/logs?conversationId=..%5C..%5Cstorage.js", "/api/chat/attempts?before=../../server.js",
    "/api/logs/../../server.js", "/api/logs%2f..%2fserver.js", "/api/chat/logs%2f..%2fserver.js",
    "/api/chat/%6cogs", "/api/logs%252f..%252fserver.js", "/api/logs/..\\..\\server.js",
  ];
  for (const route of requests) {
    const response = await f.rawRequest(route);
    assert.ok([400, 403, 404].includes(response.status), `${route}: ${response.status}`);
    assert.equal(response.headers["access-control-allow-origin"], undefined);
    assert.doesNotMatch(response.body, /function |DatabaseSync|HYPERMANIA_LOG_FILE/);
  }
  const ingest = await f.rawRequest("/api/log");
  assert.equal(ingest.status, 405);
  const rebinding = await f.rawRequest("/api/logs", { ...diagnosticsHeader, Host: "untrusted.example" });
  assert.equal(rebinding.status, 403);
});

test("the processing APIs project only permitted metadata, even for hostile client log fields", async (t) => {
  const f = await fixture(t);
  await f.start();
  const requestId = randomUUID();
  const threadId = randomUUID();
  const submitted = await f.request("/api/log", { method: "POST", headers: trace(requestId, threadId), body: {
    source: "upstream_attempt", event: "generation_idle", attemptId: randomUUID(), idleSeconds: 3,
    message: secret, content: secret, thinking: secret, filename: secret, credentials: { token: secret },
    conversationId: secret, reason: secret, status: secret,
  } });
  assert.equal(submitted.status, 204);
  const timeline = await f.read(`/api/logs?requestId=${requestId}`);
  assert.equal(timeline.events.length, 1);
  const [event] = timeline.events;
  assert.deepEqual(Object.keys(event).sort(), ["event", "idleSeconds", "requestId", "source", "threadId", "timestamp"].sort());
  assert.equal(event.source, "client");
  assert.equal(event.idleSeconds, 3);
  assert.doesNotMatch(JSON.stringify(timeline), new RegExp(secret));
  assert.deepEqual((await f.read(`/api/chat/attempts?requestId=${requestId}`)).attempts, []);
});

test("an attempt with no conversation survives restart, and the direct proxy records HTTP failures", async (t) => {
  const f = await fixture(t);
  await f.start();
  const requestId = randomUUID();
  const threadId = randomUUID();
  const jobId = randomUUID();
  const start = await f.request("/api/chat/jobs", { method: "POST", headers: trace(requestId, threadId),
    body: jobBody(jobId, "hold-restart") });
  assert.equal(start.status, 202);
  await eventually(() => f.pending.get("hold-restart"));
  const first = (await f.read(`/api/chat/attempts?threadId=${threadId}`)).attempts[0];
  assert.equal(first.turnSaveStatus, "unknown");
  // The public browser log must not be able to evict attempt discovery, even when noisy.
  const noisy = await f.request("/api/log", { method: "POST", body: { event: "noise", message: "a".repeat(9 * 1024 * 1024) } });
  assert.equal(noisy.status, 413);
  await fs.appendFile(f.logFile, "a".repeat(9 * 1024 * 1024) + "\n");
  await f.stop();
  await f.start();
  const found = await f.read(`/api/chat/attempts?requestId=${requestId}`);
  assert.equal(found.attempts[0].attemptId, first.attemptId);
  assert.equal(found.attempts[0].upstreamContact, "unconfirmed");
  const timeline = await f.read(`/api/logs?requestId=${requestId}`);
  assert.ok(timeline.events.some((event) => event.attemptId === first.attemptId));
  assert.deepEqual(timeline.jobs, []);
  assert.equal((await f.request(`/api/chat/logs?threadId=${threadId}`, { headers: diagnosticsHeader })).status, 404);

  const directId = randomUUID();
  const response = await f.request("/api/chat", { method: "POST", headers: trace(directId, threadId),
    body: jobBody(randomUUID(), "upstream-error") });
  assert.equal(response.status, 500);
  const direct = (await f.read(`/api/chat/attempts?requestId=${directId}`)).attempts[0];
  assert.equal(direct.kind, "direct");
  assert.equal(direct.upstreamStatus, 500);
  assert.equal(direct.upstreamContact, "responded");
  assert.equal(direct.turnSaveStatus, "not_applicable");
  assert.equal(direct.reason, "upstream_http_error");
  assert.doesNotMatch(JSON.stringify(await f.read(`/api/logs?requestId=${directId}`)), new RegExp(secret));

  // A direct upstream stream failure after headers must not crash the server or masquerade as a clean EOF.
  const interruptedId = randomUUID();
  const responsePromise = f.request("/api/chat", { method: "POST", headers: trace(interruptedId, threadId),
    body: jobBody(randomUUID(), "hold-direct-stream") });
  const upstream = await eventually(() => f.pending.get("hold-direct-stream"));
  upstream.write(JSON.stringify({ message: { content: "partial" } }) + "\n");
  const interrupted = await responsePromise;
  assert.equal(interrupted.status, 200);
  upstream.destroy();
  await assert.rejects(interrupted.text());
  await eventually(async () => {
    const current = await f.read(`/api/chat/attempts?requestId=${interruptedId}`);
    return current.attempts[0]?.status === "failed" && current.attempts[0].reason === "transport_error";
  });
});

test("attempts remain discoverable when the conversation database cannot be opened", async (t) => {
  const f = await fixture(t);
  await f.start();
  const requestId = randomUUID();
  const jobId = randomUUID();
  assert.equal((await f.request("/api/chat/jobs", { method: "POST", headers: trace(requestId, randomUUID()),
    body: jobBody(jobId, "hold-database-failure", { id: randomUUID(), revision: 1 }) })).status, 202);
  await eventually(() => f.pending.get("hold-database-failure"));
  const route = `/api/chat/attempts?requestId=${requestId}`;
  assert.equal((await f.read(route)).attempts[0].turnSaveStatus, "no_commit_recorded");
  await f.stop();
  // Replace only the isolated fixture's database to simulate a storage outage after dispatch.
  await fs.writeFile(f.dataFile, "invalid fixture database");
  await f.start();
  const recovered = (await f.read(route)).attempts[0];
  assert.equal(recovered.jobId, jobId);
  assert.equal(recovered.turnSaveStatus, "unknown");
});

test("disconnecting a direct chat client aborts its upstream request before response headers", async (t) => {
  const f = await fixture(t);
  await f.start();
  const requestId = randomUUID();
  const controller = new AbortController();
  const requested = f.request("/api/chat", { method: "POST", headers: trace(requestId, randomUUID()),
    body: jobBody(randomUUID(), "hold-client-disconnect"), signal: controller.signal });
  const upstream = await eventually(() => f.pending.get("hold-client-disconnect"));
  controller.abort();
  await assert.rejects(requested, { name: "AbortError" });
  await eventually(() => upstream.destroyed);
  const result = await eventually(async () => {
    const current = await f.read(`/api/chat/attempts?requestId=${requestId}`);
    return current.attempts[0]?.status === "canceled" && current.attempts[0];
  });
  assert.equal(result.upstreamContact, "unconfirmed");

  const streamingId = randomUUID();
  const streamingController = new AbortController();
  const streamingRequest = f.request("/api/chat", { method: "POST", headers: trace(streamingId, randomUUID()),
    body: jobBody(randomUUID(), "hold-stream-client-disconnect"), signal: streamingController.signal });
  const streamingUpstream = await eventually(() => f.pending.get("hold-stream-client-disconnect"));
  streamingUpstream.write(JSON.stringify({ message: { content: "partial" } }) + "\n");
  const streamingResponse = await streamingRequest;
  streamingController.abort();
  await assert.rejects(streamingResponse.text(), { name: "AbortError" });
  await eventually(() => streamingUpstream.destroyed);
  const streamingResult = await eventually(async () => {
    const current = await f.read(`/api/chat/attempts?requestId=${streamingId}`);
    return current.attempts[0]?.status === "canceled" && current.attempts[0];
  });
  assert.equal(streamingResult.upstreamContact, "responded");
});

test("attempt discovery pages past 500 records and reports write failures with live UUIDs", async (t) => {
  const f = await fixture(t);
  await f.start();
  const requestId = randomUUID();
  const timestamp = new Date(Date.now() - 1000).toISOString();
  const ids = Array.from({ length: 501 }, randomUUID);
  await fs.writeFile(f.attemptLogFile, ids.map((attemptId) => `${timestamp} ${JSON.stringify({
    source: "upstream_attempt", event: "dispatch", kind: "direct", attemptId, requestId, startedAt: Date.parse(timestamp),
  })}\n`).join(""));
  const route = `/api/chat/attempts?requestId=${requestId}`;
  const first = await f.read(route);
  assert.equal(first.attempts.length, 500);
  assert.ok(first.nextBefore);
  const second = await f.read(`${route}&before=${encodeURIComponent(first.nextBefore)}`);
  assert.equal(second.attempts.length, 1);
  assert.equal(second.nextBefore, null);
  assert.deepEqual(new Set([...first.attempts, ...second.attempts].map(({ attemptId }) => attemptId)), new Set(ids));

  await fs.unlink(f.attemptLogFile);
  await fs.mkdir(f.attemptLogFile);
  const liveRequestId = randomUUID();
  const jobId = randomUUID();
  assert.equal((await f.request("/api/chat/jobs", { method: "POST", headers: trace(liveRequestId, randomUUID()),
    body: jobBody(jobId, "hold-write-failure") })).status, 202);
  await eventually(() => f.pending.get("hold-write-failure"));
  const result = await f.read(`/api/chat/attempts?requestId=${liveRequestId}`);
  assert.equal(result.attempts[0].jobId, jobId);
  assert.ok(result.attempts[0].attemptId);
  assert.equal(result.coverage.attemptLogReadFailed, true);
  assert.equal(result.coverage.attemptWriteFailures, 1);
});

test("the diagnostics routes stay private and report bounded, filtered log coverage", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.start("127.0.0.1/32", path.join(__dirname, "../public", `${randomUUID()}.log`)),
    /diagnostic log must be outside static asset directories/);
  await assert.rejects(f.start("127.0.0.1/32", f.attemptLogFile), /diagnostic log must be separate/);
  await f.start("");
  assert.equal((await f.request("/api/logs", { headers: diagnosticsHeader })).status, 404);
  await f.stop();
  await f.start("192.168.0.0/24");
  assert.equal((await f.request("/api/logs", { headers: diagnosticsHeader })).status, 403);
  await f.stop();
  await f.start();
  for (const route of ["/api/logs", "/api/chat/logs", "/api/chat/attempts"]) {
    assert.equal((await f.request(route)).status, 403);
    const crossOrigin = await f.request(route, { headers: { ...diagnosticsHeader, Origin: "https://other.example" } });
    assert.equal(crossOrigin.status, 403);
    assert.equal(crossOrigin.headers.get("access-control-allow-origin"), null);
    assert.equal((await f.request(route, { method: "OPTIONS", headers: diagnosticsHeader })).status, 405);
    assert.equal((await f.request(route, { headers: { ...diagnosticsHeader, "X-Forwarded-For": "192.168.0.2" } })).status, 403);
  }
  assert.equal((await f.request("/api/chat/logs/extra", { headers: diagnosticsHeader })).status, 404);
  assert.equal((await f.request("/api/logs?hours=24&hours=48", { headers: diagnosticsHeader })).status, 400);
  assert.equal((await f.request("/api/logs?hours=169", { headers: diagnosticsHeader })).status, 400);

  const requestId = randomUUID();
  const row = (hoursAgo, fields) => `${new Date(Date.now() - hoursAgo * 3600000).toISOString()} ${JSON.stringify({
    source: "client", event: "generation_idle", requestId, message: secret, ...fields,
  })}\n`;
  await fs.appendFile(f.logFile, row(30, { idleSeconds: 30 }) + "malformed\n" + row(1, { idleSeconds: 1 }));
  assert.equal((await f.read(`/api/logs?requestId=${requestId}`)).events.length, 1);
  const expanded = await f.read(`/api/logs?hours=48&requestId=${requestId}`);
  assert.deepEqual(expanded.events.map(({ idleSeconds }) => idleSeconds), [30, 1]);
  assert.equal(expanded.coverage.malformedRecords, 1);
  assert.doesNotMatch(JSON.stringify(expanded), new RegExp(secret));
  await fs.appendFile(f.logFile, "unfinished record");
  assert.equal((await f.read(`/api/logs?hours=48&requestId=${requestId}`)).coverage.partialTail, true);
  await fs.appendFile(f.logFile, "a".repeat(8 * 1024 * 1024) + "\n" + row(1, { idleSeconds: 10 }).repeat(501));
  const bounded = await f.read(`/api/logs?hours=48&requestId=${requestId}`);
  assert.equal(bounded.events.length, 500);
  assert.equal(bounded.coverage.scanLimited, true);
  assert.equal(bounded.coverage.resultLimited, true);
});
