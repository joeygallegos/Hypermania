const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { isValidHistoryMessage, isValidConversationSummary } = require("./public/chat-history");
const { isValidDocumentContext } = require("./public/document-context");
const { isValidPromptCollection } = require("./public/prompt-library");
const { normalizeConfig } = require("./inference-config");

const DEFAULT_PREFERENCES = {
  model: "", llamaCppModel: "", pdfModel: "", llamaCppPdfModel: "", thinkMode: "auto", contextSize: "8192",
  systemInstruction: "Always respond in English unless the user asks for another language.", keepWorking: "true",
};
const CHUNK_CHARS = 4 * 1024 * 1024;
// A rendered PDF can contain 40 MiB of image bytes before base64 expansion.
// These explicit encoded-size ceilings preserve that input without treating
// arbitrary browser-supplied image strings as unlimited server storage.
const MAX_BLOB_CHARS = 64 * 1024 * 1024;
const MAX_CONVERSATION_CHARS = 2 * 1024 * 1024 * 1024;
const ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const REQUEST_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const ANSWER_RECEIPT_RETENTION_MS = 8 * 24 * 60 * 60 * 1000;
const MAX_ANALYSIS_RESULT_BYTES = 512 * 1024;
const MAX_ANALYSIS_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_ANALYSIS_CACHE_ENTRIES = 128;
function validAnalysisKey(value) { return typeof value === "string" && /^[a-f0-9]{64}$/.test(value); }

class StorageError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function check(condition, message = "Invalid storage request.", status = 400) {
  if (!condition) throw new StorageError(status, message);
}
function validId(value) { return typeof value === "string" && ID_PATTERN.test(value); }
function validRevision(value) { return Number.isSafeInteger(value) && value >= 0; }
function onlyKeys(value, keys) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every((key) => keys.includes(key));
}
function validPreferences(values) {
  return values && typeof values === "object" && !Array.isArray(values)
    && Object.keys(values).every((key) => Object.hasOwn(DEFAULT_PREFERENCES, key))
    && Object.entries(values).every(([key, value]) => typeof value === "string" && (
      ["model", "llamaCppModel", "pdfModel", "llamaCppPdfModel"].includes(key) ? value.length <= 255
        : key === "systemInstruction" ? value.length <= 4000
          : key === "thinkMode" ? ["auto", "off", "on", "low", "medium", "high"].includes(value)
            : key === "contextSize" ? ["4096", "8192", "16384", "32768", "65536"].includes(value)
              : ["true", "false"].includes(value)));
}

