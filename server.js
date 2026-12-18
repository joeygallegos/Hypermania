require("./scripts/check-node.cjs")();

const http = require("http");
const https = require("https");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { randomUUID, createHash } = require("crypto");
const { execFile } = require("child_process");
const { promisify } = require("util");
const { Readable } = require("stream");
const { readOllamaError } = require("./ollama-error-response");
const { normalizeOllamaError } = require("./public/ollama-errors");
const inferenceBackend = require("./inference-backend");
const { analyzeDocuments, acquireDocumentSlot } = require("./document-analysis");
const { calculateDocumentEvidence, renderCalculationReport } = require("./document-calculations");
const { createDiagnostics, openCanonicalFile } = require("./diagnostics");

const PORT = Number(process.env.PORT || 3111);
const PUBLIC_DIR = path.join(__dirname, "public");
const KATEX_DIST_DIR = path.join(__dirname, "node_modules", "katex", "dist");
const DEFAULT_LOG_FILE = path.join(__dirname, "hypermania.log");

function configuredLogFile(value)
{
  if (value === undefined) return DEFAULT_LOG_FILE;

  // Requiring an absolute path keeps service and test logs independent of the
  // process working directory, which can vary across launchers and test runs.
  if (!value || !path.isAbsolute(value) || value.includes("\0"))
  {
    throw new Error("HYPERMANIA_LOG_FILE must be an absolute file path.");
  }
  return path.normalize(value);
}

let LOG_FILE = configuredLogFile(process.env.HYPERMANIA_LOG_FILE);
const execFileAsync = promisify(execFile);
const MAX_PDF_BYTES = 25 * 1024 * 1024;
const MAX_PDF_PAGES = 32;
const MAX_RENDERED_PDF_BYTES = 40 * 1024 * 1024;
const MAX_PDF_TEXT_CHARS = 512 * 1024;
const MAX_PDF_TEXT_PER_PAGE_CHARS = 64 * 1024;
const MAX_PDF_TEXT_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_CHAT_JOBS = 50;
const MAX_CHAT_JOB_CHARS = 8 * 1024 * 1024;
const MAX_CHAT_JOB_RUNTIME_MS = 30 * 60 * 1000;
const CHAT_JOB_RETENTION_MS = 6 * 60 * 60 * 1000;
const TRACE_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
// The JSON request contains base64, which expands the allowed PDF before validation.
const MAX_PDF_REQUEST_BYTES = Math.ceil((MAX_PDF_BYTES * 4) / 3) + 1024 * 1024;
const chatJobs = new Map();

const OLLAMA_TELEMETRY_FIELDS = {
  total_duration: "totalDurationNs",
  load_duration: "loadDurationNs",
  prompt_eval_count: "promptEvalCount",
  prompt_eval_cached_count: "promptEvalCachedCount",
  prompt_eval_duration: "promptEvalDurationNs",
  eval_count: "evalCount",
  eval_duration: "evalDurationNs",
};

class PdfInputError extends Error { }

function configuredPdfToolRunner(value)
{
  if (value === undefined) return undefined;
  if (!value || !path.isAbsolute(value) || value.includes("\0"))
  {
    throw new Error("HYPERMANIA_PDF_TOOL_RUNNER must be an absolute file path.");
  }
  return path.normalize(value);
}

const PDF_TOOL_RUNNER = configuredPdfToolRunner(process.env.HYPERMANIA_PDF_TOOL_RUNNER);

function runPdfTool(tool, args, options)
{
  if (!PDF_TOOL_RUNNER) return execFileAsync(tool, args, options);
  return execFileAsync(process.execPath, [PDF_TOOL_RUNNER, tool, ...args], options);
}

function getOllamaBase()
{
  return getInferenceConfiguration().value.ollamaBase;
}

function getInferenceConfiguration()
{
  try { return handleStorage.inferenceConfig(); }
  catch
  {
    // An unreadable store may contain a saved endpoint. Falling back to the
    // environment could send private prompts to a different inference service.
    throw Object.assign(new Error("Inference configuration is unavailable. Check server storage and endpoint environment defaults, then restart Hypermania."),
      { code: "INFERENCE_CONFIG_UNAVAILABLE" });
  }
}

function stamp()
{
  return new Date().toISOString();
}

function safeStringify(payload)
{
  try
  {
    return JSON.stringify(payload);
  } catch
  {
    return JSON.stringify({ error: "Unserializable payload" });
  }
}

async function appendLog(entry, flush, filename = LOG_FILE)
{
  const line = `${stamp()} ${safeStringify(entry)}\n`;
  // A replaced log must never hold an inference dispatch waiting for a FIFO reader.
  // Open without blocking where supported and verify the opened handle, including after log rotation.
  const { O_WRONLY, O_APPEND, O_CREAT } = fs.constants;
  const file = await openCanonicalFile(filename, O_WRONLY | O_APPEND | O_CREAT, 0o600);
  try {
    if (!(await file.stat()).isFile()) throw new Error("Diagnostic log is not a regular file.");
    await file.appendFile(line, "utf8");
    if (flush) await file.sync();
  } finally { await file.close(); }
}

async function appendLogSafely(entry, flush = false, filename = LOG_FILE)
{
  try
  {
    await appendLog(entry, flush, filename);
    return true;
  } catch (error)
  {
    // Logging is best-effort so an unavailable log file cannot replace the
    // response for the failure that operators actually need to diagnose.
    console.error(safeStringify({
      source: "logging",
      event: "write_failed",
      message: error.message || "Could not write the Hypermania log.",
      originalEntry: entry,
    }));
    return false;
  }
}

function getTraceContext(req)
{
  if (req.traceContext) return req.traceContext;
  const threadHeader = String(req.headers["x-hypermania-thread-id"] || "");
  const requestHeader = String(req.headers["x-hypermania-request-id"] || "");
  // IDs are untrusted input used in logs, so accept only canonical UUIDs and
  // create a safe request reference when a caller omits or spoofs one.
  req.traceContext = {
    threadId: TRACE_ID_PATTERN.test(threadHeader) ? threadHeader : undefined,
    requestId: TRACE_ID_PATTERN.test(requestHeader) ? requestHeader : randomUUID(),
  };
  return req.traceContext;
}

function boundedDiagnostic(value)
{
  // Bound upstream diagnostics and remove control characters to keep every
  // structured log event single-line and resistant to log injection.
  return String(value || "Unknown failure").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 2000);
}

