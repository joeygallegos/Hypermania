const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { openStorage, CHUNK_CHARS } = require("../storage");

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "hypermania-storage-"));
  const filename = path.join(directory, "test.sqlite");
  let store = openStorage(filename);
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { get store() { return store; }, filename,
    reopen() { store.close(); store = openStorage(filename); return store; },
    backup(destination) { store.close(); fs.copyFileSync(filename, destination); store = openStorage(filename); } };
}
function chat(id = randomUUID()) {
  return { mutationId: randomUUID(), revision: 0, schemaVersion: 2,
    summary: { id, threadId: randomUUID(), title: "Synthetic chat", model: "test-model", revision: 0,
      createdAt: "2026-10-29T00:00:00.000Z", updatedAt: "2026-10-29T00:00:00.000Z" },
    history: [{ role: "user", content: "Question" }, { role: "assistant", content: "Answer", thinking: "Reason", model: "first-model" }],
    documents: [], blobLengths: {} };
}

test("acknowledged data survives restart, preserves context, and supports atomic revisions and tombstones", (t) => {
  const f = fixture(t);
  const payload = chat();
  const id = payload.summary.id;
  const saved = f.store.saveConversation(id, payload);
  assert.equal(saved.revision, 1);
  assert.deepEqual(f.store.saveConversation(id, payload), saved, "lost acknowledgment retry is idempotent");
  assert.equal(f.reopen().getConversation(id).history[1].model, "first-model");
  assert.equal(f.store.list()[0].id, id);
  assert.equal(f.store.list()[0].history, undefined);
  assert.throws(() => f.store.saveConversation(id, { ...payload, mutationId: randomUUID() }), /changed/);
  const deleteRequest = { revision: 1, mutationId: randomUUID() };
  f.store.deleteConversation(id, deleteRequest);
  assert.deepEqual(f.store.deleteConversation(id, deleteRequest), {});
  assert.throws(() => f.store.saveConversation(id, { ...payload, mutationId: randomUUID() }), /deleted/);
  assert.equal(f.reopen().list().length, 0);
});

test("version 1 migrates existing chats and answer receipts roll back with the conversation", (t) => {
  const f = fixture(t);
  const payload = chat();
  const id = payload.summary.id;
  const { history: answerHistory } = payload;
  f.store.saveConversation(id, { ...payload, history: answerHistory.slice(0, 1) });
  const requestId = randomUUID();
  const answer = { ...payload, mutationId: randomUUID(), revision: 1, answerRequestId: requestId };
  const keys = [{ requestId, conversationId: id }];
  const sql = new DatabaseSync(f.filename);
  try {
    sql.exec("DROP TABLE document_analysis_batches; DROP TABLE answer_receipts; PRAGMA user_version=1");
    assert.equal(f.reopen().getConversation(id).history.length, 1);
    assert.equal(sql.prepare("PRAGMA user_version").get().user_version, 3);
    sql.exec("CREATE TRIGGER fail_answer_receipt BEFORE INSERT ON answer_receipts BEGIN SELECT RAISE(ABORT, 'test receipt failure'); END");
    assert.throws(() => f.store.saveConversation(id, answer), /test receipt failure/);
    assert.equal(f.store.getConversation(id).summary.revision, 1);
    assert.deepEqual(f.store.getAnswerReceipts(keys), [null]);
    sql.exec("DROP TRIGGER fail_answer_receipt");
  } finally { sql.close(); }
  assert.equal(f.store.saveConversation(id, answer).revision, 2);
  assert.equal(f.store.saveConversation(id, answer).revision, 2);
  assert.deepEqual(f.reopen().getAnswerReceipts(keys), [2]);
  const unrelatedId = randomUUID();
  f.store.saveConversation(id, { ...answer, answerRequestId: unrelatedId, revision: 2, mutationId: randomUUID() });
  assert.deepEqual(f.store.getAnswerReceipts([{ requestId: unrelatedId, conversationId: id }]), [null]);
  f.store.deleteConversation(id, { revision: 3, mutationId: randomUUID() });
  assert.deepEqual(f.store.getAnswerReceipts(keys), [2], "deleting the transcript does not undo the historical commit");
});

