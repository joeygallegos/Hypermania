const { endpoint, listModels, modelInfo, inputError } = require("./inference-backend");

function createInferenceTurns({ configuration, isActive, getPdfModel = () => "", now = Date.now, limit = 50, retentionMs = 6 * 60 * 60 * 1000 }) {
  const turns = new Map();
  function prune() {
    for (const [id, turn] of turns) {
      if (!turn.pending && turn.expires <= now() && !isActive(id)) turns.delete(id);
    }
  }
  function get(id) {
    prune();
    const turn = turns.get(id);
    if (!turn || turn.pending || turn.released) throw inputError("This inference turn is no longer available. Start a new send.", 409);
    turn.expires = now() + retentionMs;
    return turn.snapshot;
  }
  async function modelSnapshot(config, model, models) {
    let info;
    try { info = await modelInfo(config.value, model, models); }
    catch (error) {
      if (config.value.backend !== "ollama") throw error;
      info = { capabilities: [], capabilitiesKnown: false };
    }
    const capabilities = Array.isArray(info.capabilities) ? info.capabilities.filter((item) => typeof item === "string") : [];
    const metadata = info.model_info;
    const contextLimit = metadata?.[`${metadata["general.architecture"]}.context_length`];
    return Object.freeze({ backend: config.value.backend, endpoint: endpoint(config.value), model,
      ...(Number.isSafeInteger(contextLimit) && contextLimit > 0 && { contextLimit }),
      capabilities: Object.freeze([...capabilities]), capabilitiesKnown: info.capabilitiesKnown !== false, revision: config.revision });
  }
  async function getDocument(id) {
    const snapshot = get(id);
    const turn = turns.get(id);
    if (turn.pdfModel === snapshot.model) return snapshot;
    // Metadata for the extraction model is requested only when PDF work is
    // needed. Ordinary chat remains independent of a missing PDF model.
    if (!turn.pdfModels.some(entry=>entry.name===turn.pdfModel)) throw inputError("The configured PDF extraction model is unavailable. Select an available model in Settings and retry.");
    turn.pdfSnapshot ||= modelSnapshot(turn.pdfConfig,turn.pdfModel,turn.pdfModels);
    return turn.pdfSnapshot;
  }
  async function create(id, model, revision) {
    prune();
    const prior = turns.get(id);
    if (prior) {
      if (prior.model !== model || prior.revision !== revision) throw inputError("This turn ID belongs to a different request.", 409);
      await prior.pending;
      return get(id);
    }
    if (turns.size >= limit) throw inputError("Too many inference turns are retained. Try again later.", 503);
    // Capture before metadata requests yield. A settings save during discovery
    // must not combine one server's model capabilities with another's endpoint.
    const config = configuration();
    if (revision !== undefined && revision !== config.revision) throw inputError("Inference settings changed. Refresh models before sending.", 409);
    // A later settings edit must not switch extractors during a reserved turn.
    const turn = { model, revision, pdfModel:getPdfModel(config.value.backend)||model, expires: now() + retentionMs };
    turns.set(id, turn);
    turn.pending = (async () => {
      const models = await listModels(config.value);
      // Model availability remains mandatory. Ollama details are optional for
      // text-only sends; retain an explicit unknown state rather than guessing.
      if (!models.some((entry) => entry.name === model)) throw inputError("The selected model is unavailable on this backend. Refresh models and choose an available model.");
      turn.snapshot = await modelSnapshot(config,model,models);
      if (turn.pdfModel !== model) {
        turn.pdfConfig=config;
        turn.pdfModels=models;
      }
    })();
    try { await turn.pending; turn.pending = null; return get(id); }
    catch (error) { turns.delete(id); throw error; }
  }
  function touch(id) { if (turns.has(id)) turns.get(id).expires = now() + retentionMs; }
  function release(id) {
    if (isActive(id)) throw inputError("The inference turn is still active.", 409);
    const turn = turns.get(id);
    // A lost creation acknowledgment still has a known client-generated ID.
    // Mark pending discovery for disposal when it settles, instead of leaking
    // that reservation for the full six-hour reconnect window.
    if (turn?.pending) turn.released = true;
    else turns.delete(id);
  }
  return { create, get, getDocument, touch, release };
}

module.exports = { createInferenceTurns };
