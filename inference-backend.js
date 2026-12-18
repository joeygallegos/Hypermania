const { Readable } = require("node:stream");

function inputError(message, statusCode = 400) {
  return Object.assign(new Error(message), { code: "INFERENCE_INPUT", statusCode });
}

function endpoint(config) {
  return config.backend === "llama.cpp" ? config.llamaCppBase : config.ollamaBase;
}

async function metadata(config, route, payload) {
  // Metadata has a short deadline independent of unlimited generation. Never
  // follow redirects to a destination outside the configured inference server.
  try {
    const response = await fetch(new URL(route, endpoint(config)), {
      method: payload ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(15000),
      headers: payload ? { "Content-Type": "application/json" } : {},
      body: payload ? JSON.stringify(payload) : undefined,
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error("upstream"); }
    const chunks = [];
    let size = 0;
    for await (const bytes of response.body) {
      size += bytes.byteLength;
      if (size > 2 * 1024 * 1024) throw new Error("oversized");
      chunks.push(Buffer.from(bytes));
    }
    const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("invalid_metadata");
    return result;
  } catch {
    // Upstream bodies and transport errors may contain private paths or data.
    throw inputError("Could not read inference models or capabilities. Check the configured backend and retry.", 502);
  }
}

async function listModels(config) {
  const result = await metadata(config, config.backend === "llama.cpp" ? "/v1/models" : "/api/tags");
  const models = config.backend === "llama.cpp" ? result.data : result.models;
  if (!Array.isArray(models)) throw inputError("The inference server returned an invalid model list.", 502);
  const nameKey = config.backend === "llama.cpp" ? "id" : "name";
  return models.filter((model) => typeof model?.[nameKey] === "string" && model[nameKey].trim())
    .map((model) => ({ ...model, name: config.backend === "llama.cpp" ? model.id : model.name }));
}

async function modelInfo(config, model, models) {
  // Ollama's show endpoint resolves the requested model itself. UI capability
  // annotations need no repeated tags request; turn creation supplies a fresh
  // validated model list separately so generation still rejects missing models.
  if (config.backend !== "llama.cpp" && !models) return metadata(config, "/api/show", { model, verbose: false });
  models ||= await listModels(config);
  const selected = models.find((entry) => entry.name === model);
  if (!selected) throw inputError("The selected model is unavailable on this backend. Refresh models and choose an available model.");
  if (config.backend !== "llama.cpp") return metadata(config, "/api/show", { model, verbose: false });
  // Current llama-server advertises image inputs in architecture. Older direct
  // servers expose modalities in /props; never infer vision from a model name.
  const inputs = selected.architecture?.input_modalities;
  let vision = Array.isArray(inputs) && inputs.includes("image");
  if (!selected.architecture && models.length === 1) {
    try { vision = (await metadata(config, "/props")).modalities?.vision === true; }
    catch { /* Unknown capabilities must remain text-only. */ }
  }
  return { backend: "llama.cpp", capabilities: vision ? ["completion", "vision"] : ["completion"],
    contextConfiguration: "server" };
}

function llamaRequest(payload, snapshot) {
  if (payload.model !== snapshot.model) throw inputError("The model differs from the active turn. Start a new turn to change models.");
  if (!Array.isArray(payload.messages) || !payload.messages.length) throw inputError("Chat messages are required.");
  const messages = payload.messages.map((message) => {
    if (!message || !["system", "user", "assistant"].includes(message.role) || typeof message.content !== "string") {
      throw inputError("Invalid chat message.");
    }
    if (message.images !== undefined && (!Array.isArray(message.images) || message.role !== "user")) throw inputError("Invalid image input.");
    const images = message.images || [];
    if (images.length && !snapshot.capabilities.includes("vision")) throw inputError("This model does not support image input on the selected backend.");
    // Only inline image bytes are accepted. URLs and filesystem paths would let
    // an upstream multimodal server read resources outside the user's upload.
    const parts = images.map((image) => {
      if (typeof image !== "string" || !image || image.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(image)) {
        throw inputError("Images must contain base64-encoded upload data.");
      }
      const header = Buffer.from(image.slice(0, 32), "base64");
      const type = header.subarray(0, 4).equals(Buffer.from([137, 80, 78, 71])) ? "png"
        : header[0] === 255 && header[1] === 216 ? "jpeg"
          : header.toString("ascii", 0, 3) === "GIF" ? "gif"
            : header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WEBP" ? "webp" : null;
      if (!type) throw inputError("Unsupported image format. Use PNG, JPEG, GIF, or WebP.");
      return { type: "image_url", image_url: { url: `data:image/${type};base64,${image}` } };
    });
    return { role: message.role, content: parts.length ? [{ type: "text", text: message.content }, ...parts] : message.content };
  });
  const body = { model: snapshot.model, messages, stream: true, stream_options: { include_usage: true } };
  // num_ctx is intentionally absent: llama-server owns its context allocation.
  // Only supported sampling/output controls cross this protocol boundary.
  for (const key of ["temperature", "top_p", "top_k", "seed"]) {
    if (payload.options?.[key] !== undefined) {
      if (!Number.isFinite(payload.options[key])) throw inputError("Invalid sampling option.");
      body[key] = payload.options[key];
    }
  }
  if (payload.options?.num_predict !== undefined) {
    if (!Number.isSafeInteger(payload.options.num_predict) || payload.options.num_predict < 1) throw inputError("Output limit must be a positive integer.");
    body.max_tokens = payload.options.num_predict;
  }
  if (payload.think === false) body.reasoning_effort = "none";
  else if (payload.think !== undefined && payload.think !== true) throw inputError("Named thinking levels are not advertised by this llama.cpp adapter.");
  return body;
}

class SseParser {
  constructor() { this.buffer = ""; this.data = []; this.size = 0; }
  feed(text, final = false) {
    this.buffer += text;
    const events = [];
    for (;;) {
      const index = this.buffer.search(/[\r\n]/);
      if (index < 0 || (!final && this.buffer[index] === "\r" && index === this.buffer.length - 1)) break;
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + (this.buffer.slice(index, index + 2) === "\r\n" ? 2 : 1));
      if (!line) {
        if (this.data.length) events.push(this.data.join("\n"));
        this.data = []; this.size = 0;
      } else if (line.startsWith("data:")) {
        const data = line.slice(5).replace(/^ /, "");
        this.data.push(data);
      }
      // Count field overhead too: an endless event with empty data fields or
      // comments must not retain an unbounded array before its blank separator.
      this.size += line.length + 1;
      if (this.size > 256 * 1024) throw new Error("event_limit");
    }
    if (this.buffer.length > 256 * 1024) throw new Error("line_limit");
    return events;
  }
}