test("version 2 migrates private document analysis cache and preserves existing chats", (t) => {
  const f = fixture(t);
  const payload = chat();
  const id = payload.summary.id;
  f.store.saveConversation(id, payload);
  const sql = new DatabaseSync(f.filename);
  try {
    sql.exec("DROP TABLE document_analysis_batches; PRAGMA user_version=2");
    assert.deepEqual(f.reopen().documentAnalysisConversation(id, 1).history, payload.history);
    assert.equal(sql.prepare("PRAGMA user_version").get().user_version, 3);
  } finally { sql.close(); }
  assert.throws(() => f.store.documentAnalysisConversation(id, 2), /changed/);
  assert.throws(() => f.store.documentAnalysisConversation(randomUUID(), 1), /no longer exists/);
  const key = createHash("sha256").update("document:query:version").digest("hex");
  const evidence = { findings: [{ page: 1, text: "Payment example" }], coverage: [1] };
  assert.equal(f.store.getDocumentAnalysisBatch(id, key), null);
  assert.deepEqual(f.store.saveDocumentAnalysisBatch(id, key, evidence), evidence);
  assert.deepEqual(f.reopen().getDocumentAnalysisBatch(id, key), evidence);
  assert.deepEqual(f.store.saveDocumentAnalysisBatch(id, key, { findings: [] }), evidence);
  assert.throws(() => f.store.saveDocumentAnalysisBatch(id, "bad-key", evidence), /Invalid/);
  assert.throws(() => f.store.saveDocumentAnalysisBatch(id, "f".repeat(64), { text: "x".repeat(512 * 1024) }), /too large/);
  const second = chat();
  f.store.saveConversation(second.summary.id, second);
  assert.equal(f.store.getDocumentAnalysisBatch(second.summary.id, key), null);
  const db = new DatabaseSync(f.filename);
  try {
    db.exec("CREATE TRIGGER fail_analysis BEFORE INSERT ON document_analysis_batches BEGIN SELECT RAISE(ABORT, 'synthetic cache failure'); END");
    assert.throws(() => f.store.saveDocumentAnalysisBatch(id, "f".repeat(64), evidence), /synthetic cache failure/);
    assert.equal(f.store.getDocumentAnalysisBatch(id, "f".repeat(64)), null);
    db.exec("DROP TRIGGER fail_analysis");
  } finally { db.close(); }
  f.store.deleteConversation(id, { revision: 1, mutationId: randomUUID() });
  assert.equal(f.reopen().getDocumentAnalysisBatch(id, key), null);
  assert.throws(() => f.store.saveDocumentAnalysisBatch(id, key, evidence), /no longer exists/);
});

test("document analysis images resolve only complete referenced PDF pages in their conversation", (t) => {
  const { store } = fixture(t);
  const payload = chat();
  const id = payload.summary.id;
  const pageBlob = randomUUID();
  const otherBlob = randomUUID();
  const pageFirst = "A".repeat(CHUNK_CHARS);
  store.putChunk(id, pageBlob, 0, pageFirst);
  store.putChunk(id, pageBlob, 1, "BBBB");
  store.putChunk(id, otherBlob, 0, "CCCC");
  payload.documents = [{ id: "document", name: "Fixture.pdf", pages: [{ number: 1, text: "", image: pageBlob }] }];
  payload.history[0].documentIds = ["document"];
  payload.history[0].images = [otherBlob];
  payload.blobLengths = { [pageBlob]: CHUNK_CHARS + 4, [otherBlob]: 4 };
  store.saveConversation(id, payload);
  assert.equal(store.documentAnalysisImage(id, pageBlob, CHUNK_CHARS + 4), pageFirst + "BBBB");
  assert.throws(() => store.documentAnalysisImage(id, otherBlob, 4), /unavailable/);
  assert.throws(() => store.documentAnalysisImage(id, pageBlob, 4), /unavailable/);
  const second = chat(); store.saveConversation(second.summary.id, second);
  assert.throws(() => store.documentAnalysisImage(second.summary.id, pageBlob, CHUNK_CHARS + 4), /unavailable/);
  store.deleteConversation(id, { revision: 1, mutationId: randomUUID() });
  assert.throws(() => store.documentAnalysisImage(id, pageBlob, CHUNK_CHARS + 4), /no longer exists/);
});

