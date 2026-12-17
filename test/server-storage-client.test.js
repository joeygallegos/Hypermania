const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { randomUUID, createHash } = require("node:crypto");
const { openStorage } = require("../storage");
const source = fs.readFileSync(path.join(__dirname, "../public/server-storage.js"), "utf8");

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "hypermania-client-"));
  const filename = path.join(directory, "test.sqlite");
  let store = openStorage(filename);
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  let uploads = 0;
  let downloads = 0;
  let loseAck = false;
  let loseRead = false;
  function page() {
    const window = {};
    vm.runInNewContext(source, { window, crypto: { randomUUID }, AbortController, setTimeout, clearTimeout,
      fetch: async (url, options) => {
        const parts = url.slice("/api/storage/".length).split("/");
        const payload = options.body ? JSON.parse(options.body) : undefined;
        let result;
        try {
          if (parts[0] === "chunks") {
            if (options.method === "PUT") { uploads++; result = store.putChunk(parts[1], parts[2], Number(parts[3]), payload.content); }
            else { downloads++; result = store.getChunk(parts[1], parts[2], Number(parts[3])); }
          } else if (parts[0] === "conversations") {
            if (options.method === "PUT") result = store.saveConversation(parts[1], payload);
            else {
              if (loseRead) { loseRead = false; throw new Error("Lost read"); }
              result = store.getConversation(parts[1]);
            }
          } else if (parts[0] === "hash") result = { hash: createHash("sha256").update(payload.content).digest("hex") };
          else if (parts.join("/") === "import/check") result = { skipped: store.checkImport(payload.source, payload.fingerprint) };
        } catch (error) {
          if (!error.status) throw error;
          return { ok: false, status: error.status, json: async () => ({ error: error.message }) };
        }
        if (loseAck && parts[0] === "conversations" && options.method === "PUT") { loseAck = false; throw new Error("Lost acknowledgment"); }
        return { ok: true, json: async () => structuredClone(result) };
      },
    });
    return window.hypermaniaStorage;
  }
  return { get store() { return store; }, page, uploads: () => uploads, downloads: () => downloads,
    loseAck: () => { loseAck = true; }, loseRead: () => { loseRead = true; },
    reopen: () => { store.close(); store = openStorage(filename); }, };
}
function summary(id = randomUUID()) {
  return { id, threadId: randomUUID(), title: "Synthetic", model: "model", revision: 0,
    createdAt: "2026-10-29T00:00:00.000Z", updatedAt: "2026-10-29T00:00:00.000Z" };
}

test("browser client round-trips images and PDFs, and text updates do not re-upload images", async (t) => {
  const f = fixture(t);
  const page = f.page();
  const first = summary();
  const history = [{ role: "user", content: "Question", images: ["AAAA"], documentIds: ["pdf"] }, { role: "assistant", content: "Answer", model: "model" }];
  const documents = [{ id: "pdf", name: "Synthetic.pdf", pages: [{ number: 1, text: "Native text", image: "B".repeat(6 * 1024 * 1024) }] }];
  const saved = await page.saveConversation(first, history, documents);
  const count = f.uploads();
  history.push({ role: "user", content: "Follow-up" });
  const next = await page.saveConversation(saved, history, documents);
  assert.equal(f.uploads(), count);
  const otherBrowser = f.page();
  const loaded = await otherBrowser.loadConversation(first.id);
  assert.equal(JSON.stringify(loaded.history), JSON.stringify(history));
  assert.equal(JSON.stringify(loaded.documents), JSON.stringify(documents));
  await otherBrowser.saveConversation(next, history, documents);
  assert.equal(f.uploads(), count, "loaded image references remain reusable");
});

test("lost save acknowledgment retries the same mutation without another conversation version", async (t) => {
  const f = fixture(t);
  const page = f.page();
  const first = summary();
  const history = [{ role: "user", content: "One" }];
  f.loseAck();
  await assert.rejects(page.saveConversation(first, history, []), /retry saving/);
  const saved = await page.saveConversation(first, history, []);
  assert.equal(saved.revision, 1);
  assert.equal(f.store.list().length, 1);
});