async function* llamaRecords(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const parser = new SseParser();
  let finishReason;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      for (const event of parser.feed(done ? decoder.decode() : decoder.decode(value, { stream: true }), done)) {
        if (event === "[DONE]") {
          // EOF or a finish chunk alone can be a broken connection. Publish the
          // durable completion only after both protocol terminal signals agree.
          if (!finishReason) throw new Error("missing_finish");
          // Extraction must distinguish a normal completion from a token
          // cutoff, even when the truncated output happens to be valid JSON.
          yield Buffer.from(JSON.stringify({ done: true, ...(finishReason === "length" && { done_reason: "length" }) }) + "\n");
          return;
        }
        const record = JSON.parse(event);
        if (record?.error) throw new Error("upstream_error");
        if (!Array.isArray(record?.choices)) throw new Error("invalid_choices");
        if (!record.choices.length) {
          if (!record.usage) throw new Error("invalid_usage");
          continue;
        }
        if (record.choices.length !== 1) throw new Error("multiple_choices");
        const choice = record.choices[0];
        const delta = choice.delta;
        if (finishReason || !delta || typeof delta !== "object" || Array.isArray(delta) || delta.tool_calls || delta.function_call
          || (choice.index !== undefined && choice.index !== 0)
          || (delta.role !== undefined && delta.role !== "assistant")) throw new Error("invalid_delta");
        for (const field of ["content", "reasoning_content"]) {
          if (delta[field] !== undefined && delta[field] !== null && typeof delta[field] !== "string") throw new Error("invalid_content");
        }
        if (choice.finish_reason != null) {
          if (!["stop", "length"].includes(choice.finish_reason)) throw new Error("unsupported_finish");
          finishReason = choice.finish_reason;
        }
        yield Buffer.from(JSON.stringify({ message: { role: "assistant", content: delta.content || "", thinking: delta.reasoning_content || "" }, done: false }) + "\n");
      }
      if (done) break;
    }
    throw new Error("truncated_stream");
  } catch {
    // Do not echo SSE JSON, parse errors, or model text into lifecycle logs.
    throw Object.assign(new Error("llama.cpp returned a malformed or incomplete response stream."), { code: "LLAMA_STREAM_ERROR" });
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function requestChat(snapshot, payload, signal, transport) {
  const llama = snapshot.backend === "llama.cpp";
  if (!llama && snapshot.capabilitiesKnown === false) {
    // Optional metadata failure may permit text, but must never invent image or
    // thinking support from a filename or stale browser capability information.
    if (payload.messages?.some((message) => message.images?.length)) {
      throw inputError("Image support could not be verified. Refresh model capabilities before sending images.");
    }
    payload = { ...payload };
    delete payload.think;
  }
  const body = Buffer.from(JSON.stringify(llama ? llamaRequest(payload, snapshot) : payload));
  const response = await transport(llama ? "/v1/chat/completions" : "/api/chat", body, signal, snapshot.endpoint);
  if (!llama || !response.ok || !response.body) return response;
  if (response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "text/event-stream") {
    await response.body.cancel();
    throw Object.assign(new Error("llama.cpp did not return an SSE stream."), { code: "LLAMA_STREAM_ERROR" });
  }
  // The job still owns the original transport's AbortSignal. Stop interrupts a
  // pending upstream read as well as the converted NDJSON stream's consumer.
  return { ...response, body: Readable.toWeb(Readable.from(llamaRecords(response.body))) };
}

module.exports = { endpoint, listModels, modelInfo, llamaRequest, llamaRecords, requestChat, inputError };
