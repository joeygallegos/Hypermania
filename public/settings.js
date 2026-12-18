(async () => {
  await window.hypermaniaPreferences.ready;
const el = (id) => document.getElementById(id);
const preferences = window.hypermaniaPreferences;
let activeModel = "";
let activeModelInfo = null;
let pdfModels = [];
let pdfBackend = "";

function setNotice(text, isError = false) {
  const notice = el("settingsNotice");
  notice.textContent = text;
  notice.classList.toggle("warn", isError);
}

function isGptOssModel(modelName, info) {
  const family = String(info?.details?.family || "");
  return /gpt[- ]?oss/i.test(modelName) || /gpt[- ]?oss/i.test(family);
}

function supportsVision(info, modelName = "") {
  if (info?.capabilitiesKnown === false) return false;
  if (info?.backend === "llama.cpp") return info.capabilities?.includes("vision") === true;
  return (Array.isArray(info?.capabilities) && info.capabilities.includes("vision")) || /vision|vl|llava|gemma3/i.test(modelName);
}

function renderThinkOptions() {
  const select = el("thinkMode");
  const values = Array.isArray(activeModelInfo?.thinking?.values) ? activeModelInfo.thinking.values : [];
  const supported = activeModelInfo?.capabilities?.includes("thinking")
    && !(values.length === 1 && values[0] === false);
  select.disabled = !activeModel || activeModelInfo?.capabilitiesKnown === false || activeModelInfo?.backend === "llama.cpp" || !supported;
  const gptOss = isGptOssModel(activeModel, activeModelInfo);
  let options = gptOss
    ? [["auto", "Auto"], ["low", "Low"], ["medium", "Medium"], ["high", "High"]]
    : [["auto", "Auto"], ["off", "Off"], ["on", "On"]];
  // Match chat's advertised values rather than offering effort levels a
  // particular model may ignore. Older thinking models retain their fallback.
  if (values.length) {
    options = [["auto", "Auto"]];
    for (const value of values) {
      if (value === false) options.push(["off", "Off"]);
      else if (value === true) options.push(["on", "On"]);
      else if (typeof value === "string" && value.trim()) options.push([value.trim(), value.trim()]);
    }
  }
  const saved = preferences.getThinkMode();

  select.replaceChildren();
  for (const [value, label] of options) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    select.appendChild(option);
  }

  select.value = options.some(([value]) => value === saved) ? saved : (gptOss && !values.length ? "medium" : "auto");

  if (select.disabled) {
    el("thinkHint").textContent = activeModelInfo?.backend === "llama.cpp"
      ? "Thinking is controlled by llama-server. Reasoning is displayed when provided."
      : !activeModel || activeModelInfo?.capabilitiesKnown === false
        ? "Thinking support could not be verified. Refresh models to try again."
        : "This model does not report thinking controls.";
    return;
  }
  el("thinkHint").textContent = values.length
    ? "Only values reported by the selected model are offered. Auto uses its default."
    : gptOss
    ? "GPT-OSS uses Low, Medium, or High. Auto maps to Medium here."
    : "Auto lets the model decide. Off and On are best for Qwen-style models.";
}

async function fetchModelInfo(model) {
  const response = await fetch("/api/inference/model", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, verbose: false }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

let modelLoadVersion = 0;

function renderPdfModelOptions() {
  const select = el("pdfExtractionModel");
  const saved = preferences.getPdfModel(pdfBackend);
  select.replaceChildren();
  const options = [{name:"", label:"Use chat model"}, ...pdfModels.map(model=>({name:model.name,
    label: Number.isFinite(model.size) && model.size > 0 ? `${model.name} (${(model.size/1e9).toFixed(1)} GB)` : model.name}))];
  // Keep an unavailable stored selection visible so a refreshed model list
  // never silently replaces a user's explicitly configured extraction model.
  if (saved && !options.some(model=>model.name===saved)) options.push({name:saved,label:`${saved} (unavailable)`,unavailable:true});
  for (const model of options) {
    const option = document.createElement("option");
    option.value = model.name;
    option.textContent = model.label;
    option.disabled = model.unavailable === true;
    select.appendChild(option);
  }
  select.value = saved;
  select.disabled = !pdfBackend;
}

async function savePdfModel() {
  const select = el("pdfExtractionModel");
  const backend = pdfBackend;
  const model = select.value;
  if (!backend || (model && !pdfModels.some(item=>item.name===model))) return;
  select.disabled = true;
  const saved = await preferences.setPdfModel(model,backend);
  if (backend !== pdfBackend) return;
  renderPdfModelOptions();
  if (saved) setNotice("PDF extraction model saved. It applies to new requests.");
}

async function loadModels() {
  const version = ++modelLoadVersion;
  activeModel = "";
  activeModelInfo = { capabilities: [], capabilitiesKnown: false };
  pdfBackend = "";
  el("pdfExtractionModel").disabled = true;
  el("activeModel").textContent = "Loading models…";
  renderThinkOptions();
  setNotice("Refreshing models…");
  try {
    const response = await fetch("/api/inference/models", { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (version !== modelLoadVersion) return;
    const models = data.models?.map((model) => model.name) || [];
    const fallback = models.find((model) => /vision|llava|gemma3/i.test(model)) || models[0] || "";
    const saved = preferences.getModel(data.backend);
    const selectedModel = models.includes(saved) ? saved : fallback;
    const info = selectedModel ? await fetchModelInfo(selectedModel).catch(() => ({ capabilities: [], capabilitiesKnown: false })) : null;
    if (version !== modelLoadVersion) return;
    if (info?.revision !== undefined && info.revision !== data.revision) throw new Error("Connection settings changed. Reload connection and refresh models.");
    activeModel = selectedModel;
    activeModelInfo = info;
    pdfBackend = data.backend;
    pdfModels = (data.models || []).filter(model=>typeof model.name==="string" && model.name.trim());
    renderPdfModelOptions();
    const capability = activeModel ? (supportsVision(activeModelInfo, activeModel) ? "vision" : "text") : "no installed models";
    el("activeModel").textContent = activeModel ? `${data.backend === "llama.cpp" ? "llama.cpp" : "Ollama"} · ${activeModel} · ${capability}` : "No model selected";
    renderThinkOptions();
    setNotice(models.length ? "Models refreshed." : "The selected backend is running, but no models are available.");
    return models.length > 0;
  } catch (error) {
    if (version !== modelLoadVersion) return;
    activeModel = "";
    activeModelInfo = { capabilitiesKnown: false, capabilities: [] };
    pdfBackend = "";
    el("pdfExtractionModel").disabled = true;
    el("activeModel").textContent = "Could not load models";
    renderThinkOptions();
    setNotice(`Could not load models: ${error.message}`, true);
    return false;
  }
}

let inferenceConfig;
let savingConnection = false;
let connectionVersion = 0;

function renderInferenceConfig(data, replaceDraft = true) {
  inferenceConfig = data;
  if (replaceDraft) {
    el("inferenceBackend").value = data.value.backend;
    el("ollamaBase").value = data.value.ollamaBase;
    el("llamaCppBase").value = data.value.llamaCppBase;
  }
  el("saveOllamaBase").disabled = savingConnection;
  el("contextSize").disabled = data.value.backend === "llama.cpp";
  el("contextHint").textContent = data.value.backend === "llama.cpp"
    ? "Context capacity is configured when starting llama-server. This control applies only to Ollama."
    : "How much conversation and document text the model can consider. Larger values use more GPU memory.";
  el("ollamaBaseHint").textContent = `Saved backend: ${data.value.backend === "llama.cpp" ? "llama.cpp" : "Ollama"}. Changes apply to new turns and survive restarts.`;
}

async function loadOllamaConfig() {
  if (savingConnection) return false;
  const version = ++connectionVersion;
  const fields = ["inferenceBackend", "ollamaBase", "llamaCppBase"];
  const draft = fields.map((id) => el(id).value);
  try {
    const response = await fetch("/api/inference/config", { cache: "no-store", headers: { "X-Hypermania-Storage": "1" } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (version !== connectionVersion || savingConnection) return false;
    const edits = fields.map((id, index) => el(id).value === draft[index] ? null : el(id).value);
    // Reload replaces the draft present when clicked, not edits made while its
    // network request was pending. The latest saved revision still advances.
    renderInferenceConfig(data);
    fields.forEach((id, index) => { if (edits[index] !== null) el(id).value = edits[index]; });
    if (edits.some((value) => value !== null)) setNotice("Connection reloaded. Your newer edits are still unsaved.");
    return true;
  } catch {
    if (version !== connectionVersion || savingConnection) return false;
    el("ollamaBaseHint").textContent = "Could not read connection settings. Reload connection to retry.";
    return false;
  }
}

function hasUnsavedConnection() {
  return Boolean(inferenceConfig && (el("inferenceBackend").value !== inferenceConfig.value.backend
    || el("ollamaBase").value.trim() !== inferenceConfig.value.ollamaBase
    || el("llamaCppBase").value.trim() !== inferenceConfig.value.llamaCppBase));
}

async function saveOllamaConfig() {
  if (savingConnection) return;
  const button = el("saveOllamaBase");
  const value = { backend: el("inferenceBackend").value, ollamaBase: el("ollamaBase").value.trim(), llamaCppBase: el("llamaCppBase").value.trim() };
  if (!value.ollamaBase || !value.llamaCppBase) {
    setNotice("Enter a complete HTTP(S) URL for each backend.", true);
    return;
  }
  savingConnection = true;
  // Invalidate reads that began before this write. Their late responses must
  // not restore an old revision/backend after the PUT acknowledgment.
  connectionVersion++;
  button.disabled = true;
  el("reloadInferenceConfig").disabled = true;
  button.textContent = "Saving…";
  try {
    if (!inferenceConfig) throw new Error("Reload connection before saving.");
    // One revision saves the backend and both endpoints atomically. A conflict
    // preserves all editor fields; reload is an explicit separate action.
    const response = await fetch("/api/inference/config", {
      method: "PUT", headers: { "Content-Type": "application/json", "X-Hypermania-Storage": "1" },
      body: JSON.stringify({ revision: inferenceConfig.revision, mutationId: window.hypermaniaStorage.makeId(), value }),
    });
    const data = await response.json();
    if (response.status === 400) {
      // The server rejected this draft before saving. The fields can be fixed in place.
      el("ollamaBaseHint").textContent = "Your connection edits are still here.";
      setNotice(data.error || "Check the connection values and save again.", true);
      return;
    }
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    const unchanged = el("inferenceBackend").value === value.backend && el("ollamaBase").value.trim() === value.ollamaBase
      && el("llamaCppBase").value.trim() === value.llamaCppBase;
    // Keep edits typed while the save was pending instead of replacing them
    // with the acknowledged snapshot. Only the saved revision advances.
    renderInferenceConfig(data, unchanged);
    const ready = await loadModels();
    const notice = unchanged ? "Connection saved. New turns use this backend." : "Connection saved. Your newer edits are still unsaved.";
    // A durable connection save is not a successful health check. Keep model
    // discovery failure visible rather than replacing it with a success notice.
    if (ready !== undefined) setNotice(ready ? notice : `${notice} Models are unavailable; check the endpoint and refresh models.`, !ready);
  } catch (error) {
    el("ollamaBaseHint").textContent = "The change was not confirmed. Reload connection to check saved settings before retrying.";
    setNotice(`Could not save connection: ${error.message}`, true);
  } finally {
    savingConnection = false;
    el("reloadInferenceConfig").disabled = false;
    button.disabled = false;
    button.textContent = "Save connection";
  }
}

async function saveSystemInstruction() {
  const instruction = el("systemInstruction").value.trim();
  if (!await preferences.setSystemInstruction(instruction)) return;
  // The acknowledgment must not replace text typed after this save began.
  if (el("systemInstruction").value.trim() === instruction) el("systemInstruction").value = instruction;
  renderInstructionSaveState();
  setNotice(instruction
    ? "System instruction saved. It will apply to future messages."
    : "System instruction disabled for future messages.");
}

function hasUnsavedInstruction() {
  return el("systemInstruction").value.trim() !== preferences.getSystemInstruction();
}

function renderInstructionSaveState() {
  const dirty = hasUnsavedInstruction();
  el("instructionSaveState").textContent = dirty ? "Unsaved changes" : "Saved";
  el("saveSystemInstruction").disabled = !dirty;
}

const contextSelect = el("contextSize");
const savedContextSize = preferences.getContextSize();
contextSelect.value = [...contextSelect.options].some((option) => option.value === savedContextSize) ? savedContextSize : "8192";

el("systemInstruction").value = preferences.getSystemInstruction();
el("systemInstruction").addEventListener("input", renderInstructionSaveState);
window.addEventListener("beforeunload", (event) => {
  if (!hasUnsavedInstruction() && !hasUnsavedConnection()) return;
  event.preventDefault();
  event.returnValue = "";
});
el("thinkMode").addEventListener("change", () => preferences.setThinkMode(el("thinkMode").value));
el("contextSize").addEventListener("change", () => preferences.setContextSize(el("contextSize").value));
el("pdfExtractionModel").addEventListener("change", savePdfModel);
el("refreshModels").addEventListener("click", loadModels);
el("saveOllamaBase").addEventListener("click", saveOllamaConfig);
el("reloadInferenceConfig").addEventListener("click", async () => {
  if (await loadOllamaConfig()) await loadModels();
});
el("saveSystemInstruction").addEventListener("click", saveSystemInstruction);
window.addEventListener("preference-error", (event) => setNotice(event.detail, true));
el("reloadPreferences").addEventListener("click", async () => {
  if (hasUnsavedInstruction() && !window.confirm("Discard unsaved instruction edits and reload shared preferences?")) return;
  if (!await preferences.reload()) return;
  el("systemInstruction").value = preferences.getSystemInstruction();
  el("contextSize").value = preferences.getContextSize();
  renderThinkOptions();
  if (pdfBackend) renderPdfModelOptions();
  renderInstructionSaveState();
  setNotice("Shared preferences reloaded.");
});
await loadOllamaConfig();
await loadModels();
if (preferences.error) setNotice(preferences.error, true);

})();