function errorDiagnostic(error)
{
  const cause = error?.cause;
  const errorFields = error && typeof error === "object"
    ? [error.name, error.code, error.errno, error.syscall, error.address, error.port, error.message]
    : [];
  const causeFields = cause && typeof cause === "object"
    ? [cause.name, cause.code, cause.errno, cause.syscall, cause.address, cause.port, cause.message]
    : [];
  // Node's fetch errors often expose only "fetch failed" at the top level;
  // the nested cause contains the actionable timeout, socket, or address data.
  return boundedDiagnostic([
    ...errorFields,
    ...causeFields,
  ].filter((value, index, values) => value !== undefined && value !== "" && values.indexOf(value) === index).join(" | "));
}

function ollamaResponse(response)
{
  return {
    ok: response.statusCode >= 200 && response.statusCode < 300,
    status: response.statusCode,
    headers: {
      get(name)
      {
        const value = response.headers[String(name).toLowerCase()];
        return Array.isArray(value) ? value.join(", ") : value || null;
      },
    },
    body: Readable.toWeb(response),
    async text()
    {
      const chunks = [];
      let retainedBytes = 0;
      for await (const chunk of response)
      {
        if (retainedBytes >= 64 * 1024) continue;
        const remaining = 64 * 1024 - retainedBytes;
        const retained = Buffer.from(chunk).subarray(0, remaining);
        chunks.push(retained);
        retainedBytes += retained.length;
      }
      return Buffer.concat(chunks).toString("utf8");
    },
  };
}

function requestOllama(targetPath, body, signal, base = getOllamaBase())
{
  const target = new URL(targetPath, base);
  const transport = target.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) =>
  {
    let activeResponse;
    const request = transport.request(target, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": body.length,
      },
    });
    const abort = () =>
    {
      const error = new Error("The model request was aborted.");
      error.name = "AbortError";
      if (activeResponse) activeResponse.destroy(error);
      else request.destroy(error);
    };

    request.once("response", (response) =>
    {
      activeResponse = response;
      response.once("close", () => signal?.removeEventListener("abort", abort));
      resolve(ollamaResponse(response));
    });
    request.once("error", (error) =>
    {
      signal?.removeEventListener("abort", abort);
      reject(error);
    });
    if (signal)
    {
      if (signal.aborted)
      {
        abort();
        return;
      }
      signal.addEventListener("abort", abort, { once: true });
    }
    request.end(body);
  });
}

async function requestTrackedOllama(targetPath, body, signal, base, attempt)
{
  if (!attempt) return requestOllama(targetPath, body, signal, base);
  signal?.throwIfAborted();
  attempt.attemptId = randomUUID();
  attempt.startedAt = Date.now();
  // Sync this record independently of SQLite before sending. Only a response proves contact.
  await recordOllamaAttempt(attempt, "dispatch");
  try
  {
    signal?.throwIfAborted();
    const response = await requestOllama(targetPath, body, signal, base);
    attempt.upstreamStatus = response.status;
    await recordOllamaAttempt(attempt, "response");
    return response;
  } catch (error)
  {
    if (attempt.kind === "direct") await finishOllamaAttempt(attempt, signal?.aborted ? "canceled" : "failed",
      signal?.aborted ? undefined : "transport_error");
    throw error;
  }
}

async function finishOllamaAttempt(attempt, status, reason)
{
  if (attempt?.attemptId) await recordOllamaAttempt(attempt, "finished", { status, reason });
}

async function recordOllamaAttempt(attempt, event, detail = {})
{
  // Browser telemetry has its own log, so even a flood of that data cannot bury dispatch UUIDs.
  if (!await appendLogSafely({ ...attempt, source: "upstream_attempt", event, ...detail }, true, ATTEMPT_LOG_FILE)) {
    attemptLogWriteFailures++;
  }
}

function sendJson(res, status, payload)
{
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Access-Control-Allow-Origin": "*",
  });
  res.end(body);
}

function sendError(res, status, error, requestId)
{
  sendJson(res, status, { error, requestId });
}

function sendText(res, status, body, contentType = "text/plain; charset=utf-8")
{
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function serveStatic(req, res)
{
  const urlPath = req.url === "/" ? "/index.html" : req.url.split("?")[0];
  const katexPrefix = "/vendor/katex/";
  const root = urlPath.startsWith(katexPrefix) ? KATEX_DIST_DIR : PUBLIC_DIR;
  const relativePath = urlPath.startsWith(katexPrefix) ? urlPath.slice(katexPrefix.length) : urlPath;
  // Asset URLs use forward slashes and cannot select Windows drive paths or alternate data streams.
  if (relativePath.includes(":") || relativePath.includes("\\") || relativePath.includes("\0")) {
    sendText(res, 403, "Forbidden");
    return;
  }
  const filePath = path.resolve(root, relativePath.replace(/^[/\\]+/, ""));
  if (filePath !== root && !filePath.startsWith(`${root}${path.sep}`))
  {
    sendText(res, 403, "Forbidden");
    return;
  }

  let data;
  try {
    const [actualRoot, actualFile] = await Promise.all([fs.promises.realpath(root), fs.promises.realpath(filePath)]);
    const relative = path.relative(actualRoot, actualFile);
    // Lexical traversal protection is insufficient if a static directory contains a symbolic link or junction.
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      sendText(res, 403, "Forbidden");
      return;
    }
    // Reject hard-link aliases as well as symbolic links escaping the asset root.
    const file = await openCanonicalFile(actualFile, fs.constants.O_RDONLY);
    try { data = await file.readFile(); }
    finally { await file.close(); }
  } catch {
    sendText(res, 404, "Not found");
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const types = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".svg": "image/svg+xml",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
  };

  res.writeHead(200, {
    "Content-Type": types[ext] || "application/octet-stream",
    "Content-Length": data.length,
    // Revalidate deployed assets so an ordinary reload cannot keep an old
    // client error contract while the server is already running new code.
    "Cache-Control": "no-cache",
  });
  res.end(data);
}

