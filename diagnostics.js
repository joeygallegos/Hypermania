const fs = require("node:fs/promises");
const { O_RDONLY, O_NONBLOCK = 0, O_NOFOLLOW = 0 } = require("node:fs").constants;
const path = require("node:path");
const { BlockList, isIP } = require("node:net");
const { StorageError } = require("./storage");
const { isValidDocumentAnalysisProgress } = require("./public/chat-history");
const { DOCUMENT_FAILURES } = require("./document-analysis");

const ROUTES = ["/api/logs", "/api/chat/logs", "/api/chat/attempts"];
const MAX_LOG_BYTES = 8 * 1024 * 1024;
const MAX_RESULTS = 500;
const MAX_PREVIEW_CHARS = 32 * 1024;
const HOUR = 60 * 60 * 1000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const CONVERSATION_ID = /^[\w-]{1,128}$/;
const STAGES = ["prompt_save", "inference_preparation", "pdf_preparation", "chat_title", "answer_save", "extracting", "aggregating"];
const OUTCOMES = ["started", "completed", "failed", "skipped"];
const JOB_STATES = ["running", "complete", "failed", "canceled"];
const FAILURES = ["invalid_json", "invalid_payload", "capacity", "transport_error", "generation_timeout",
  "inference_config_unavailable", "upstream_http_error", "upstream_stream_error", "upstream_empty_response",
  "invalid_inference_input", "response_limit", ...DOCUMENT_FAILURES];
const EVENTS = {
  client: ["chat_stage", "send_start", "send_error", "send_stopped", "stream_started", "stream_thinking_seen",
    "stream_answer_seen", "generation_idle", "ollama_ping_failed", "polish_start", "polish_complete",
    "fallback_response", "stream_without_final_answer", "conversation_save_error"],
  pdf: ["render_started", "rendered", "render_failed"],
  chat_job: ["started", "finished", "rejected", "document_batch_failed"],
  upstream_attempt: ["dispatch", "response", "finished"],
  proxy: ["request_start", "request_failed", "response_empty_body", "request_end"],
  server: ["request_failed"],
  storage: ["operation_failed"],
};
const NUMBER_FIELDS = ["status", "upstreamStatus", "bytes", "chars", "promptChars", "replyChars", "thinkingChars",
  "contentChars", "idleSeconds", "failures", "attachmentIndex", "attachmentCount", "imageCount", "documentCount",
  "pages", "inputBytes", "outputBytes", "textPages", "textChars", "totalDurationNs", "loadDurationNs",
  "promptEvalCount", "promptEvalCachedCount", "promptEvalDurationNs", "evalCount", "evalDurationNs",
  "availableDocuments", "sourcePages", "processedPages", "totalBatches", "completedBatches", "failedBatches", "totalDocuments", "completedDocuments",
  "documentIndex", "batchIndex", "totalDocumentBatches"];

function addressType(address) { return isIP(address) === 6 ? "ipv6" : "ipv4"; }

function configureSubnet(value) {
  if (!value) return null;
  const [address, prefix, extra] = value.split("/");
  const version = isIP(address);
  const bits = Number(prefix);
  // Require a specific local range. A public or catch-all range could make saved chats internet-accessible.
  const localRange = version === 4 && (
    (/^10\./.test(address) && bits >= 8) || (/^172\.(1[6-9]|2\d|3[01])\./.test(address) && bits >= 12)
    || (/^192\.168\./.test(address) && bits >= 16) || (/^127\./.test(address) && bits >= 8));
  const localV6 = version === 6 && ((/^f[cd]/i.test(address) && bits >= 7) || (address === "::1" && bits === 128));
  if (extra !== undefined || !/^\d{1,3}$/.test(prefix || "") || bits > (version === 4 ? 32 : 128)
    || !(localRange || localV6)) throw new Error("HYPERMANIA_DIAGNOSTICS_CIDR must specify a private or loopback subnet.");
  const subnet = new BlockList();
  subnet.addSubnet(address, bits, addressType(address));
  return subnet;
}

