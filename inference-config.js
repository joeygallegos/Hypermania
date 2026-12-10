// Inference connection settings have their own revision, independent of response
// preferences, so endpoint edits cannot overwrite an instruction or thinking mode.
function normalizeBase(value) {
  if (typeof value !== "string" || value.length > 2048) throw new Error("Invalid inference endpoint.");
  let url;
  try { url = new URL(value); }
  catch { throw new Error("Inference endpoints must be complete HTTP(S) URLs."); }
  if (!url.hostname || !["http:", "https:"].includes(url.protocol)
    || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Inference endpoints must be HTTP(S) base URLs without credentials, paths, queries, or fragments.");
  }
  return url.origin;
}

function normalizeConfig(value) {
  const keys = ["backend", "ollamaBase", "llamaCppBase"];
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).length !== keys.length || !keys.every((key) => Object.hasOwn(value, key))) {
    throw new Error("Provide backend, ollamaBase, and llamaCppBase.");
  }
  if (!["ollama", "llama.cpp"].includes(value.backend)) throw new Error("Backend must be Ollama or llama.cpp.");
  return { backend: value.backend, ollamaBase: normalizeBase(value.ollamaBase), llamaCppBase: normalizeBase(value.llamaCppBase) };
}

function environmentConfig(env = process.env) {
  return normalizeConfig({ backend: "ollama", ollamaBase: env.OLLAMA_BASE || "http://127.0.0.1:11434",
    llamaCppBase: env.LLAMA_CPP_BASE || "http://127.0.0.1:8080" });
}

module.exports = { normalizeConfig, environmentConfig };