async function readBody(req, maxBytes = Infinity)
{
  return new Promise((resolve, reject) =>
  {
    const chunks = [];
    let totalBytes = 0;
    const contentLength = Number(req.headers["content-length"]);
    req.on("error", reject);

    if (Number.isFinite(contentLength) && contentLength > maxBytes)
    {
      const error = new Error("Request body is too large.");
      error.statusCode = 413;
      reject(error);
      req.resume();
      return;
    }

    req.on("data", (chunk) =>
    {
      totalBytes += chunk.length;
      if (totalBytes <= maxBytes) chunks.push(chunk);
    });
    req.on("end", () =>
    {
      if (totalBytes > maxBytes)
      {
        const error = new Error("Request body is too large.");
        error.statusCode = 413;
        reject(error);
        return;
      }
      resolve(Buffer.concat(chunks));
    });
  });
}

async function handleLog(req, res)
{
  const trace = getTraceContext(req);
  let body;
  try { body = await readBody(req, 16 * 1024); }
  catch (error) {
    if (error.statusCode === 413) { sendError(res, 413, "Client log entry is too large.", trace.requestId); return; }
    throw error;
  }
  let payload = {};
  try
  {
    payload = JSON.parse(body.toString("utf8") || "{}");
  } catch (error)
  {
    payload = {
      level: "error",
      event: "client_log_parse_error",
      message: error.message,
      rawLength: body.length,
    };
  }

  // Apply trusted fields last so client JSON cannot spoof another request or
  // impersonate a server-side log source.
  await appendLogSafely({ ...payload, source: "client", ...trace });

  res.writeHead(204, {
    "Access-Control-Allow-Origin": "*",
  });
  res.end();
}

function getPdfPayload(payload)
{
  if (typeof payload?.data !== "string")
  {
    throw new PdfInputError("PDF data is required.");
  }

  const base64 = payload.data.replace(/^data:application\/pdf;base64,/i, "").replace(/\s/g, "");
  if (!base64 || !/^[a-z0-9+/]*={0,2}$/i.test(base64))
  {
    throw new PdfInputError("The uploaded file is not valid base64 PDF data.");
  }

  const pdf = Buffer.from(base64, "base64");
  if (!pdf.length || pdf.length > MAX_PDF_BYTES)
  {
    throw new PdfInputError(`PDFs must be no larger than ${MAX_PDF_BYTES / 1024 / 1024} MB.`);
  }
  if (pdf.subarray(0, 1024).indexOf(Buffer.from("%PDF-")) === -1)
  {
    throw new PdfInputError("The uploaded file is not a PDF.");
  }
  return pdf;
}

async function getPdfPageCount(pdfPath)
{
  try
  {
    const { stdout } = await runPdfTool("pdfinfo", [pdfPath], {
      timeout: 15000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    const match = stdout.match(/^Pages:\s+(\d+)\s*$/m);
    return match ? Number.parseInt(match[1], 10) : null;
  } catch (error)
  {
    if (error.code === "ENOENT")
    {
      throw new PdfInputError("PDF support requires Poppler. Install Poppler so pdfinfo, pdftotext, and pdftoppm are available on the server.");
    }
    throw new PdfInputError("Could not inspect this PDF. It may be corrupted or password-protected.");
  }
}

function pageAlignedPdfText(stdout, pageCount)
{
  const extracted = String(stdout || "").replace(/\r\n?/g, "\n").split("\f");
  let remainingChars = MAX_PDF_TEXT_CHARS;

  return Array.from({ length: pageCount }, (_, index) =>
  {
    const text = (extracted[index] || "").trim();
    const retainedChars = Math.min(text.length, MAX_PDF_TEXT_PER_PAGE_CHARS, remainingChars);
    const retainedText = text.slice(0, retainedChars);
    remainingChars -= retainedText.length;
    return {
      pageNumber: index + 1,
      imageIndex: index,
      text: retainedText,
      textTruncated: retainedText.length < text.length,
    };
  });
}

async function extractPdfText(pdfPath, pageCount)
{
  try
  {
    const { stdout } = await runPdfTool(
      "pdftotext",
      ["-layout", "-enc", "UTF-8", pdfPath, "-"],
      {
        timeout: 30000,
        maxBuffer: MAX_PDF_TEXT_BUFFER_BYTES,
        windowsHide: true,
      }
    );
    return pageAlignedPdfText(stdout, pageCount);
  } catch (error)
  {
    if (error.code === "ENOENT")
    {
      throw new PdfInputError("PDF support requires Poppler. Install Poppler so pdfinfo, pdftotext, and pdftoppm are available on the server.");
    }

    // Text is an optimization rather than a rendering prerequisite. Scans and
    // PDFs with unusual encodings still remain usable through their page images.
    return pageAlignedPdfText("", pageCount);
  }
}

async function handlePdfRender(req, res)
{
  const trace = getTraceContext(req);
  if (req.method !== "POST")
  {
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }

  let tempDir;
  let attachmentIndex;
  let attachmentCount;
  try
  {
    const body = await readBody(req, MAX_PDF_REQUEST_BYTES);
    let payload;
    try
    {
      payload = JSON.parse(body.toString("utf8"));
    } catch
    {
      throw new PdfInputError("Invalid PDF upload request.");
    }
    attachmentIndex = Number.isInteger(payload.attachmentIndex) && payload.attachmentIndex > 0
      ? payload.attachmentIndex
      : undefined;
    attachmentCount = Number.isInteger(payload.attachmentCount) && payload.attachmentCount > 0
      ? payload.attachmentCount
      : undefined;
    const pdf = getPdfPayload(payload);
    await appendLogSafely({ source: "pdf", event: "render_started", ...trace, attachmentIndex, attachmentCount });
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "hypermania-pdf-"));
    const inputPath = path.join(tempDir, "source.pdf");
    const outputPrefix = path.join(tempDir, "page");
    await fs.promises.writeFile(inputPath, pdf);

    const pageCount = await getPdfPageCount(inputPath);
    if (!pageCount) throw new PdfInputError("Could not determine the number of pages in this PDF.");
    if (pageCount > MAX_PDF_PAGES)
    {
      throw new PdfInputError(`PDFs are limited to ${MAX_PDF_PAGES} pages. Split this document into smaller files and try again.`);
    }

    const pages = await extractPdfText(inputPath, pageCount);

    try
    {
      await runPdfTool("pdftoppm", ["-png", "-r", "150", inputPath, outputPrefix], {
        timeout: 120000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      });
    } catch (error)
    {
      if (error.code === "ENOENT")
      {
        throw new PdfInputError("PDF support requires Poppler. Install Poppler so pdfinfo, pdftotext, and pdftoppm are available on the server.");
      }
      throw new PdfInputError("Could not render this PDF. It may be corrupted or password-protected.");
    }

    const pagePaths = (await fs.promises.readdir(tempDir))
      .filter((name) => /^page-\d+\.png$/.test(name))
      .sort((left, right) => Number(left.match(/\d+/)[0]) - Number(right.match(/\d+/)[0]));
    if (pagePaths.length !== pageCount) throw new PdfInputError("PDF rendering did not produce every page.");

    const images = [];
    let totalBytes = 0;
    for (const pageName of pagePaths)
    {
      const image = await fs.promises.readFile(path.join(tempDir, pageName));
      totalBytes += image.length;
      if (totalBytes > MAX_RENDERED_PDF_BYTES)
      {
        throw new PdfInputError("The rendered PDF is too large to send to the model. Try a shorter or lower-detail document.");
      }
      images.push(image.toString("base64"));
    }

    await appendLogSafely({
      source: "pdf",
      event: "rendered",
      ...trace,
      attachmentIndex,
      attachmentCount,
      pages: pageCount,
      inputBytes: pdf.length,
      outputBytes: totalBytes,
      textPages: pages.filter((page) => page.text).length,
      textChars: pages.reduce((total, page) => total + page.text.length, 0),
      textTruncated: pages.some((page) => page.textTruncated),
    });
    sendJson(res, 200, { images, pageCount, pages });
  } catch (error)
  {
    const expected = error instanceof PdfInputError || error.statusCode === 413;
    await appendLogSafely({
      source: "pdf",
      event: "render_failed",
      ...trace,
      attachmentIndex,
      attachmentCount,
      status: expected ? error.statusCode || 400 : 500,
      message: boundedDiagnostic(error.message),
    });
    sendError(
      res,
      expected ? error.statusCode || 400 : 500,
      expected ? error.message : "PDF rendering failed. Check the server log and try again.",
      trace.requestId
    );
  } finally
  {
    if (tempDir)
    {
      await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => { });
    }
  }
}