function isDirectCaller(req, subnet) {
  const { remoteAddress, localAddress } = req.socket;
  if (!isIP(remoteAddress) || !subnet.check(remoteAddress, addressType(remoteAddress))
    || req.headers["x-hypermania-diagnostics"] !== "1" || req.headers.origin !== undefined
    || req.headers["sec-fetch-site"] !== undefined || req.headers.forwarded !== undefined
    || req.headers["x-forwarded-for"] !== undefined || req.headers["x-forwarded-host"] !== undefined
    || req.headers["x-real-ip"] !== undefined) return false;

  // A direct CLI uses the server IP as Host. Refuse a DNS name even when it resolves to the LAN address.
  const match = /^(?:\[([0-9a-f:.]+)\]|([0-9.]+))(?::\d+)?$/i.exec(req.headers.host || "");
  const host = match?.[1] || match?.[2];
  if (!isIP(host) || !isIP(localAddress)) return false;
  const address = new BlockList();
  address.addAddress(localAddress, addressType(localAddress));
  return address.check(host, addressType(host));
}

function validateQuery(params, allowed) {
  for (const name of params.keys()) {
    if (!allowed.includes(name) || params.getAll(name).length !== 1) throw new StorageError(400, "Invalid query parameters.");
  }
}

function readId(params, name, pattern = UUID) {
  const value = params.get(name);
  if (value !== null && !pattern.test(value)) throw new StorageError(400, `Invalid ${name}.`);
  return value;
}

function integerParam(params, name, fallback, min, max) {
  const input = params.get(name);
  if (input === null) return fallback;
  const value = Number(input);
  if (!/^\d+$/.test(input) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new StorageError(400, `Invalid ${name}.`);
  }
  return value;
}

function matchesId(left, right) { return typeof left === "string" && left.toLowerCase() === right.toLowerCase(); }

function projectEvent(line) {
  // The browser log accepts 16 KiB of JSON; leave room for its server timestamp and trace fields.
  if (line[24] !== " " || line.length > 17 * 1024) return null;
  const timestamp = line.slice(0, 24);
  const time = Date.parse(timestamp);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== timestamp) return null;
  let event;
  try { event = JSON.parse(line.slice(25)); } catch { return null; }
  if (typeof event?.source !== "string") return null;
  if (!Object.hasOwn(EVENTS, event.source) || !EVENTS[event.source].includes(event.event)) return undefined;

  // Browser and upstream diagnostic messages can contain arbitrary text. Only structured, bounded fields cross the API.
  const result = { timestamp, source: event.source, event: event.event };
  for (const name of ["requestId", "threadId", "jobId"]) {
    if (typeof event[name] === "string" && UUID.test(event[name])) result[name] = event[name];
  }
  for (const name of NUMBER_FIELDS) {
    if (Number.isFinite(event[name]) && event[name] >= 0) result[name] = event[name];
  }
  if (JOB_STATES.includes(event.status)) result.status = event.status;
  if (STAGES.includes(event.stage)) result.stage = event.stage;
  if (OUTCOMES.includes(event.outcome)) result.outcome = event.outcome;
  const failure = event.reason || event.error;
  if (FAILURES.includes(failure)) result.reason = failure;
  if (typeof event.textTruncated === "boolean") result.textTruncated = event.textTruncated;
  if (event.source === "upstream_attempt" && typeof event.attemptId === "string" && UUID.test(event.attemptId)) {
    result.attemptId = event.attemptId;
    if (typeof event.conversationId === "string" && CONVERSATION_ID.test(event.conversationId)) result.conversationId = event.conversationId;
    if (Number.isSafeInteger(event.savedRevision) && event.savedRevision > 0) result.savedRevision = event.savedRevision;
    if (event.kind === "job" || event.kind === "direct") result.kind = event.kind;
    if (Number.isSafeInteger(event.startedAt) && event.startedAt >= 0 && event.startedAt <= time) result.startedAt = event.startedAt;
  }
  return { time, ...result };
}