test("document analysis cache evicts old derived results while keeping source material intact", (t) => {
  const { store } = fixture(t);
  const payload = chat();
  const id = payload.summary.id;
  payload.history[0].documentIds = ["source"];
  payload.documents = [{ id: "source", name: "Fixture.pdf", pages: [{ number: 1, text: "Original source text", image: "" }] }];
  store.saveConversation(id, payload);
  const key = (index) => index.toString(16).padStart(64, "0");
  // The aggregate byte cap must still apply even when each individual result is legal.
  const result = { findings: "a".repeat(500 * 1024) };
  for (let index = 0; index < 34; index++) store.saveDocumentAnalysisBatch(id, key(index), result);
  assert.equal(store.getDocumentAnalysisBatch(id, key(0)), null);
  assert.deepEqual(store.getDocumentAnalysisBatch(id, key(33)), result);
  assert.equal(store.getConversation(id).documents[0].pages[0].text, "Original source text");
});

test("mixed-backend history survives SQLite reopen while older unattributed messages remain readable", (t) => {
  const f = fixture(t);
  const payload = chat();
  payload.history.push({ role: "user", content: "Continue" }, { role: "assistant", content: "Second answer", model: "second", backend: "llama.cpp" },
    { role: "user", content: "Again" }, { role: "assistant", content: "Third answer", model: "third", backend: "ollama" });
  f.store.saveConversation(payload.summary.id, payload);
  const restored = f.reopen().getConversation(payload.summary.id);
  assert.equal(restored.history[1].backend, undefined);
  assert.equal(restored.history[3].backend, "llama.cpp");
  assert.equal(restored.history[5].backend, "ollama");
  assert.deepEqual(restored.history, payload.history);
});

test("attachment chunks publish with context, stay immutable, and disappear on chat deletion", (t) => {
  const { store } = fixture(t);
  const payload = chat();
  const id = payload.summary.id;
  const blob = randomUUID();
  const image = "A".repeat(CHUNK_CHARS);
  store.putChunk(id, blob, 0, image);
  assert.throws(() => store.getChunk(id, blob, 0), /not found/);
  payload.history[0].images = [blob];
  payload.documents = [{ id: "document", name: "Synthetic.pdf", pages: [{ number: 1, text: "Page text", image: blob }] }];
  payload.history[0].documentIds = ["document"];
  payload.blobLengths[blob] = image.length + 4;
  assert.throws(() => store.saveConversation(id, payload), /incomplete/);
  assert.equal(store.list().length, 0);
  store.putChunk(id, blob, 1, "BBBB");
  store.saveConversation(id, payload);
  assert.equal(store.getChunk(id, blob, 0).content, image);
  assert.throws(() => store.putChunk(id, blob, 1, "CCCC"), /cannot be changed/);
  assert.throws(() => store.putChunk(id, blob, 2, "CCCC"), /cannot be changed/);
  store.deleteConversation(id, { revision: 1, mutationId: randomUUID() });
  assert.throws(() => store.getChunk(id, blob, 0), /not found/);
});

test("shared settings keep blank instructions, reject stale writers, and roll back database failures", (t) => {
  const f = fixture(t);
  const payload = { revision: 0, value: { systemInstruction: "", keepWorking: "false", contextSize: "65536" }, mutationId: randomUUID() };
  f.store.saveSettings("preferences", payload);
  assert.equal(f.reopen().settings("preferences").value.systemInstruction, "");
  assert.equal(f.store.settings("preferences").value.contextSize, "65536");
  assert.throws(() => f.store.saveSettings("preferences", { ...payload, mutationId: randomUUID() }), /another browser/);
  const db = new DatabaseSync(f.filename);
  db.exec("CREATE TRIGGER fail_save BEFORE UPDATE ON settings BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END;");
  assert.throws(() => f.store.saveSettings("preferences", { revision: 1, value: { model: "new" }, mutationId: randomUUID() }), /synthetic failure/);
  assert.equal(f.store.settings("preferences").value.model, "");
  db.close();
});