async function proxy(req, res, targetPath)
{
  // Unlike retained jobs, a direct proxy has no recovery owner after its HTTP client disconnects.
  const controller = targetPath === "/api/chat" ? new AbortController() : undefined;
  if (controller) {
    res.once("close", () => { if (!res.writableEnded) controller.abort(); });
    if (res.destroyed) controller.abort();
  }
  const trace = getTraceContext(req);
  const body = await readBody(req);
  await appendLogSafely({
    source: "proxy",
    event: "request_start",
    ...trace,
    targetPath,
    method: req.method,
    bytes: body.length,
  });

  const attempt = diagnostics.enabled && targetPath === "/api/chat" ? { ...trace, kind: "direct" } : undefined;
  const response = await requestTrackedOllama(targetPath, body, controller?.signal, getOllamaBase(), attempt);

  if (!response.ok)
  {
    await finishOllamaAttempt(attempt, "failed", "upstream_http_error");
    const details = await response.text();
    await appendLogSafely({
      source: "proxy",
      event: "request_failed",
      ...trace,
      targetPath,
      status: response.status,
      message: boundedDiagnostic(details || `Ollama returned HTTP ${response.status}.`),
    });
    sendError(
      res,
      response.status,
      targetPath === "/api/chat" ? "The model request failed." : "The Ollama request failed.",
      trace.requestId
    );
    return;
  }

  res.writeHead(response.status, {
    "Content-Type": response.headers.get("content-type") || "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
  });

  if (!response.body)
  {
    await finishOllamaAttempt(attempt, "failed", "upstream_empty_response");
    await appendLogSafely({
      source: "proxy",
      event: "response_empty_body",
      ...trace,
      targetPath,
      status: response.status,
    });
    res.end();
    return;
  }

  const reader = response.body.getReader();
  let total = 0;
  let receivedAll = false;
  try
  {
    while (true)
    {
      const { done, value } = await reader.read();
      controller?.signal.throwIfAborted();
      if (done) break;
      total += value.length;
      res.write(Buffer.from(value));
    }
    receivedAll = true;
  } finally
  {
    const clientDisconnected = controller?.signal.aborted;
    reader.releaseLock();
    if (receivedAll) res.end();
    else res.destroy();
    await appendLogSafely({
      source: "proxy",
      event: "request_end",
      ...trace,
      targetPath,
      status: response.status,
      bytes: total,
    });
    const status = receivedAll ? "complete" : clientDisconnected ? "canceled" : "failed";
    await finishOllamaAttempt(attempt, status, status === "failed" ? "transport_error" : undefined);
  }
}

function pruneChatJobs(reserveSlot = false)
{
  const cutoff = Date.now() - CHAT_JOB_RETENTION_MS;
  for (const [id, job] of chatJobs)
  {
    if (job.status !== "running" && job.updatedAt < cutoff)
    {
      chatJobs.delete(id);
    }
  }

  if (reserveSlot && chatJobs.size >= MAX_CHAT_JOBS)
  {
    // Prefer evicting the oldest terminal response over rejecting a new chat.
    // Running jobs are never evicted because that would strand their clients.
    const completed = [...chatJobs.values()]
      .filter((job) => job.status !== "running")
      .sort((left, right) => left.updatedAt - right.updatedAt);
    while (chatJobs.size >= MAX_CHAT_JOBS && completed.length)
    {
      chatJobs.delete(completed.shift().id);
    }
  }
}

function appendChatJobData(job, text)
{
  if (!text) return;
  if (job.data.length + text.length > MAX_CHAT_JOB_CHARS)
  {
    const error = new Error("The model response exceeded the recoverable response limit.");
    error.code = "CHAT_RESPONSE_LIMIT";
    throw error;
  }
  // Offsets use JavaScript string positions end-to-end. This keeps UTF-8 chunks
  // safe even when Ollama splits a multibyte character across network reads.
  job.data += text;
  job.updatedAt = Date.now();
}

