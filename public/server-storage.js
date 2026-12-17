(() => {
  const CHUNK_CHARS = 4 * 1024 * 1024;
  const MAX_BLOB_CHARS = 64 * 1024 * 1024;
  function makeId() {
    return typeof crypto.randomUUID === "function" ? crypto.randomUUID()
      : "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (letter) => {
        const random = Math.floor(Math.random() * 16);
        return (letter === "x" ? random : (random & 3) | 8).toString(16);
      });
  }
  async function request(route, method = "GET", body, trace = {}) {
    let response;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 60000);
    try {
      response = await fetch(`/api/storage/${route}`, { method, cache: "no-store",
        signal: controller.signal,
        headers: { "Content-Type": "application/json", "X-Hypermania-Storage": "1", ...trace },
        body: body === undefined ? undefined : JSON.stringify(body) });
      const result = await response.json();
      if (!response.ok) {
        const error = new Error(result.error || "Server storage could not complete the request.");
        error.status = response.status;
        throw error;
      }
      return result;
    } catch (error) {
      if (error.status) throw error;
      throw new Error("Could not reach server storage. Your work is still in this page; retry saving.");
    } finally { clearTimeout(timeout); }
  }
  // Caches are page-local only. The browser is never a second durable store.
  const blobCache = new Map();
  const pendingSaves = new Map();
  let cachedOwner = null;
  function useOwner(owner) {
    if (cachedOwner === owner) return;
    // Retain only the current chat's image strings; browsing large histories
    // must not keep every previously opened conversation alive in mobile RAM.
    blobCache.clear();
    pendingSaves.clear();
    cachedOwner = owner;
  }
  async function mapAttachments(history, documents, transform, savedContext) {
    const messages = [];
    for (const [messageIndex, message] of history.entries()) {
      const next = { ...message };
      if (message.images) {
        next.images = [];
        for (const [imageIndex, image] of message.images.entries()) {
          next.images.push(await transform(image, `message:${messageIndex}:${imageIndex}`,
            savedContext?.history[messageIndex]?.images?.[imageIndex]));
        }
      }
      messages.push(next);
    }
    const savedDocuments = [];
    for (const [documentIndex, document] of documents.entries()) {
      const pages = [];
      for (const [pageIndex, page] of document.pages.entries()) {
        pages.push({ ...page, image: await transform(page.image, `document:${documentIndex}:${pageIndex}`,
          savedContext?.documents[documentIndex]?.pages[pageIndex]?.image) });
      }
      savedDocuments.push({ ...document, pages });
    }
    return { history: messages, documents: savedDocuments };
  }
  async function cacheSavedAttachments(owner, history, documents, record) {
    useOwner(owner);
    await mapAttachments(history, documents, (content, position, id) => {
      if (id && content && record.blobLengths[id] === content.length) {
        blobCache.set(`${owner}:${position}`, { id, content, hashes: [] });
      }
    }, record);
  }
  async function prepare(owner, history, documents, imported = false, trace) {
    useOwner(owner);
    let sequence = 0;
    const lengths = {};
    const digests = {};
    const uploads = [];
    async function upload(content, position) {
      if (!content) return "";
      if (content.length > MAX_BLOB_CHARS) throw new Error("An attachment exceeds the 64 MiB encoded image limit. No data was truncated.");
      // User images and PDF pages have separate positions. Appending an image
      // to the next message must not invalidate the existing PDF references.
      const key = `${owner}:${position}`;
      let cached = blobCache.get(key);
      if (imported || !cached || cached.content !== content) {
        const id = imported ? `import-${++sequence}` : makeId();
        const hashes = [];
        for (let offset = 0, part = 0; offset < content.length; offset += CHUNK_CHARS, part++) {
          const chunk = content.slice(offset, offset + CHUNK_CHARS);
          // Imports fingerprint originals before writing so an already imported
          // record stays skipped even when its server copy has since been deleted.
          const result = imported ? await request("hash", "POST", { content: chunk })
            : await request(`chunks/${owner}/${id}/${part}`, "PUT", { content: chunk }, trace);
          if (imported) uploads.push({ id, part, content: chunk });
          hashes.push(result.hash);
        }
        cached = { id, content, hashes };
        blobCache.set(key, cached);
      }
      lengths[cached.id] = content.length;
      digests[cached.id] = cached.hashes;
      return cached.id;
    }
    const context = await mapAttachments(history, documents, upload);
    return { ...context, blobLengths: lengths, digests, uploads };
  }
  async function loadConversation(id) {
    useOwner(id);
    const record = await request(`conversations/${id}`);
    async function download(blob, position) {
      if (!blob) return "";
      const key = `${id}:${position}`;
      const length = record.blobLengths[blob];
      const cached = blobCache.get(key);
      if (cached?.id === blob) return cached.content;
      const chunks = [];
      for (let part = 0; part < Math.ceil(length / CHUNK_CHARS); part++) {
        chunks.push((await request(`chunks/${id}/${blob}/${part}`)).content);
      }
      const content = chunks.join("");
      if (content.length !== length) throw new Error("This saved attachment is incomplete.");
      blobCache.set(key, { id: blob, content, hashes: [] });
      return content;
    }
    const context = await mapAttachments(record.history, record.documents, download);
    return { ...record, ...context };
  }
  async function checkRecoveredRevision(id, revision, receipt = false) {
    let current;
    try { current = await request(`conversations/${id}`); }
    catch (error) { if (error.status !== 404) throw error; }
    if (current?.summary.revision === revision) return current;

    const error = Object.assign(new Error(current
      ? "This chat changed in another browser. Copy the response before reloading."
      : "This chat was deleted in another browser. Copy the response before reloading."), { status: 409 });
    // A receipt acknowledges a past commit. Its summary is only authoritative
    // if the conversation still exists at the same revision.
    if (receipt) error.recoveryConflict = { summary: current?.summary ?? null };
    throw error;
  }
  async function saveConversation(summary, history, documents, importSource, recovery, answerRequestId, requestId = answerRequestId) {
    const trace = requestId ? { "X-Hypermania-Request-Id": requestId,
      ...(summary.threadId ? { "X-Hypermania-Thread-Id": summary.threadId } : {}) } : {};
    if (recovery?.payload) {
      // Returning the original receipt requires the exact body even when the
      // previous page lost its acknowledgment after the server committed.
      useOwner(summary.id);
      const result = await request(`conversations/${summary.id}`, "PUT", recovery.payload, trace);
      const current = await checkRecoveredRevision(summary.id, result.revision, true);
      await cacheSavedAttachments(summary.id, history, documents, current);
      pendingSaves.delete(summary.id);
      return current.summary;
    }
    // The reload checkpoint contains the original, append-only context. Only
    // its matching base revision can supply attachment IDs for that context.
    if (recovery?.resumed && summary.revision > 0 && cachedOwner !== summary.id) {
      const base = await checkRecoveredRevision(summary.id, summary.revision);
      // Seed every committed reference before attempting any new uploads. If
      // an upload fails, a same-page retry can still reuse all existing IDs.
      await cacheSavedAttachments(summary.id, history, documents, base);
    }
    const prepared = await prepare(summary.id, history, documents, Boolean(importSource), trace);
    const { digests, uploads, ...context } = prepared;
    const payload = { summary, revision: summary.revision || 0, schemaVersion: 2, ...context };
    if (answerRequestId) payload.answerRequestId = answerRequestId;
    if (importSource) {
      payload.importSource = importSource;
      payload.importFingerprint = (await request("hash", "POST", {
        content: JSON.stringify({ summary, ...context, digests }),
      })).hash;
      const existing = await request("import/check", "POST", { source: importSource, fingerprint: payload.importFingerprint });
      if (existing.skipped) return { id: summary.id, imported: "skipped" };
      for (const upload of uploads) await request(`chunks/${summary.id}/${upload.id}/${upload.part}`, "PUT", { content: upload.content });
    }
    const serialized = JSON.stringify(payload);
    let pending = pendingSaves.get(summary.id);
    if (!pending || pending.serialized !== serialized) {
      pending = { serialized, payload: { ...payload, mutationId: makeId() } };
      pendingSaves.set(summary.id, pending);
    }
    await recovery?.checkpoint?.(pending.payload);
    const result = await request(`conversations/${summary.id}`, "PUT", pending.payload, trace);
    pendingSaves.delete(summary.id);
    return result;
  }
  window.hypermaniaStorage = { request, makeId, loadConversation, saveConversation };
})();