test("imports preserve prompt versions, skip identical retries, and reject divergent browser originals", (t) => {
  const { store } = fixture(t);
  const record = { id: "mapped-prompt", versions: [{ title: "Old title", content: "First", savedAt: "2025-01-01" }, { title: "New title", content: "Second", savedAt: "2026-01-01" }] };
  const fingerprint = createHash("sha256").update(JSON.stringify(record)).digest("hex");
  const request = { source: "prompt:legacy", fingerprint, record, mutationId: randomUUID() };
  assert.equal(store.importPrompt(request).skipped, false);
  assert.equal(store.importPrompt({ ...request, mutationId: randomUUID() }).skipped, true);
  assert.deepEqual(store.settings("prompts").value[0], record);
  assert.throws(() => store.importPrompt({ ...request, mutationId: randomUUID(), fingerprint: "f".repeat(64) }), /differs/);
});

test("invalid input cannot mutate stored data and a corrupt database is preserved", (t) => {
  const f = fixture(t);
  for (const value of [{ contextSize: "1" }, { keepWorking: "maybe" }, { secret: "unexpected" }, []]) {
    assert.throws(() => f.store.saveSettings("preferences", { revision: 0, value, mutationId: randomUUID() }), /Invalid/);
  }
  assert.throws(() => f.store.getConversation("../private"), /Invalid/);
  const payload = chat(); payload.documents = [{ id: "bad" }];
  assert.throws(() => f.store.saveConversation(payload.summary.id, payload), /Invalid/);
  const corrupt = path.join(path.dirname(f.filename), "corrupt.sqlite");
  fs.writeFileSync(corrupt, "preserve this corrupt file");
  assert.throws(() => openStorage(corrupt));
  assert.equal(fs.readFileSync(corrupt, "utf8"), "preserve this corrupt file");
  const foreign = path.join(path.dirname(f.filename), "foreign.sqlite");
  const other = new DatabaseSync(foreign);
  other.exec("CREATE TABLE other_app (value TEXT); INSERT INTO other_app VALUES ('retain');");
  other.close();
  assert.throws(() => openStorage(foreign), /another database/);
  const preserved = new DatabaseSync(foreign);
  try { assert.equal(preserved.prepare("SELECT value FROM other_app").get().value, "retain"); }
  finally { preserved.close(); }
});

test("a stopped-store backup restores acknowledged conversations and preferences", (t) => {
  const f = fixture(t);
  const payload = chat();
  f.store.saveConversation(payload.summary.id, payload);
  f.store.saveSettings("preferences", { revision: 0, value: { systemInstruction: "Backup instruction" }, mutationId: randomUUID() });
  const backup = path.join(path.dirname(f.filename), "backup.sqlite");
  f.backup(backup);
  f.store.deleteConversation(payload.summary.id, { revision: 1, mutationId: randomUUID() });
  const restored = openStorage(backup);
  try {
    assert.equal(restored.list().length, 1);
    assert.equal(restored.settings("preferences").value.systemInstruction, "Backup instruction");
  } finally { restored.close(); }
});

test("an interrupted database writer rolls back its partial transaction on reopening", { timeout: 10000 }, async (t) => {
  const f = fixture(t);
  const payload = chat();
  f.store.saveConversation(payload.summary.id, payload);
  const child = spawn(process.execPath, ["-e", `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE; DELETE FROM conversations;');
    process.stdout.write('transaction-open');
    setInterval(() => {}, 1000);
  `, f.filename], { stdio: ["ignore", "pipe", "pipe"] });
  try {
    await Promise.race([once(child.stdout, "data"), once(child, "exit").then(() => { throw new Error("Writer exited before opening its transaction."); })]);
  } finally {
    if (child.exitCode === null) { const exited = once(child, "exit"); child.kill(); await exited; }
  }
  assert.equal(f.reopen().list()[0].id, payload.summary.id);
});