function observeOllamaTelemetry(job, text, flush = false)
{
  // Ollama may split an NDJSON object across arbitrary transport chunks. Keep
  // only an incomplete line here; completed response text remains in job.data.
  job.telemetryBuffer += text;
  const lines = job.telemetryBuffer.split("\n");
  job.telemetryBuffer = flush ? "" : lines.pop();
  if (flush && lines.at(-1) === "") lines.pop();

  for (const line of lines)
  {
    if (!line.trim()) continue;
    let payload;
    try
    {
      payload = JSON.parse(line);
    } catch
    {
      continue;
    }
    if (payload && Object.hasOwn(payload, "error"))
    {
      job.ollamaError = normalizeOllamaError(payload.error);
      throw Object.assign(new Error("Ollama reported a generation error."), { code: "OLLAMA_STREAM_ERROR" });
    }
    const hasAnswer = typeof payload?.message?.content === "string" && payload.message.content.length > 0;
    const hasThinking = typeof payload?.message?.thinking === "string" && payload.message.thinking.length > 0;
    // Headers, keepalives, and terminal counters are independent of visible model output.
    if (hasAnswer || hasThinking) job.lastOutputAt = Date.now();
    if (hasAnswer) job.phase = "generating";
    else if (hasThinking && job.phase !== "generating") job.phase = "thinking";
    if (payload?.done !== true) continue;

    // Model output, prompts, images, filenames, and context are deliberately
    // excluded. Only bounded numeric performance counters may reach the log.
    for (const [source, target] of Object.entries(OLLAMA_TELEMETRY_FIELDS))
    {
      const value = payload[source];
      if (typeof value === "number" && Number.isFinite(value) && value >= 0)
      {
        job.telemetry[target] = value;
      }
    }
  }
}

async function runChatJob(job, body)
{
  // Mobile browsers may suspend or discard their response connection. Owning
  // the Ollama stream here lets clients reconnect without starting a second
  // generation or losing chunks produced while the tab was in the background.
  let reader;
  let releaseDocumentSlot;
  let failure = "transport_error";
  const controller = job.controller;
  const attempt = diagnostics.enabled && job.inference?.backend !== "llama.cpp"
    ? { requestId: job.requestId, threadId: job.threadId, jobId: job.id,
      conversationId: job.savedChat?.id, savedRevision: job.savedChat?.revision, kind: "job" }
    : undefined;
  job.diagnosticAttempt = attempt;
  // Keep-working jobs have no generation deadline. Short polling requests and
  // retention limits remain independent of how long Ollama needs to generate.
  const timeout = job.keepWorking ? null : setTimeout(() =>
  {
    if (job.status !== "running") return;
    job.timedOut = true;
    controller.abort();
  }, MAX_CHAT_JOB_RUNTIME_MS);
  try
  {
    if (job.status === "canceled") return;
    if (job.inferenceError) throw Object.assign(new Error(job.inferenceError), { code: "INFERENCE_CONFIG_UNAVAILABLE" });
    const transport = attempt
      ? (target, upstreamBody, signal, base) => requestTrackedOllama(target, upstreamBody, signal, base, attempt)
      : requestOllama;
    let payload;
    if (job.documentRecord) {
      // Inventory-only questions finish locally. Resolve the separate model
      // only for extraction, preserving job.inference for the final answer.
      let extractionInference=job.inference;
      // Keep the slot until final synthesis has released its upstream stream.
      // A queued Stop aborts the wait as well as an active extraction.
      releaseDocumentSlot=await acquireDocumentSlot({record:job.documentRecord,inference:job.inference,signal:controller.signal,
        onQueued:()=>{job.documentActivity={queued:true};}});
      payload = await analyzeDocuments({record:job.documentRecord,payload:JSON.parse(body.toString("utf8")),inference:job.inference,
        storage:handleStorage,signal:controller.signal,calculateEvidence:calculateDocumentEvidence,renderCalculation:renderCalculationReport,
        resolveExtractionInference:async()=>{extractionInference=await inferenceTurns.getDocument(job.turnId);return extractionInference;},
        mode:job.documentMode,progress:(value,activity)=>{job.documentProgress=value;job.documentActivity=activity;},
        onBatchFailure:(reason,activity)=>appendLogSafely({source:"chat_job",event:"document_batch_failed",requestId:job.requestId,threadId:job.threadId,jobId:job.id,reason,...activity}),
        request:async (input,stage,batchSignal=controller.signal)=>{
          const batchAttempt = attempt ? {...attempt,stage} : undefined;
          if (batchAttempt) job.diagnosticAttempt=batchAttempt;
          try {
            const response = await inferenceBackend.requestChat(extractionInference,input,batchSignal,batchAttempt
              ? (target, upstreamBody, signal, base)=>requestTrackedOllama(target,upstreamBody,signal,base,batchAttempt) : requestOllama);
            return {response,finish:(status,reason)=>finishOllamaAttempt(batchAttempt,status,reason)};
          } catch(error) { await finishOllamaAttempt(batchAttempt,controller.signal.aborted?"canceled":"failed",controller.signal.aborted?undefined:batchSignal.aborted?"extraction_timeout":"transport_error"); throw error; }
        }});
      job.documentRecord = undefined;
      job.diagnosticAttempt=attempt;
      if (typeof payload.localAnswer === "string") {
        controller.signal.throwIfAborted();
        // Deterministic answers use the normal retained stream shape without pretending a model was dispatched.
        const output=JSON.stringify({message:{content:payload.localAnswer},done:false})+"\n"+JSON.stringify({done:true})+"\n";
        appendChatJobData(job,output);
        observeOllamaTelemetry(job,output,true);
        job.status="complete";
        return;
      }
    }
    const response = job.inference
      ? await inferenceBackend.requestChat(job.inference, payload || JSON.parse(body.toString("utf8")), controller.signal, transport)
      : await transport("/api/chat", body, controller.signal);

    if (!response.ok)
    {
      // Capture only bounded display details. The lifecycle log below remains
      // an allowlist because the message may include private request content.
      job.upstreamStatus = response.status;
      failure = "upstream_http_error";
      if (job.inference?.backend !== "llama.cpp") job.ollamaError = await readOllamaError(response);
      else {
        // The OpenAI error shape can contain paths or echoed input. Keep only
        // the HTTP status; never label llama.cpp details as an Ollama failure.
        await response.body?.cancel();
      }
      throw new Error("Ollama returned an unsuccessful HTTP status.");
    }
    if (!response.body)
    {
      failure = "upstream_empty_response";
      throw new Error("Ollama returned an empty response.");
    }

    reader = response.body.getReader();
    const decoder = new TextDecoder();
    while (true)
    {
      const { done, value } = await reader.read();
      // A canceled read may settle with buffered data instead of rejecting.
      // Never publish those bytes or overwrite the authoritative terminal state.
      if (job.status === "canceled") return;
      // Abort can race a buffered read or EOF without making that read reject.
      // The limited-mode deadline must still win over a later successful read.
      controller.signal.throwIfAborted();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      appendChatJobData(job, text);
      observeOllamaTelemetry(job, text);
    }
    const trailing = decoder.decode();
    appendChatJobData(job, trailing);
    observeOllamaTelemetry(job, trailing, true);
    job.status = "complete";
  } catch (error)
  {
    if (job.status !== "canceled")
    {
      job.status = "failed";
      job.canUsePartial = error.code === "DOCUMENT_ANALYSIS" && error.canUsePartial === true;
      job.error = job.timedOut
        ? "The model request exceeded the 30-minute response limit."
        : error.code === "INFERENCE_CONFIG_UNAVAILABLE" ? error.message
          : error.code === "LLAMA_STREAM_ERROR" || error.code === "INFERENCE_INPUT" ? error.message
            : error.code === "DOCUMENT_ANALYSIS" ? error.message
            : job.inference?.backend === "llama.cpp" ? "The llama.cpp request failed. Check the inference server and try again."
              : "The model request failed. Check the server log and try again.";
      // Lifecycle diagnostics are an allowlist, never upstream error text.
      // Even transport exceptions are untrusted and may include response data.
      job.errorDetails = job.timedOut ? "generation_timeout"
        : error.code === "INFERENCE_CONFIG_UNAVAILABLE" ? "inference_config_unavailable"
          : error.code === "LLAMA_STREAM_ERROR" ? "upstream_stream_error"
            : error.code === "INFERENCE_INPUT" ? "invalid_inference_input"
              : error.code === "DOCUMENT_ANALYSIS" ? "document_analysis_incomplete"
              : error.code === "CHAT_RESPONSE_LIMIT" ? "response_limit"
          : error.code === "OLLAMA_STREAM_ERROR" ? "upstream_stream_error" : failure;
    }
    // A resource-limit or upstream failure must also terminate the individual
    // transport so Ollama is not left producing an uncollectable response.
    controller.abort();
    if (reader) await reader.cancel().catch(() => { });
  } finally
  {
    clearTimeout(timeout);
    if (releaseDocumentSlot) releaseDocumentSlot();
    if (job.documentRecord) job.documentRecord=undefined;
    if (reader) reader.releaseLock();
    job.controller = null;
    job.updatedAt = Date.now();
    if (job.turnId) inferenceTurns.touch(job.turnId);
    await finishOllamaAttempt(attempt, job.status, job.errorDetails);
    await appendLogSafely({
      source: "chat_job",
      event: "finished",
      threadId: job.threadId,
      requestId: job.requestId,
      jobId: job.id,
      status: job.status,
      chars: job.data.length,
      ...job.telemetry,
      error: job.errorDetails || undefined,
      upstreamStatus: job.upstreamStatus,
    });
  }
}