test("a lost answer save acknowledgment preserves the request UUID across browser recovery", async (t) => {
  const f = fixture(t);
  const first = summary();
  const page = f.page();
  const prompt = { role: "user", content: "Question" };
  const history = [prompt, { role: "assistant", content: "Answer" }];
  const savedPrompt = await page.saveConversation(first, [prompt], []);
  const requestId = randomUUID();
  let frozen;
  f.loseAck();
  await assert.rejects(page.saveConversation(savedPrompt, history, [], undefined, {
    checkpoint: (payload) => { frozen = payload; },
  }, requestId), /retry saving/);
  assert.equal(frozen.answerRequestId, requestId);
  assert.deepEqual(f.store.getAnswerReceipts([{ requestId, conversationId: first.id }]), [2]);
  const recovered = await f.page().saveConversation(savedPrompt, history, [], undefined, { payload: frozen });
  assert.equal(recovered.revision, 2);
  assert.equal(f.store.list().length, 1);
});

test("reload before the save checkpoint reuses committed direct images and PDF pages without downloading them", async (t) => {
  const f = fixture(t);
  const original = summary();
  const history = [{ role: "user", content: "First", images: ["AAAA"], documentIds: ["pdf"] }];
  const documents = [{ id: "pdf", name: "Synthetic.pdf", pages: [{ number: 1, text: "Source", image: "BBBB" }] }];
  const saved = await f.page().saveConversation(original, history, documents);
  const originalRecord = f.store.getConversation(original.id);
  const uploadCount = f.uploads();
  const reopened = f.page();

  history.push({ role: "user", content: "Text-only follow-up" });
  const followUp = await reopened.saveConversation(saved, history, documents, undefined, { resumed: true });
  assert.equal(f.uploads(), uploadCount);
  assert.equal(f.downloads(), 0);

  // A fresh tab with a newly attached image still reuses the older PDF page.
  history.push({ role: "user", content: "Image follow-up", images: ["CCCC"] });
  await f.page().saveConversation(followUp, history, documents, undefined, { resumed: true });
  const withNewImage = f.store.getConversation(original.id);
  assert.equal(withNewImage.history[0].images[0], originalRecord.history[0].images[0]);
  assert.equal(withNewImage.documents[0].pages[0].image, originalRecord.documents[0].pages[0].image);
  assert.equal(f.uploads(), uploadCount + 1);
  assert.equal(f.downloads(), 0);
});

test("replaying a lost acknowledgment seeds the attachment cache for the next save", async (t) => {
  const f = fixture(t);
  const original = summary();
  const history = [{ role: "user", content: "First", images: ["AAAA"], documentIds: ["pdf"] }];
  const documents = [{ id: "pdf", name: "Synthetic.pdf", pages: [{ number: 1, text: "Source", image: "BBBB" }] }];
  let payload;
  f.loseAck();
  await assert.rejects(f.page().saveConversation(original, history, documents, undefined, {
    checkpoint(body) { payload = body; },
  }), /retry saving/);

  const reopened = f.page();
  f.loseRead();
  // An acknowledged PUT with unavailable revision metadata remains retryable
  // using the exact body. It must never create a second version.
  await assert.rejects(reopened.saveConversation(original, history, documents, undefined, { payload }),
    (error) => !error.status && /retry saving/.test(error.message));
  const recovered = await reopened.saveConversation(original, history, documents, undefined, { payload });
  assert.equal(recovered.revision, 1);
  const uploadCount = f.uploads();
  history.push({ role: "user", content: "Text-only follow-up" });
  assert.equal((await reopened.saveConversation(recovered, history, documents)).revision, 2);
  assert.equal(f.uploads(), uploadCount);
  assert.equal(f.downloads(), 0);
});

