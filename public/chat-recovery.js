(() => {
  const pointerKey = "hypermania.activeChat.v1";
  const maxAge = 7 * 24 * 60 * 60 * 1000;

  async function useRecords(mode, operation) {
    const database = await new Promise((resolve, reject) => {
      const request = indexedDB.open("hypermania-chat-recovery", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("checkpoints").createIndex("expiresAt", "expiresAt");
      request.onsuccess = () => resolve(request.result);
      request.onerror = request.onblocked = () => reject(new Error("Chat recovery storage is unavailable."));
    });
    try {
      const transaction = database.transaction("checkpoints", mode);
      const done = new Promise((resolve, reject) => {
        transaction.oncomplete = resolve;
        transaction.onabort = () => reject(transaction.error);
      });
      // Queue every request synchronously while the transaction is open.
      const result = operation(transaction.objectStore("checkpoints"));
      await done;
      return result();
    } finally {
      database.close();
    }
  }

  async function put(id, piece, value) {
    await useRecords("readwrite", (store) => {
      store.put({ value, expiresAt: Date.now() + maxAge }, [id, piece]);
      return () => {};
    });
  }

  function pruneExpired() {
    return useRecords("readwrite", (store) => {
      const expired = store.index("expiresAt").openCursor(IDBKeyRange.upperBound(Date.now()));
      expired.onsuccess = () => {
        const cursor = expired.result;
        if (cursor) { cursor.delete(); cursor.continue(); }
      };
      return () => {};
    });
  }

  function point(pointer) {
    // Only the small per-tab pointer goes in sessionStorage. IndexedDB can
    // retain File objects and larger document context across a page reload.
    sessionStorage.setItem(pointerKey, JSON.stringify(pointer));
  }

  async function load() {
    const pointer = JSON.parse(sessionStorage.getItem(pointerKey));
    // Tabs that close mid-turn may leave records behind. Clean them up when
    // the origin is next opened, including when no tab pointer survives.
    await pruneExpired();
    if (!pointer?.id || !pointer.jobId) return null;
    const checkpoint = await useRecords("readonly", (store) => {
      const pieces = ["turn", "thinking", "answer", "save"].map((name) => [name, store.get([pointer.id, name])]);
      return () => Object.fromEntries(pieces.map(([name, request]) => [name, request.result?.value]));
    });
    if (checkpoint.turn) return { ...checkpoint, pointer };
    clear(pointer.id);
    return null;
  }

  function clear(id) {
    try { sessionStorage.removeItem(pointerKey); } catch { /* Storage can be disabled while the tab is open. */ }
    // Removing the pointer synchronously prevents a reload from reopening a
    // completed turn while IndexedDB cleanup is still settling.
    return useRecords("readwrite", (store) => {
      for (const name of ["turn", "thinking", "answer", "save"]) store.delete([id, name]);
      return () => {};
    }).catch(() => {});
  }

  window.hypermaniaChatRecovery = { put, point, load, clear };
})();
