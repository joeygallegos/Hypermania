(function exposeOllamaErrors(root, factory) {
  const helpers = factory();
  if (typeof module === "object" && module.exports) module.exports = helpers;
  else root.hypermaniaOllamaErrors = helpers;
}(typeof globalThis === "object" ? globalThis : this, () => {
  function normalizeOllamaError(value) {
    if (typeof value !== "string") return "";
    const text = value.replace(/\r\n?/g, "\n")
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "").trim();
    const suffix = "\n[Details truncated]";
    return text.length <= 2000 ? text : text.slice(0, 2000 - suffix.length) + suffix;
  }
  function isOllamaContextOverflow(status, message) {
    // Match Ollama's diagnostic without treating arbitrary upstream text as recovery guidance.
    return status === 400 && /^request \(\d+ tokens\) exceeds the available context size \(\d+ tokens\)(?:, try increasing it)?$/i
      .test(normalizeOllamaError(message));
  }
  return { normalizeOllamaError, isOllamaContextOverflow };
}));