function openStorage(filename) {
  check(path.isAbsolute(filename), "Storage path must be absolute.");
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(filename);
  try {
    // Never recreate an unreadable database. SQLite owns crash recovery, while
    // schema versions prevent a newer store from being opened by older code.
    db.exec("PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;");
    check(db.prepare("PRAGMA quick_check").get().quick_check === "ok", "Storage integrity check failed.", 503);
    const version = db.prepare("PRAGMA user_version").get().user_version;
    check([0, 1, 2, 3].includes(version), "Unsupported storage version.", 503);
    if (version === 0) check(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get(),
      "This file belongs to another database; it was not changed.", 503);
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, revision INTEGER NOT NULL,
        summary TEXT NOT NULL, context TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS blobs (owner TEXT NOT NULL, id TEXT NOT NULL, part INTEGER NOT NULL,
        content TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(owner,id,part));
      CREATE TABLE IF NOT EXISTS blob_refs (owner TEXT NOT NULL, id TEXT NOT NULL,
        PRIMARY KEY(owner,id), FOREIGN KEY(owner) REFERENCES conversations(id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, revision INTEGER NOT NULL, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS mutations (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS deleted (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS imports (source TEXT PRIMARY KEY, fingerprint TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS answer_receipts (request_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
        revision INTEGER NOT NULL, committed_at INTEGER NOT NULL, PRIMARY KEY(request_id,conversation_id,revision));
      CREATE INDEX IF NOT EXISTS answer_receipts_by_date ON answer_receipts(committed_at);
      CREATE TABLE IF NOT EXISTS document_analysis_batches (conversation_id TEXT NOT NULL,
        cache_key TEXT NOT NULL, result TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY(conversation_id,cache_key), FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE);
      CREATE INDEX IF NOT EXISTS document_analysis_by_date ON document_analysis_batches(conversation_id,created_at);
      PRAGMA user_version=3; COMMIT;`);
    // DELETE journaling keeps the stopped-service backup procedure simple and
    // avoids WAL files being omitted by an operator copying a live database.
    fs.chmodSync(filename, 0o600);
  } catch (error) { db.close(); throw error; }

  function transaction(action) {
    db.exec("BEGIN IMMEDIATE");
    try { const result = action(); db.exec("COMMIT"); return result; }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  function mutate(payload, action, settingsName) {
    check(validId(payload?.mutationId), "A mutation ID is required.");
    const fingerprint = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    return transaction(() => {
      const prior = db.prepare("SELECT * FROM mutations WHERE id=?").get(payload.mutationId);
      if (prior) {
        check(prior.fingerprint === fingerprint, "This retry differs from its original request.", 409);
        const receipt = JSON.parse(prior.result);
        return receipt.setting ? settings(receipt.setting) : receipt;
      }
      const result = action();
      // Settings receipts need no duplicate copy of every prompt version. A
      // replay returns the current committed snapshot without applying again.
      db.prepare("INSERT INTO mutations VALUES (?,?,?)").run(payload.mutationId, fingerprint,
        JSON.stringify(settingsName ? { setting: settingsName } : result));
      return result;
    });
  }
  function settings(name) {
    const row = db.prepare("SELECT revision,value FROM settings WHERE name=?").get(name);
    return row ? { revision: row.revision, value: JSON.parse(row.value) }
      : { revision: 0, value: name === "inference" ? null : name === "preferences" ? { ...DEFAULT_PREFERENCES } : [] };
  }
  function saveSettings(name, payload) {
    check(onlyKeys(payload, ["revision", "value", "mutationId"]));
    check(validRevision(payload?.revision));
    check(["preferences", "prompts", "inference"].includes(name));
    if (name === "inference") {
      try { payload = { ...payload, value: normalizeConfig(payload.value) }; }
      catch (error) { throw new StorageError(400, error.message); }
    } else check(name === "preferences" ? validPreferences(payload.value) : isValidPromptCollection(payload.value));
    return mutate({ ...payload, operation: name }, () => {
      const current = settings(name);
      check(current.revision === payload.revision, "Saved data changed in another browser. Copy your edits and reload before saving.", 409);
      const value = name === "preferences" ? { ...current.value, ...payload.value } : payload.value;
      // An unchanged save must not advance revisions or add misleading versions.
      if (JSON.stringify(current.value) === JSON.stringify(value)) return current;
      const result = { revision: current.revision + 1, value };
      db.prepare("INSERT INTO settings VALUES (?,?,?) ON CONFLICT(name) DO UPDATE SET revision=excluded.revision,value=excluded.value")
        .run(name, result.revision, JSON.stringify(value));
      return result;
    }, name);
  }
  function getConversation(id) {
    check(validId(id));
    const row = db.prepare("SELECT summary,context FROM conversations WHERE id=?").get(id);
    check(row, "This chat no longer exists.", 404);
    return { summary: JSON.parse(row.summary), ...JSON.parse(row.context) };
  }
  function getConversationByThread(threadId) {
    const matches = db.prepare("SELECT id FROM conversations WHERE lower(json_extract(summary,'$.threadId'))=? LIMIT 2")
      .all(threadId.toLowerCase());
    check(matches.length < 2, "More than one saved chat has this thread ID. Use conversationId.", 409);
    check(matches.length === 1, "This chat no longer exists.", 404);
    return getConversation(matches[0].id);
  }
  function documentAnalysisConversation(id, revision) {
    check(validRevision(revision) && revision > 0);
    const record = getConversation(id);
    check(record.summary.revision === revision, "The saved conversation changed. Reload before analyzing its documents.", 409);
    return record;
  }
  function documentAnalysisImage(id, blobId, expectedLength) {
    check(validId(id) && validId(blobId) && Number.isSafeInteger(expectedLength)
      && expectedLength > 0 && expectedLength <= MAX_BLOB_CHARS);
    // Resolve only currently referenced PDF pages, never arbitrary uploaded or direct-chat image blobs.
    const record = getConversation(id);
    check(record.documents.some((document) => document.pages.some((page) => page.image === blobId))
      && record.blobLengths[blobId] === expectedLength, "Document page image is unavailable.", 404);
    const parts = db.prepare(`SELECT part,content FROM blobs WHERE owner=? AND id=? AND EXISTS
      (SELECT 1 FROM blob_refs WHERE owner=? AND id=?) ORDER BY part`).all(id, blobId, id, blobId);
    check(parts.length && parts.every((part, index) => part.part === index
      && (index === parts.length - 1 || part.content.length === CHUNK_CHARS))
      && parts.reduce((length, part) => length + part.content.length, 0) === expectedLength,
      "Document page image is incomplete.", 409);
    return parts.map((part) => part.content).join("");
  }
  function getDocumentAnalysisBatch(id, cacheKey) {
    check(validId(id) && validAnalysisKey(cacheKey));
    const row = db.prepare("SELECT result FROM document_analysis_batches WHERE conversation_id=? AND cache_key=?").get(id, cacheKey);
    return row ? JSON.parse(row.result) : null;
  }
  function saveDocumentAnalysisBatch(id, cacheKey, result) {
    check(validId(id) && validAnalysisKey(cacheKey) && result && typeof result === "object" && !Array.isArray(result));
    let encoded;
    try { encoded = JSON.stringify(result); } catch { throw new StorageError(400, "Invalid document analysis result."); }
    check(typeof encoded === "string" && Buffer.byteLength(encoded) <= MAX_ANALYSIS_RESULT_BYTES,
      "Document analysis result is too large.", 413);
    // A completed batch is immutable for the same content/query digest. Concurrent retries share its first commit.
    return transaction(() => {
      check(db.prepare("SELECT 1 FROM conversations WHERE id=?").get(id), "This chat no longer exists.", 404);
      const previous = getDocumentAnalysisBatch(id, cacheKey);
      if (previous !== null) return previous;
      db.prepare("INSERT INTO document_analysis_batches VALUES (?,?,?,?)").run(id, cacheKey, encoded, Date.now());
      // Bound persisted derived context without touching original documents. Remove oldest results first.
      const entries = db.prepare(`SELECT cache_key,length(CAST(result AS BLOB)) AS size
        FROM document_analysis_batches WHERE conversation_id=? AND cache_key<>? ORDER BY created_at,cache_key`).all(id, cacheKey);
      let bytes = Buffer.byteLength(encoded) + entries.reduce((total, entry) => total + entry.size, 0);
      let count = entries.length + 1;
      const remove = db.prepare("DELETE FROM document_analysis_batches WHERE conversation_id=? AND cache_key=?");
      for (const entry of entries) {
        if (bytes <= MAX_ANALYSIS_CACHE_BYTES && count <= MAX_ANALYSIS_CACHE_ENTRIES) break;
        remove.run(id, entry.cache_key);
        bytes -= entry.size;
        count--;
      }
      return JSON.parse(encoded);
    });
  }
  function getAnswerReceipts(attempts) {
    const receipt = db.prepare("SELECT revision FROM answer_receipts WHERE request_id=? AND conversation_id=? ORDER BY revision DESC LIMIT 1");
    const matchingReceipt = db.prepare("SELECT revision FROM answer_receipts WHERE request_id=? AND conversation_id=? AND revision=? AND committed_at>=?");
    return attempts.map(({ requestId, conversationId, savedRevision, startedAt }) => {
      if (!conversationId) return null;
      // A receipt for a prior revision or for an answer already committed before dispatch is not proof of this attempt's save.
      if (startedAt !== undefined) return Number.isSafeInteger(savedRevision)
        ? matchingReceipt.get(requestId.toLowerCase(), conversationId, savedRevision + 1, Date.parse(startedAt))?.revision ?? null : null;
      return receipt.get(requestId.toLowerCase(), conversationId)?.revision ?? null;
    });
  }
  function putChunk(owner, id, part, content) {
    check(validId(owner) && validId(id) && Number.isInteger(part) && part >= 0 && part < MAX_BLOB_CHARS / CHUNK_CHARS);
    check(typeof content === "string" && content.length > 0 && content.length <= CHUNK_CHARS);
    return transaction(() => {
      check(!db.prepare("SELECT 1 FROM deleted WHERE id=?").get(owner), "This chat was deleted.", 409);
      const previous = db.prepare("SELECT content FROM blobs WHERE owner=? AND id=? AND part=?").get(owner, id, part);
      if (previous) { check(previous.content === content, "An attachment cannot be changed.", 409); return { hash: createHash("sha256").update(content).digest("hex") }; }
      check(!db.prepare("SELECT 1 FROM blob_refs WHERE owner=? AND id=?").get(owner, id), "An attachment cannot be changed.", 409);
      const size = db.prepare("SELECT coalesce(sum(length(content)),0) AS size FROM blobs WHERE owner=?").get(owner).size;
      check(size + content.length <= MAX_CONVERSATION_CHARS, "This chat exceeds the 2 GiB attachment limit.", 413);
      db.prepare("INSERT INTO blobs VALUES (?,?,?,?,?)").run(owner, id, part, content, Date.now());
      return { hash: createHash("sha256").update(content).digest("hex") };
    });
  }
  function saveConversation(id, payload) {
    check(onlyKeys(payload, ["summary", "revision", "schemaVersion", "history", "documents", "blobLengths", "mutationId", "importSource", "importFingerprint", "answerRequestId"]));
    check(validId(id) && validRevision(payload?.revision));
    const summary = payload.summary;
    check(onlyKeys(summary, ["id", "threadId", "title", "createdAt", "updatedAt", "model", "revision"])
      && summary.id === id && isValidConversationSummary({ ...summary, revision: 1 })
      && summary.title.length <= 200 && summary.model.length <= 255
      && Number.isFinite(Date.parse(summary.createdAt)) && Number.isFinite(Date.parse(summary.updatedAt)));
    check(payload.schemaVersion === 2 && Array.isArray(payload.history)
      && payload.history.every(isValidHistoryMessage) && isValidDocumentContext(payload.history, payload.documents));
    check(payload.answerRequestId === undefined || (typeof payload.answerRequestId === "string"
      && REQUEST_ID_PATTERN.test(payload.answerRequestId) && !payload.importSource
      && payload.history.at(-2)?.role === "user" && payload.history.at(-1)?.role === "assistant"), "Invalid answer receipt.");
    // The existing context validators also accept strings for images. Here those
    // strings are immutable blob IDs; only this server resolves them to payloads.
    const references = new Set(payload.history.flatMap((message) => message.images || []));
    for (const document of payload.documents) for (const page of document.pages) if (page.image) references.add(page.image);
    check([...references].every(validId));
    check(onlyKeys(payload.blobLengths, [...references]) && [...references].every((blob) =>
      Number.isInteger(payload.blobLengths[blob]) && payload.blobLengths[blob] > 0 && payload.blobLengths[blob] <= MAX_BLOB_CHARS));
    return mutate({ ...payload, id, operation: "conversation" }, () => {
      if (payload.importSource) {
        const previous = checkImport(payload.importSource, payload.importFingerprint);
        if (previous) return { id, imported: "skipped" };
      }
      const current = db.prepare("SELECT revision FROM conversations WHERE id=?").get(id);
      check(!db.prepare("SELECT 1 FROM deleted WHERE id=?").get(id)
        && (current?.revision || 0) === payload.revision, "This chat changed or was deleted in another browser. Copy the response before reloading.", 409);
      // A client-supplied UUID alone cannot turn an existing saved answer into a receipt for another attempt.
      // Confirm that this save appends an answer to a previously committed prompt before replacing that revision.
      const priorPrompt = payload.answerRequestId && current ? db.prepare(`SELECT
        json_array_length(context,'$.history') AS length, json_extract(context,'$.history[#-1].role') AS role,
        json_extract(context,'$.history[#-1].content') AS content FROM conversations WHERE id=?`).get(id) : null;
      for (const blob of references) {
        const parts = db.prepare("SELECT part,length(content) AS size FROM blobs WHERE owner=? AND id=? ORDER BY part").all(id, blob);
        check(parts.length && parts.every((item, index) => item.part === index
          && (index === parts.length - 1 || item.size === CHUNK_CHARS)), "An attachment upload is incomplete.");
        check(payload.blobLengths?.[blob] === parts.reduce((sum, item) => sum + item.size, 0), "An attachment upload is incomplete.");
      }
      const next = { ...summary, revision: payload.revision + 1 };
      const context = { schemaVersion: 2, history: payload.history, documents: payload.documents, blobLengths: payload.blobLengths };
      db.prepare("INSERT INTO conversations VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,summary=excluded.summary,context=excluded.context")
        .run(id, next.revision, JSON.stringify(next), JSON.stringify(context));
      db.prepare("DELETE FROM blob_refs WHERE owner=?").run(id);
      const insert = db.prepare("INSERT INTO blob_refs VALUES (?,?)");
      for (const blob of references) insert.run(id, blob);
      db.prepare("DELETE FROM blobs WHERE owner=? AND id NOT IN (SELECT id FROM blob_refs WHERE owner=?)").run(id, id);
      if (payload.importSource) db.prepare("INSERT INTO imports VALUES (?,?)").run(payload.importSource, payload.importFingerprint);
      // The receipt and answer commit together, even if the client loses the save response.
      if (priorPrompt?.role === "user" && payload.history.length === priorPrompt.length + 1
        && priorPrompt.content === payload.history.at(-2).content) {
        db.prepare("INSERT OR IGNORE INTO answer_receipts VALUES (?,?,?,?)")
          .run(payload.answerRequestId.toLowerCase(), id, next.revision, Date.now());
      }
      return next;
    });
  }
  function deleteConversation(id, payload) {
    check(onlyKeys(payload, ["revision", "mutationId"]));
    check(validId(id) && validRevision(payload?.revision));
    return mutate({ ...payload, id, operation: "delete" }, () => {
      const row = db.prepare("SELECT revision FROM conversations WHERE id=?").get(id);
      check(row && row.revision === payload.revision, "This chat changed or was deleted. Reload before deleting.", 409);
      db.prepare("DELETE FROM conversations WHERE id=?").run(id);
      db.prepare("DELETE FROM blobs WHERE owner=?").run(id);
      // Tombstones prevent stale create/import requests resurrecting deleted chats.
      db.prepare("INSERT OR IGNORE INTO deleted VALUES (?)").run(id);
      return {};
    });
  }
  function checkImport(source, fingerprint) {
    check(typeof source === "string" && source.length > 0 && source.length <= 512
      && typeof fingerprint === "string" && /^[a-f0-9]{64}$/.test(fingerprint));
    const previous = db.prepare("SELECT fingerprint FROM imports WHERE source=?").get(source);
    if (previous) check(previous.fingerprint === fingerprint, "This browser record differs from its previous import; it was not overwritten.", 409);
    return Boolean(previous);
  }
  function importPrompt(payload) {
    check(isValidPromptCollection([payload?.record]));
    return mutate({ ...payload, operation: "importPrompt" }, () => {
      if (checkImport(payload.source, payload.fingerprint)) return { skipped: true };
      const current = settings("prompts");
      check(!current.value.some((item) => item.id === payload.record.id), "A prompt with this ID already exists; it was not overwritten.", 409);
      const next = [...current.value, payload.record];
      check(isValidPromptCollection(next));
      db.prepare("INSERT INTO settings VALUES ('prompts',?,?) ON CONFLICT(name) DO UPDATE SET revision=excluded.revision,value=excluded.value")
        .run(current.revision + 1, JSON.stringify(next));
      db.prepare("INSERT INTO imports VALUES (?,?)").run(payload.source, payload.fingerprint);
      return { skipped: false };
    });
  }
  // Only unreferenced uploads expire. Committed payloads never depend on a timer.
  function cleanup() {
    db.prepare("DELETE FROM blobs WHERE created < ? AND NOT EXISTS (SELECT 1 FROM blob_refs r WHERE r.owner=blobs.owner AND r.id=blobs.id)")
      .run(Date.now() - 7 * 24 * 60 * 60 * 1000);
    db.prepare("DELETE FROM answer_receipts WHERE committed_at < ?").run(Date.now() - ANSWER_RECEIPT_RETENTION_MS);
  }
  function cleanupSafely() {
    // Contention/disk errors may defer staging cleanup; they must not terminate
    // the server or remove referenced content. The next hourly pass retries.
    try { cleanup(); } catch { /* Storage operations report their own failures. */ }
  }
  cleanupSafely();
  const cleanupTimer = setInterval(cleanupSafely, 60 * 60 * 1000);
  cleanupTimer.unref();
  return { close: () => { clearInterval(cleanupTimer); db.close(); }, settings, saveSettings, getConversation,
    getConversationByThread, getAnswerReceipts, saveConversation,
    documentAnalysisConversation, documentAnalysisImage, getDocumentAnalysisBatch, saveDocumentAnalysisBatch,
    deleteConversation, putChunk, cleanup, checkImport, importPrompt,
    list: () => db.prepare("SELECT summary FROM conversations ORDER BY json_extract(summary,'$.updatedAt') DESC").all().map((row) => JSON.parse(row.summary)),
    getChunk(owner, id, part) {
      check(validId(owner) && validId(id) && Number.isInteger(part) && part >= 0);
      const row = db.prepare("SELECT content FROM blobs WHERE owner=? AND id=? AND part=? AND EXISTS (SELECT 1 FROM blob_refs WHERE owner=? AND id=?)").get(owner, id, part, owner, id);
      check(row, "Attachment not found.", 404); return row;
    },
  };
}
module.exports = { openStorage, StorageError, DEFAULT_PREFERENCES, CHUNK_CHARS, MAX_BLOB_CHARS };