async function handleChatJobs(req, res)
{
  // Response text and error details can contain private request data.
  res.setHeader("Cache-Control", "no-store");
  const trace = getTraceContext(req);
  const requestUrl = new URL(req.url, "http://localhost");
  pruneChatJobs();

  if (requestUrl.pathname === "/api/chat/jobs")
  {
    if (req.method !== "POST")
    {
      sendJson(res, 405, { error: "Method not allowed" });
      return;
    }
    const body = await readBody(req);
    let payload;
    try
    {
      payload = JSON.parse(body.toString("utf8"));
    } catch
    {
      await appendLogSafely({ source: "chat_job", event: "rejected", ...trace, status: 400, reason: "invalid_json" });
      sendError(res, 400, "Invalid chat request.", trace.requestId);
      return;
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload))
    {
      await appendLogSafely({ source: "chat_job", event: "rejected", ...trace, status: 400, reason: "invalid_payload" });
      sendError(res, 400, "Invalid chat request.", trace.requestId);
      return;
    }

    if ((payload.keepWorking !== undefined && typeof payload.keepWorking !== "boolean")
      || (payload.turnId !== undefined && (typeof payload.turnId !== "string" || !TRACE_ID_PATTERN.test(payload.turnId)))
      || (payload.jobId !== undefined && (typeof payload.jobId !== "string" || !TRACE_ID_PATTERN.test(payload.jobId)))
      || (payload.documentAnalysis !== undefined && (!payload.documentAnalysis || Object.keys(payload.documentAnalysis).length !== 1
        || !["all","cached"].includes(payload.documentAnalysis.mode) || !payload.savedChat))
      || (payload.savedChat !== undefined && (typeof payload.savedChat?.id !== "string"
        || !/^[\w-]{1,128}$/.test(payload.savedChat.id) || !Number.isSafeInteger(payload.savedChat.revision) || payload.savedChat.revision < 1)))
    {
      sendError(res, 400, "Invalid chat job options.", trace.requestId);
      return;
    }

    const keepWorking = payload.keepWorking === true;
    const turnId = payload.turnId;
    const savedChat = payload.savedChat && { id: payload.savedChat.id, revision: payload.savedChat.revision };
    const documentMode=payload.documentAnalysis?.mode;
    if (savedChat && (!handleStorage.isSameOrigin(req) || req.headers["content-type"]?.split(";")[0] !== "application/json"))
    {
      sendError(res, 403, "Shared progress requires a same-origin JSON request.", trace.requestId);
      return;
    }
    const id = payload.jobId?.toLowerCase() || randomUUID();
    delete payload.keepWorking;
    delete payload.jobId;
    delete payload.turnId;
    delete payload.savedChat;
    delete payload.documentAnalysis;
    payload.stream = true;
    const modelBody = Buffer.from(JSON.stringify(payload));
    // Store a fixed-size identity, not another copy of a potentially large PDF
    // prompt. A retry may recover an acknowledged-or-lost creation safely.
    const fingerprint = createHash("sha256").update(modelBody).update(String(keepWorking)).update(turnId || "")
      .update(savedChat ? `${savedChat.id}:${savedChat.revision}` : "").update(documentMode ? `:documents:${documentMode}` : "").digest("hex");
    const existing = chatJobs.get(id);
    if (existing)
    {
      if (existing.fingerprint !== fingerprint)
      {
        sendError(res, 409, "This response ID belongs to a different request.", trace.requestId);
        return;
      }
      sendJson(res, 202, { id: existing.id, requestId: existing.requestId });
      return;
    }
    // Recover an existing job before reserving capacity: a retry must never
    // evict its own completed result or be rejected because all slots are busy.
    pruneChatJobs(true);
    if (chatJobs.size >= MAX_CHAT_JOBS)
    {
      await appendLogSafely({ source: "chat_job", event: "rejected", ...trace, status: 503, reason: "capacity" });
      sendError(res, 503, "Too many responses are being retained. Try again later.", trace.requestId);
      return;
    }
    const startedAt = Date.now();
    const job = {
      id,
      ...trace,
      keepWorking,
      fingerprint,
      turnId,
      savedChat,
      phase: "waiting",
      // Legacy clients have no turn token. Pin their endpoint at job creation;
      // modern clients share the server-owned snapshot across all turn stages.
      inference: turnId ? inferenceTurns.get(turnId) : null,
      // Install the handle before logging/acknowledgment yields, so an early
      // Stop cannot race the runner and leave a newly started request orphaned.
      controller: new AbortController(),
      status: "running",
      data: "",
      error: "",
      telemetry: {},
      telemetryBuffer: "",
      startedAt,
      updatedAt: startedAt,
    };
    if (job.inference && payload.model !== job.inference.model) {
      sendError(res, 400, "The model differs from the active inference turn.", trace.requestId);
      return;
    }
    if (!job.inference) {
      try {
        const config = getInferenceConfiguration();
        if (config.value.backend === "llama.cpp") {
          sendError(res, 400, "Create an inference turn before requesting llama.cpp generation.", trace.requestId);
          return;
        }
        job.inference = { backend: "ollama", endpoint: config.value.ollamaBase, model: payload.model, capabilities: [] };
      } catch (error) { job.inferenceError = error.message; }
    }
    if (documentMode) {
      if (!job.inference || !turnId) { sendError(res,400,"Document analysis requires an active model turn.",trace.requestId); return; }
      job.documentMode=documentMode;
      try { job.documentRecord=handleStorage.documentAnalysisConversation(savedChat.id,savedChat.revision); }
      catch(error) { sendError(res,error.status || 409,"Saved document context is no longer available. Reload the conversation.",trace.requestId); return; }
    }
    chatJobs.set(job.id, job);
    await appendLogSafely({ source: "chat_job", event: "started", ...trace, jobId: job.id });
    sendJson(res, 202, { id: job.id, requestId: trace.requestId });
    runChatJob(job, modelBody).catch(() => { });
    return;
  }

  const match = requestUrl.pathname.match(/^\/api\/chat\/jobs\/([a-f0-9-]{36})(\/cancel)?$/i);
  if (!match)
  {
    sendJson(res, 404, { error: "Chat response not found." });
    return;
  }
  if (req.method !== (match[2] ? "POST" : "GET"))
  {
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }

  const job = chatJobs.get(match[1].toLowerCase());
  if (!job)
  {
    sendJson(res, 404, { error: "This response is no longer available." });
    return;
  }

  if (match[2])
  {
    if (job.status === "running")
    {
      // Publish cancellation synchronously before abort settles any pending
      // read. Repeated Stop and completion races then have one terminal owner.
      job.status = "canceled";
      job.updatedAt = Date.now();
      job.controller?.abort();
    }
    sendJson(res, 200, { status: job.status, requestId: job.requestId });
    return;
  }

  const offset = Number(requestUrl.searchParams.get("offset") || 0);
  if (!Number.isInteger(offset) || offset < 0 || offset > job.data.length)
  {
    sendJson(res, 416, { error: "Invalid response offset." });
    return;
  }

  sendJson(res, 200, {
    status: job.status,
    offset: job.data.length,
    data: job.data.slice(offset),
    requestId: job.requestId,
    ...(job.documentProgress ? { documentProgress: job.documentProgress } : {}),
    ...(job.documentActivity ? { documentActivity: job.documentActivity } : {}),
    ...(job.status === "failed" && job.canUsePartial ? {canUsePartial:true} : {}),
    ...(job.inference?.backend === "llama.cpp" ? { backend: "llama.cpp" } : {}),
    ...(job.error ? { error: job.error } : {}),
    ...(job.status === "failed" && job.upstreamStatus ? { upstreamStatus: job.upstreamStatus } : {}),
    ...(job.status === "failed" && job.ollamaError ? { ollamaError: job.ollamaError } : {}),
  });
}