async function openCanonicalFile(filename, flags, mode) {
  // Accept a canonical path and refuse aliases introduced by rotation or local replacement before accessing bytes.
  const parent = path.dirname(filename);
  if (path.relative(parent, await fs.realpath(parent))) throw new Error("Diagnostic directory changed.");
  try {
    const existing = await fs.lstat(filename, { bigint: true });
    if (!existing.isFile() || existing.nlink !== 1n) throw new Error("Diagnostic file is an alias or is not regular.");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const file = await fs.open(filename, flags | O_NONBLOCK | O_NOFOLLOW, mode);
  try {
    const [opened, current, resolved] = await Promise.all([
      file.stat({ bigint: true }), fs.lstat(filename, { bigint: true }), fs.realpath(filename),
    ]);
    // Compare the opened file with the current name before reading or writing, including on Windows.
    if (!opened.isFile() || !current.isFile() || opened.nlink !== 1n || current.nlink !== 1n
      || opened.dev !== current.dev || opened.ino !== current.ino || path.relative(filename, resolved)) {
      throw new Error("Diagnostic file changed or is an alias.");
    }
    return file;
  } catch (error) { await file.close(); throw error; }
}

async function readRecentEvents(logFile, window, filters) {
  let file;
  // A rotated or misconfigured path may be a special file rather than a log. Avoid hanging on open.
  try { file = await openCanonicalFile(logFile, O_RDONLY); }
  catch (error) {
    if (error.code === "ENOENT") return { events: [], logAvailable: false, scanLimited: false };
    throw error;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("Diagnostic log is not a regular file.");
    const { size } = stat;
    const start = Math.max(0, size - MAX_LOG_BYTES);
    const buffer = Buffer.alloc(size - start);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, start + offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const lines = buffer.subarray(0, offset).toString("utf8").split("\n");
    // A snapshot may begin or end halfway through a record while the log is growing.
    if (start) lines.shift();
    const partialTail = Boolean(lines.pop());
    const events = [];
    let malformedRecords = 0;
    for (const line of lines) {
      const record = projectEvent(line);
      if (record === null) malformedRecords++;
      if (!record || record.time < window.since || record.time > window.until
        || (filters.requestId && !matchesId(record.requestId, filters.requestId))
        || (filters.threadId && !matchesId(record.threadId, filters.threadId))) continue;
      events.push(record);
    }
    events.sort((left, right) => left.time - right.time);
    return { events, logAvailable: true, scanLimited: start > 0 || offset < buffer.length, malformedRecords, partialTail };
  } finally { await file.close(); }
}

function jobStatus(job, now) {
  return {
    jobId: job.id, requestId: job.requestId, threadId: job.threadId, conversationId: job.savedChat?.id,
    backend: job.inference?.backend, status: job.status, phase: job.phase,
    startedAt: new Date(job.startedAt).toISOString(),
    lastOutputAt: job.lastOutputAt ? new Date(job.lastOutputAt).toISOString() : null,
    idleMs: job.status === "running" ? Math.max(0, now - (job.lastOutputAt ?? job.startedAt)) : null,
    reason: job.errorDetails, upstreamStatus: job.upstreamStatus,
    ...(isValidDocumentAnalysisProgress(job.documentProgress) && { documentProgress: job.documentProgress }),
  };
}

function jobPreview(job, now) {
  let content = "";
  let thinking = "";
  let truncated = false;
  const lines = job.data.split("\n");
  if (job.status === "running") lines.pop();
  for (const line of lines) {
    if (!line) continue;
    let chunk;
    try { chunk = JSON.parse(line); } catch { continue; }
    const answer = chunk?.message?.content;
    const reasoning = chunk?.message?.thinking;
    if (typeof answer === "string") {
      truncated ||= content.length + answer.length > MAX_PREVIEW_CHARS;
      content += answer.slice(0, MAX_PREVIEW_CHARS - content.length);
    }
    if (typeof reasoning === "string") {
      truncated ||= thinking.length + reasoning.length > MAX_PREVIEW_CHARS;
      thinking += reasoning.slice(0, MAX_PREVIEW_CHARS - thinking.length);
    }
    if (content.length === MAX_PREVIEW_CHARS && thinking.length === MAX_PREVIEW_CHARS) {
      truncated = true;
      break;
    }
  }
  return { ...jobStatus(job, now), content, thinking, truncated };
}

function summarizeAttempts(events) {
  const attempts = new Map();
  for (const event of events) {
    if (event.source !== "upstream_attempt" || !event.attemptId || !event.requestId || !event.kind) continue;
    const attempt = attempts.get(event.attemptId) ?? {
      attemptId: event.attemptId, requestId: event.requestId, jobId: event.jobId,
      threadId: event.threadId, conversationId: event.conversationId, savedRevision: event.savedRevision, kind: event.kind, stage: event.stage,
      startedAt: new Date(event.startedAt ?? event.time).toISOString(), upstreamContact: "unconfirmed",
    };
    if (event.upstreamStatus !== undefined) {
      attempt.upstreamContact = "responded";
      attempt.upstreamStatus = event.upstreamStatus;
    }
    if (event.event === "finished") {
      attempt.finishedAt = event.timestamp;
      attempt.status = event.status;
      attempt.reason = event.reason;
    }
    attempts.set(event.attemptId, attempt);
  }
  return attempts;
}

function includeLiveAttempts(attempts, jobs, window, filters) {
  // A write failure or log rotation must not hide the UUID while its job remains recoverable in memory.
  for (const job of jobs) {
    const attempt = job.diagnosticAttempt;
    if (!attempt?.attemptId || attempt.startedAt < window.since || attempt.startedAt > window.until
      || (filters.requestId && !matchesId(attempt.requestId, filters.requestId))
      || (filters.threadId && !matchesId(attempt.threadId, filters.threadId))) continue;
    // An extraction pass can finish while its parent PDF job is still running.
    // Preserve the pass's actual terminal result and validation failure reason.
    if (attempt.stage && attempts.get(attempt.attemptId)?.finishedAt) continue;
    attempts.set(attempt.attemptId, { attemptId: attempt.attemptId, requestId: attempt.requestId, threadId: attempt.threadId,
      jobId: attempt.jobId, conversationId: attempt.conversationId, savedRevision: attempt.savedRevision,
      kind: attempt.kind, stage: STAGES.includes(attempt.stage) ? attempt.stage : undefined,
      upstreamStatus: attempt.upstreamStatus, startedAt: new Date(attempt.startedAt).toISOString(),
      upstreamContact: attempt.upstreamStatus === undefined ? "unconfirmed" : "responded",
      status: job.status, reason: job.errorDetails,
      finishedAt: job.status === "running" ? undefined : new Date(job.updatedAt).toISOString(),
    });
  }
  return [...attempts.values()].sort((left, right) => right.startedAt.localeCompare(left.startedAt)
    || right.attemptId.localeCompare(left.attemptId));
}

function createDiagnostics({ cidr, logFile, attemptLogFile, getAttemptWriteFailures, getJobs, storage }) {
  const subnet = configureSubnet(cidr);
  let logRequestActive = false;

  async function handle(req, res, route) {
    const reply = (status, payload) => {
      if (res.destroyed || res.writableEnded) return;
      // Serialize first so a failed response cannot leave headers committed and trigger a second write.
      const body = JSON.stringify(payload);
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff", ...(status === 405 ? { Allow: "GET" } : {}) });
      res.end(body);
    };
    try {
      if (!subnet || !ROUTES.includes(route)) return reply(404, { error: "Route not found." });
      if (!isDirectCaller(req, subnet)) return reply(403, { error: "Diagnostics require a direct LAN request." });
      if (req.method !== "GET") return reply(405, { error: "Method not allowed." });
      const params = new URL(req.url, "http://diagnostics.local").searchParams;
      const now = Date.now();
      if (route === "/api/chat/logs") {
        validateQuery(params, ["conversationId", "threadId", "requestId", "limit", "before"]);
        const conversationId = readId(params, "conversationId", CONVERSATION_ID);
        const threadId = readId(params, "threadId");
        const requestId = readId(params, "requestId");
        const limit = integerParam(params, "limit", 25, 1, 50);
        if (Boolean(conversationId) === Boolean(threadId)) throw new StorageError(400, "Provide one conversationId or threadId.");
        const { summary, history } = storage.diagnosticConversation({ conversationId, threadId });
        const end = integerParam(params, "before", history.length, 0, history.length);
        const start = Math.max(0, end - limit);
        const retainedJobs = getJobs(now).filter((job) => job.savedChat?.id === summary.id
          && job.savedChat.revision === summary.revision && (!requestId || matchesId(job.requestId, requestId)));
        // A saved answer advances the revision, so previews only attach to the still-pending saved prompt.
        const retainedOutputs = history.at(-1)?.role === "user"
          ? retainedJobs.slice(-5).map((job) => jobPreview(job, now)) : [];
        return reply(200, { summary, messages: history.slice(start, end).map(({ role, content, thinking, model, backend, images, documentIds, documentAnalysis }) => ({
          role, content, thinking, model, backend, imageCount: images?.length || 0, documentCount: documentIds?.length || 0,
          ...(isValidDocumentAnalysisProgress(documentAnalysis) && { documentAnalysis }),
        })), nextBefore: start || null, retainedOutputs, retainedOutputsLimited: retainedOutputs.length > 0 && retainedJobs.length > 5 });
      }

      const attemptsRoute = route === "/api/chat/attempts";
      validateQuery(params, ["hours", "requestId", "threadId", ...(attemptsRoute ? ["includeCommitted", "before"] : [])]);
      const hours = integerParam(params, "hours", 24, 1, 168);
      const includeCommitted = integerParam(params, "includeCommitted", 0, 0, 1);
      const filters = { requestId: readId(params, "requestId"), threadId: readId(params, "threadId") };
      const before = params.get("before");
      const cursor = before?.split(":");
      if (before !== null && (cursor.length !== 2 || !/^\d{13}$/.test(cursor[0]) || !UUID.test(cursor[1]))) {
        throw new StorageError(400, "Invalid attempt cursor.");
      }
      const window = { since: now - hours * HOUR, until: now };
      // Protect the app from concurrent full-tail reads, even on a busy trusted LAN.
      if (logRequestActive) return reply(429, { error: "Another diagnostic log read is in progress. Retry shortly." });
      logRequestActive = true;
      let data;
      let attemptData;
      try {
        try { attemptData = await readRecentEvents(attemptLogFile, window, filters); }
        catch { attemptData = { events: [], logAvailable: false, scanLimited: false, readFailed: true }; }
        if (!attemptsRoute) {
          try { data = await readRecentEvents(logFile, window, filters); }
          catch { data = { events: [], logAvailable: false, scanLimited: false, readFailed: true }; }
        }
      }
      finally { logRequestActive = false; }
      const coverage = { since: new Date(window.since).toISOString(), until: new Date(now).toISOString(),
        logAvailable: (attemptsRoute ? attemptData : data).logAvailable, scanLimited: (attemptsRoute ? attemptData : data).scanLimited,
        logReadFailed: Boolean((attemptsRoute ? attemptData : data).readFailed),
        malformedRecords: (attemptsRoute ? attemptData : data).malformedRecords ?? 0,
        partialTail: Boolean((attemptsRoute ? attemptData : data).partialTail),
        attemptLogAvailable: attemptData.logAvailable, attemptScanLimited: attemptData.scanLimited,
        attemptLogReadFailed: Boolean(attemptData.readFailed),
        attemptMalformedRecords: attemptData.malformedRecords ?? 0, attemptPartialTail: Boolean(attemptData.partialTail),
        attemptWriteFailures: getAttemptWriteFailures() };
      if (attemptsRoute) {
        const attempts = includeLiveAttempts(summarizeAttempts(attemptData.events), getJobs(now), window, filters).filter((attempt) => {
          const time = Date.parse(attempt.startedAt);
          return time >= window.since && (!cursor || time < Number(cursor[0])
            || (time === Number(cursor[0]) && attempt.attemptId.localeCompare(cursor[1]) < 0));
        });
        let receipts;
        try { receipts = storage.answerReceipts(attempts); } catch { /* Attempts remain discoverable when SQLite is unavailable. */ }
        const matches = attempts.map((attempt, index) => ({
          ...attempt, committedRevision: receipts?.[index] ?? null,
          turnSaveStatus: attempt.kind === "direct" ? "not_applicable" : !receipts || !attempt.conversationId || !attempt.savedRevision ? "unknown"
            : receipts[index] === null ? "no_commit_recorded" : "committed",
        })).filter((attempt) => includeCommitted || attempt.turnSaveStatus !== "committed");
        const page = matches.slice(0, MAX_RESULTS);
        const last = page.at(-1);
        return reply(200, { attempts: page, nextBefore: matches.length > MAX_RESULTS ? `${Date.parse(last.startedAt)}:${last.attemptId}` : null,
          coverage: { ...coverage, resultLimited: matches.length > MAX_RESULTS } });
      }
      const jobs = getJobs(now).filter((job) => (job.status === "running" || job.updatedAt >= window.since)
        && (!filters.requestId || matchesId(job.requestId, filters.requestId))
        && (!filters.threadId || matchesId(job.threadId, filters.threadId)));
      const events = [...data.events, ...attemptData.events].sort((left, right) => left.time - right.time);
      return reply(200, { events: events.slice(-MAX_RESULTS).map(({ time, ...event }) => event),
        jobs: jobs.map((job) => jobStatus(job, now)), coverage: { ...coverage, resultLimited: events.length > MAX_RESULTS } });
    } catch (error) {
      if (res.headersSent) { if (!res.writableEnded) res.destroy(); return; }
      const status = error instanceof StorageError ? error.status : 503;
      return reply(status, { error: status === 503 ? "Diagnostics data is unavailable." : error.message });
    }
  }

  return { enabled: Boolean(subnet), handle,
    matches: (route) => {
      let normalized = route;
      try { normalized = decodeURIComponent(route); } catch { /* A malformed encoding remains an invalid route. */ }
      normalized = normalized.replace(/\\/g, "/").toLowerCase();
      return ROUTES.some((path) => normalized === path || normalized.startsWith(`${path}/`) || normalized.startsWith(`${path}%`));
    } };
}

module.exports = { createDiagnostics, openCanonicalFile };
