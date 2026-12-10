const { normalizeOllamaError } = require("./public/ollama-errors");

async function readOllamaError(response, timeoutMs = 2000) {
  if (!response.body) return "";
  let reader;
  try { reader = response.body.getReader(); } catch { return ""; }
  let timer;
  async function read() {
    const chunks = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 64 * 1024) return "";
      chunks.push(Buffer.from(value));
    }
    try { return normalizeOllamaError(JSON.parse(Buffer.concat(chunks).toString("utf8"))?.error); }
    catch { return ""; }
  }
  try {
    // An upstream failure must not hang on an unfinished error body. Arbitrary
    // HTML/proxy bodies and unrelated JSON fields never become user details.
    return await Promise.race([read(), new Promise((resolve) => { timer = setTimeout(() => resolve(""), timeoutMs); })]);
  } catch { return ""; }
  finally {
    clearTimeout(timer);
    reader.cancel().then(() => reader.releaseLock()).catch(() => {});
  }
}
module.exports = { readOllamaError };