const DATA_FILE = process.env.HYPERMANIA_DATA_FILE || path.join(__dirname, "data", "hypermania.sqlite");
let ATTEMPT_LOG_FILE = `${DATA_FILE}.attempts.log`;
let attemptLogWriteFailures = 0;
const { createStorageApi, assertOutsideStaticDirectories, canonicalFilePath } = require("./storage-api");
assertOutsideStaticDirectories(LOG_FILE, "diagnostic log");
LOG_FILE = canonicalFilePath(LOG_FILE);
const resolvedStorage = canonicalFilePath(DATA_FILE);
if (!path.relative(LOG_FILE, resolvedStorage)) throw new Error("The diagnostic log must be separate from storage.");
if (process.env.HYPERMANIA_DIAGNOSTICS_CIDR) {
  // Static routes have different access rules; neither diagnostics file may be published as an asset.
  assertOutsideStaticDirectories(ATTEMPT_LOG_FILE, "attempt log");
  ATTEMPT_LOG_FILE = canonicalFilePath(ATTEMPT_LOG_FILE);
  if (!path.relative(LOG_FILE, ATTEMPT_LOG_FILE) || !path.relative(resolvedStorage, ATTEMPT_LOG_FILE)) {
    throw new Error("The diagnostic log must be separate from storage and the attempt log.");
  }
}
// Check the actual service account before listening, rather than presenting a
// working chat UI whose saves/logging fail because only an SSH user has access.
require("./startup-permissions").checkStartupPermissions({ codeDirectory: __dirname, dataFile: DATA_FILE, logFile: LOG_FILE });
const handleStorage = createStorageApi({
  readBody, log: appendLogSafely, traceContext: getTraceContext, filename: DATA_FILE,
  conversationProgress: (conversations) => {
    pruneChatJobs();
    const progress = new Map();
    for (const job of chatJobs.values()) {
      if (!job.savedChat) continue;
      // Match the saved prompt revision. Once the answer or a newer prompt is
      // saved, an older retained job can no longer label that conversation.
      progress.set(`${job.savedChat.id}:${job.savedChat.revision}`, job.status === "running" ? job.phase : job.status);
    }
    return conversations.map((chat) => {
      const phase = progress.get(`${chat.id}:${chat.revision}`);
      return phase ? { ...chat, progress: phase } : chat;
    });
  },
});
const inferenceTurns = require("./inference-turns").createInferenceTurns({
  configuration: getInferenceConfiguration,
  getPdfModel: (backend) => {
    try { return handleStorage.pdfExtractionModel(backend); }
    catch { return ""; } // Document jobs require storage; ordinary chat can still run without it.
  },
  isActive: (id) => [...chatJobs.values()].some((job) => job.turnId === id && job.status === "running"),
});
const diagnostics = createDiagnostics({ cidr: process.env.HYPERMANIA_DIAGNOSTICS_CIDR, logFile: LOG_FILE,
  attemptLogFile: ATTEMPT_LOG_FILE, getAttemptWriteFailures: () => attemptLogWriteFailures,
  storage: handleStorage,
  getJobs: (now) => [...chatJobs.values()].filter((job) => job.status === "running" || job.updatedAt >= now - CHAT_JOB_RETENTION_MS),
});