for (const change of ["deleted", "advanced"]) {
  test(`a save replay reports a historical receipt when another tab has ${change} the chat`, async (t) => {
    const f = fixture(t);
    const original = summary();
    const history = [{ role: "user", content: "First" }];
    let payload;
    f.loseAck();
    await assert.rejects(f.page().saveConversation(original, history, [], undefined, {
      checkpoint(body) { payload = body; },
    }), /retry saving/);
    const saved = f.store.getConversation(original.id).summary;
    let current = null;
    if (change === "deleted") f.store.deleteConversation(original.id, { revision: saved.revision, mutationId: randomUUID() });
    else current = await f.page().saveConversation(saved, [...history, { role: "user", content: "Another tab" }], []);

    await assert.rejects(f.page().saveConversation(original, history, [], undefined, { payload }),
      (error) => {
        assert.equal(error.status, 409);
        assert.deepEqual(structuredClone(error.recoveryConflict.summary), current);
        return true;
      });
    assert.equal(f.store.list().length, current ? 1 : 0);
    // With no acknowledged receipt, a stale base is an unsaved conflict.
    await assert.rejects(f.page().saveConversation(saved,
      [...history, { role: "user", content: "New attachment", images: ["AAAA"] }], [], undefined, { resumed: true }),
    (error) => error.status === 409 && !error.recoveryConflict);
    assert.equal(f.uploads(), 0);
  });
}

test("chat import retries skip originals even after server deletion, and divergent originals conflict", async (t) => {
  const f = fixture(t);
  const first = summary("legacy-mapped");
  const history = [{ role: "user", content: "Original", images: ["AAAA"] }];
  await f.page().saveConversation(first, history, [], "chat:legacy");
  const count = f.uploads();
  assert.equal((await f.page().saveConversation(first, history, [], "chat:legacy")).imported, "skipped");
  assert.equal(f.uploads(), count);
  await assert.rejects(f.page().saveConversation(first, [{ ...history[0], content: "Changed" }], [], "chat:legacy"), /differs/);
  f.store.deleteConversation(first.id, { revision: 1, mutationId: randomUUID() });
  assert.equal((await f.page().saveConversation(first, history, [], "chat:legacy")).imported, "skipped");
  assert.equal(f.store.list().length, 0);
});

test("one maximum-render-size synthetic PDF survives bounded chunk storage without inference", async (t) => {
  const f = fixture(t);
  const first = summary();
  const image = Buffer.alloc(40 * 1024 * 1024).toString("base64");
  const documents = [{ id: "pdf", name: "Synthetic.pdf", pages: [{ number: 1, text: "Synthetic", image }] }];
  await f.page().saveConversation(first, [{ role: "user", content: "Q", documentIds: ["pdf"] }], documents);
  assert.equal(f.uploads(), Math.ceil(image.length / (4 * 1024 * 1024)));
  assert.equal(f.store.list()[0].title, "Synthetic");
  const start = performance.now();
  f.reopen();
  t.diagnostic(`Synthetic 40 MiB rendered image: database reopen/integrity check ${Math.round(performance.now() - start)} ms on this host.`);
  const reopened = await f.page().loadConversation(first.id);
  assert.equal(reopened.documents[0].pages[0].image.length, image.length);
  assert.equal(reopened.documents[0].pages[0].image, image);
});

test("storage request timeout remains active while a response body is stalled", async () => {
  const window = {};
  let expire;
  let cleared = false;
  vm.runInNewContext(source, { window, crypto: { randomUUID }, AbortController,
    setTimeout: (callback) => { expire = callback; return 1; }, clearTimeout: () => { cleared = true; },
    fetch: async (_url, options) => ({ ok: true, json: () => new Promise((_resolve, reject) => {
      if (options.signal.aborted) reject(new Error("aborted"));
      else options.signal.addEventListener("abort", () => reject(new Error("aborted")));
    }) }),
  });
  const pending = window.hypermaniaStorage.request("preferences");
  await Promise.resolve();
  assert.equal(cleared, false);
  expire();
  await assert.rejects(pending, /retry saving/);
  assert.equal(cleared, true);
});