const server = http.createServer(async (req, res) =>
{
  const route = req.url.split("?")[0];
  // These private routes take precedence over the legacy log/chat prefixes and their wildcard CORS.
  if (diagnostics.matches(route))
  {
    await diagnostics.handle(req, res, route);
    return;
  }
  // Storage owns its security policy, including OPTIONS, before proxy CORS.
  if (req.url.split("?")[0].startsWith("/api/storage/")
    || ["/api/inference/config", "/api/ollama/config"].includes(req.url.split("?")[0]))
  {
    await handleStorage(req, res);
    return;
  }
  if (req.method === "OPTIONS")
  {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Hypermania-Thread-Id, X-Hypermania-Request-Id",
    });
    res.end();
    return;
  }

  try
  {
    if (route === "/api/inference/models" || route === "/api/inference/model")
    {
      res.setHeader("Cache-Control", "no-store");
      if (req.method !== (route.endsWith("/models") ? "GET" : "POST")) { sendJson(res, 405, { error: "Method not allowed" }); return; }
      const config = getInferenceConfiguration();
      let model;
      if (route.endsWith("/model")) {
        try { model = JSON.parse((await readBody(req, 16384)).toString("utf8"))?.model; }
        catch { sendJson(res, 400, { error: "Invalid model request." }); return; }
        if (typeof model !== "string" || !model) { sendJson(res, 400, { error: "A model is required." }); return; }
      }
      const data = route.endsWith("/models") ? { models: await inferenceBackend.listModels(config.value) }
        : await inferenceBackend.modelInfo(config.value, model);
      sendJson(res, 200, { ...data, backend: config.value.backend, revision: config.revision });
      return;
    }
    if (route === "/api/inference/turns")
    {
      res.setHeader("Cache-Control", "no-store");
      if (req.method !== "POST") { sendJson(res, 405, { error: "Method not allowed" }); return; }
      let payload;
      try { payload = JSON.parse((await readBody(req, 16384)).toString("utf8")); } catch { sendJson(res, 400, { error: "Invalid inference turn request." }); return; }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)
        || typeof payload.id !== "string" || !TRACE_ID_PATTERN.test(payload.id) || typeof payload.model !== "string" || !payload.model
        || (payload.revision !== undefined && (!Number.isSafeInteger(payload.revision) || payload.revision < 0))) {
        sendJson(res, 400, { error: "Invalid inference turn request." }); return;
      }
      const snapshot = await inferenceTurns.create(payload.id, payload.model, payload.revision);
      sendJson(res, 200, { id: payload.id, backend: snapshot.backend, model: snapshot.model, capabilities: snapshot.capabilities });
      return;
    }
    if (/^\/api\/inference\/turns\/[a-f0-9-]{36}$/i.test(route))
    {
      res.setHeader("Cache-Control", "no-store");
      if (req.method !== "DELETE") { sendJson(res, 405, { error: "Method not allowed" }); return; }
      inferenceTurns.release(route.split("/").at(-1));
      sendJson(res, 200, { released: true });
      return;
    }
    if (req.url.startsWith("/api/ollama/tags"))
    {
      const response = await fetch(`${getOllamaBase()}/api/tags`);
      const data = await response.json();
      sendJson(res, response.status, data);
      return;
    }

    if (req.url.startsWith("/api/ollama/show"))
    {
      await proxy(req, res, "/api/show");
      return;
    }

    if (route === "/api/log")
    {
      if (req.method !== "POST") { sendJson(res, 405, { error: "Method not allowed" }); return; }
      await handleLog(req, res);
      return;
    }

    if (req.url.startsWith("/api/pdf/render"))
    {
      await handlePdfRender(req, res);
      return;
    }

    if (req.url.startsWith("/api/chat/jobs"))
    {
      await handleChatJobs(req, res);
      return;
    }

    if (route === "/api/chat")
    {
      if (req.method !== "POST") { sendJson(res, 405, { error: "Method not allowed" }); return; }
      await proxy(req, res, "/api/chat");
      return;
    }

    await serveStatic(req, res);
  } catch (error)
  {
    const trace = getTraceContext(req);
    await appendLogSafely({
      source: "server",
      event: "request_failed",
      ...trace,
      method: req.method,
      path: req.url.split("?")[0],
      message: errorDiagnostic(error),
    });
    const expected = error.code === "INFERENCE_CONFIG_UNAVAILABLE" || error.code === "INFERENCE_INPUT";
    // A direct stream may already have committed headers when the upstream connection fails.
    if (res.headersSent || res.destroyed) { if (!res.writableEnded) res.destroy(); return; }
    sendError(res, expected ? error.statusCode || 503 : 500,
      expected ? error.message : "Unexpected server error. Check the server log and try again.", trace.requestId);
  }
});

server.on("close", handleStorage.close);

server.listen(PORT, () =>
{
  console.log(`Hypermania running at http://localhost:${PORT}`);
  console.log("Proxying Ollama API using shared inference configuration.");
  console.log(`Writing debug log to ${LOG_FILE}`);
});
