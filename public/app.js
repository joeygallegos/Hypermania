(async () => {
  await window.hypermaniaPreferences.ready;
const state = {
  threadId: makeConversationId(),
  activeRequestId: null,
  history: [],
  lastChatRequest: null,
  documents: [],
  conversations: [],
  activeConversation: null,
  preferredConversationModel: "",
  historyAvailable: true,
  storageLoading: false,
  images: [],
  pdfs: [],
  models: [],
  modelReady: false,
  composerExpanded: false,
  followOutput: true,
  modelInfo: new Map(),
  modelInfoErrors: new Set(),
  modelInfoLoading: new Set(),
  contextSize: Number.parseInt(window.hypermaniaPreferences.getContextSize(), 10) || 8192,
  thinkMode: window.hypermaniaPreferences.getThinkMode(),
  assistantPre: null,
  assistantPendingBubble: null,
  assistantWait: null,
  assistantWaitLabel: null,
  sendLabel: "",
  generationTimer: null,
  generationActive: false,
  generationLastChunkAt: 0,
  generationPingFailures: 0,
  generationSession: null,
  requestInProgress: false,
  activeJobId: null,
  activeKeepWorking: true,
  activeSystemInstruction: null,
  activeInference: null,
  inferenceRevision: undefined,
  stopRequested: false,
  wakeChatPoll: null,
  responseNoticeIsProgress: false,
  settingsPending: false,
  pendingConversationSummary: null,
  pendingAnswerRequestId: null,
  failedSubmission: null,
  resumedConversationSave: false,
};

const el = (id) => document.getElementById(id);
const {
  conversationTitle,
  historyHasImages,
  isValidConversationSummary,
  isValidHistoryMessage,
  isValidDocumentAnalysisProgress,
  toOllamaMessages,
} = window.hypermaniaChatHistory;
const {
  buildDocumentMessages,
  isValidDocumentContext,
} = window.hypermaniaDocumentContext;
const CHAT_DB_NAME = "hypermania-chats";
const CHAT_DB_VERSION = 1;
const CHAT_SCHEMA_VERSION = 2;
const LEGACY_CHAT_SCHEMA_VERSION = 1;
const MAX_CONVERSATION_DOCUMENTS = 16;
const CHAT_JOB_POLL_MS = 400;
const CHAT_JOB_HIDDEN_POLL_MS = 2000;
const CHAT_JOB_FETCH_TIMEOUT_MS = 15000;


function debugLog(event, details = {}, requestId = state.activeRequestId) {
  const payload = {
    event,
    at: new Date().toISOString(),
    ...details,
  };

  fetch("/api/log", {
    method: "POST",
    headers: traceHeaders(requestId),
    body: JSON.stringify(payload),
    keepalive: true,
  }).catch(() => {});
}

function makeConversationId() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  // Retain UUID-shaped correlation on older browsers without adding a runtime
  // dependency; cryptographic uniqueness is not a security boundary here.
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (character) => {
    const random = Math.floor(Math.random() * 16);
    const value = character === "x" ? random : (random & 0x3) | 0x8;
    return value.toString(16);
  });
}

function isTraceId(value) {
  return /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value || "");
}

function traceHeaders(requestId = state.activeRequestId) {
  return {
    "Content-Type": "application/json",
    "X-Hypermania-Thread-Id": state.threadId,
    ...(requestId ? { "X-Hypermania-Request-Id": requestId } : {}),
  };
}

function formatConversationDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Saved chat";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

function renderConversationList() {
  const phaseLabels = {
    waiting: "Waiting for model output…",
    thinking: "Model is reasoning…",
    generating: "Generating an answer…",
    complete: "Waiting for the sending device to save the answer…",
    failed: "Model request failed on the sending device.",
    canceled: "Response stopped on the sending device.",
  };
  const activeProgress = state.conversations.find(({ id }) => id === state.activeConversation?.id)?.progress;
  const notice = el("sharedChatProgress");
  const label = state.requestInProgress ? "" : (phaseLabels[activeProgress] || "");
  if (notice.textContent !== label) notice.textContent = label;
  notice.hidden = !label;
  const list = el("conversationList");
  list.replaceChildren();
  el("emptyHistory").hidden = state.conversations.length > 0;

  for (const conversation of state.conversations) {
    const item = document.createElement("li");
    item.className = "conversation-item";
    if (conversation.id === state.activeConversation?.id) item.classList.add("active");

    const openButton = document.createElement("button");
    openButton.type = "button";
    openButton.className = "conversation-open";
    openButton.disabled = state.requestInProgress;
    if (conversation.id === state.activeConversation?.id) openButton.setAttribute("aria-current", "true");

    const title = document.createElement("span");
    title.className = "conversation-title";
    title.textContent = conversation.title;
    const date = document.createElement("span");
    date.className = "conversation-date";
    date.textContent = phaseLabels[conversation.progress] || formatConversationDate(conversation.updatedAt);
    openButton.append(title, date);
    openButton.addEventListener("click", () => selectConversation(conversation.id));

    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    deleteButton.className = "conversation-delete";
    deleteButton.disabled = state.requestInProgress;
    deleteButton.setAttribute("aria-label", `Delete ${conversation.title}`);
    deleteButton.title = `Delete ${conversation.title}`;

    // Keep the destructive action visually compact without nesting one button
    // inside another; the sibling controls remain independently focusable.
    const deleteIcon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    deleteIcon.setAttribute("viewBox", "0 0 20 20");
    deleteIcon.setAttribute("aria-hidden", "true");
    deleteIcon.setAttribute("focusable", "false");
    const deletePath = document.createElementNS("http://www.w3.org/2000/svg", "path");
    deletePath.setAttribute("d", "M3 5h14M8 5V3h4v2m3 0-1 12H6L5 5m3 4v5m4-5v5");
    deleteIcon.appendChild(deletePath);
    deleteButton.appendChild(deleteIcon);
    deleteButton.addEventListener("click", () => deleteConversation(conversation));

    item.append(openButton, deleteButton);
    list.appendChild(item);
  }
}

function updateActiveChatHeading() {
  el("activeChatTitle").textContent = state.activeConversation?.title || "New chat";
}

function markActiveChatUnsaved() {
  const title = state.pendingConversationSummary?.title || state.activeConversation?.title || conversationTitle(state.history);
  el("activeChatTitle").textContent = `${title} — not saved`;
}

function resetDraft() {
  state.composerExpanded = false;
  state.images = [];
  state.pdfs = [];
  el("images").value = "";
  el("prompt").value = "";
  renderPreview();
  setDropLabel();
  setAttachmentTrayOpen(false);
  updateSendState();
}

function hasDraft() {
  return Boolean(el("prompt").value.trim() || state.images.length || state.pdfs.length);
}

function updateSendState() {
  el("send").disabled = state.requestInProgress || state.storageLoading || Boolean(state.pendingConversationSummary) || state.modelReady === false || !hasDraft();
  resizeComposer();
}

function resizeComposer() {
  const toggle = el("expandComposer");
  if (!toggle) return;
  const prompt = el("prompt");
  const viewportHeight = window.visualViewport?.height || window.innerHeight;
  // Bound editing by available height so a pasted prompt cannot displace Stop.
  const cap = Math.max(44, Math.min(state.composerExpanded ? 320 : 140,
    Math.floor(viewportHeight * (state.composerExpanded ? 0.38 : 0.22))));
  prompt.style.height = "auto";
  prompt.style.maxHeight = `${cap}px`;
  prompt.style.height = `${state.composerExpanded ? cap : Math.min(cap, Math.max(44, prompt.scrollHeight + 2))}px`;
  toggle.textContent = state.composerExpanded ? "Collapse" : "Expand";
  toggle.setAttribute("aria-expanded", String(state.composerExpanded));
}

function confirmDraftDiscard(action) {
  return !hasDraft() || window.confirm(`Discard the unsent draft and ${action}?`);
}

function startNewConversation({ focus = true, confirmDraft = true } = {}) {
  if (state.pendingConversationSummary) {
    showError("This chat has unsaved messages.", "Retry saving or copy your text before reloading.");
    return;
  }
  if (state.requestInProgress || state.storageLoading) return;
  if (confirmDraft && !confirmDraftDiscard("start a new chat")) return;
  state.history = [];
  state.failedSubmission = null;
  el("exportChatDebug").disabled = true;
  state.lastChatRequest = null;
  state.followOutput = true;
  state.documents = [];
  state.activeConversation = null;
  state.threadId = makeConversationId();
  state.preferredConversationModel = "";
  el("messages").replaceChildren();
  resetDraft();
  clearError();
  updateActiveChatHeading();
  renderModelMeta();
  renderConversationList();
  if (focus) el("prompt").focus();
}

function renderStoredConversation(conversation) {
  const messages = el("messages");
  // Rehydrating a long chat should not cause an aria-live region to announce
  // every historical message as though each one had just arrived.
  messages.setAttribute("aria-live", "off");
  messages.replaceChildren();

  try {
    for (const message of state.history) {
      if (message.role === "user") {
        const attachmentCount = (message.images?.length || 0) + (message.documentIds?.length || 0);
        const attachmentNote = attachmentCount
          ? `\n\n[${attachmentCount} saved attachment${attachmentCount === 1 ? "" : "s"}]`
          : "";
        const user = addMessage("user", `${message.content}${attachmentNote}`);
        if (message.documentIds?.length) appendDocumentSources(user?.node, message.documentIds);
        continue;
      }

      // Schema-v1 chats created before per-response attribution cannot reliably
      // identify mixed-model turns, so do not mislabel them with the latest model.
      const responseModel = message.model ? `Model: ${message.model}` : "Model not recorded";
      const responseBackend = message.backend === "llama.cpp" ? "llama.cpp" : message.backend === "ollama" ? "Ollama" : "Backend not recorded";
      const assistant = createAssistantMessage(`${responseModel} · ${responseBackend}`, "saved response");
      assistant.pending.remove();
      assistant.answerNode.classList.remove("is-pending");
      const thinking = cleanThinkingText(message.thinking || "");
      if (message.content) {
        renderMarkdown(assistant.answerPre, message.content);
      } else {
        setAssistantAnswerText(assistant.answerPre, thinking
          ? "(The model completed its reasoning but returned no final answer.)"
          : "(Model returned no visible answer.)");
      }
      if (message.documentAnalysis) appendDocumentCoverage(assistant.answerNode, message.documentAnalysis);
    }
    scrollMessagesToBottom(true);
  } finally {
    // Streaming token updates are intentionally excluded from live-region
    // announcements. The concise status region communicates request phases.
    messages.setAttribute("aria-live", "off");
  }
  setStatus(`Opened ${conversation.title}.`);
}

function applyConversationModel(model) {
  if (!model) return;
  const previousBackend = [...state.history].reverse().find((message) => message.role === "assistant")?.backend;
  // Resuming a chat must not reuse a different backend's model just because its
  // alias happens to exist here. Unattributed legacy selections default to Ollama.
  if ((previousBackend && previousBackend !== (state.inferenceBackend || "ollama"))
    || (!previousBackend && state.inferenceBackend === "llama.cpp")) {
    state.preferredConversationModel = "";
    return;
  }
  state.preferredConversationModel = model;
  const select = el("model");
  const available = [...select.options].some((option) => option.value === model);
  if (!available) {
    if (select.options.length) {
      showError("The saved model is not currently installed.", `This chat is open with ${select.value || "the available model"} selected instead.`);
    }
    return;
  }

  select.value = model;
  renderModelMeta();
  renderThinkOptions(model, state.modelInfo.get(model));
  if (!state.modelInfo.has(model)) refreshModelInfo(model, true);
}

async function selectConversation(id, { focus = true, confirmDraft = true, reload = false } = {}) {
  if (state.requestInProgress || state.storageLoading || state.pendingConversationSummary) return;
  const conversation = state.conversations.find((candidate) => candidate.id === id);
  if (!conversation) return;
  if (state.activeConversation?.id === id && !reload) {
    if (focus) el("prompt").focus();
    return;
  }
  if (confirmDraft && !confirmDraftDiscard("open another chat")) return;

  state.storageLoading = true;
  // Lock the whole multi-request download so late context cannot replace a newer draft.
  setBusy(true, "Opening saved chat…");
  try {
    const record = await window.hypermaniaStorage.loadConversation(id);
    const supportedSchema = record?.schemaVersion === LEGACY_CHAT_SCHEMA_VERSION
      || record?.schemaVersion === CHAT_SCHEMA_VERSION;
    const documents = record?.schemaVersion === CHAT_SCHEMA_VERSION ? record.documents : [];
    if (!record || !supportedSchema || !Array.isArray(record.history)
      || !record.history.every(isValidHistoryMessage) || !isValidDocumentContext(record.history, documents)) {
      throw new Error("This saved chat is damaged or uses an unsupported format.");
    }

    state.activeConversation = record.summary;
    // A concurrent save can advance the revision while attachments are loading.
    state.conversations = state.conversations.map((item) => item.id === id && item.revision !== record.summary.revision
      ? record.summary : item);
    state.threadId = isTraceId(record.summary.threadId)
      ? record.summary.threadId : makeConversationId();
    state.history = record.history;
    state.failedSubmission = null;
    state.lastChatRequest = null;
    state.documents = documents;
    resetDraft();
    clearError();
    updateActiveChatHeading();
    renderStoredConversation(record.summary);
    renderConversationList();
    applyConversationModel(record.summary.model);
    if (focus) el("prompt").focus();
  } catch (error) {
    showError("Could not open this chat.", error.message || "Server storage could not be read.");
  } finally {
    state.storageLoading = false;
    setBusy(false);
  }
}

function conversationSaveSummary(model) {
  const now = new Date().toISOString();
  const conversation = state.activeConversation || {
    id: state.threadId, threadId: state.threadId, title: conversationTitle(state.history),
    createdAt: now, updatedAt: now, model: "", revision: 0,
  };
  // Keep timestamps/revision stable for a lost-acknowledgment retry. The storage
  // client reuses its mutation ID until this exact save is acknowledged.
  return { ...conversation, threadId: state.threadId, updatedAt: now, model };
}

async function persistCurrentConversation() {
  if (!state.history.length) return;
  const candidate = state.pendingConversationSummary || conversationSaveSummary(el("model").value);
  state.pendingConversationSummary = candidate;
  const recovery = (state.recovery || state.resumedConversationSave) && {
    payload: state.recoverySave,
    resumed: state.resumedConversationSave,
    checkpoint: state.recovery && (async (payload) => {
      if (await writeRecoveryPiece("save", payload)) state.recoverySave = payload;
    }),
  };
  // Keep the answer's identity after the active send ends so Retry Save and recovery can confirm the same turn.
  const summary = await window.hypermaniaStorage.saveConversation(candidate, state.history, state.documents,
    undefined, recovery, state.pendingAnswerRequestId, state.pendingAnswerRequestId || state.activeRequestId);
  state.pendingConversationSummary = null;
  state.pendingAnswerRequestId = null;
  state.resumedConversationSave = false;
  if (state.recovery) clearChatRecovery();

  state.activeConversation = summary;
  state.preferredConversationModel = summary.model;
  state.conversations = [summary, ...state.conversations.filter((candidate) => candidate.id !== summary.id)]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  updateActiveChatHeading();
  renderConversationList();
}

async function persistCurrentConversationSafely() {
  const requestId = state.pendingAnswerRequestId;
  if (requestId) debugLog("chat_stage", { stage: "answer_save", outcome: "started" }, requestId);
  try {
    await persistCurrentConversation();
    if (requestId) debugLog("chat_stage", { stage: "answer_save", outcome: "completed" }, requestId);
    state.historyAvailable = true;
    el("retrySave").hidden = true;
  } catch (error) {
    if (requestId) debugLog("chat_stage", { stage: "answer_save", outcome: "failed" }, requestId);
    // Persistence is deliberately outside the model-request failure path. The
    // completed answer remains usable in this tab even when storage is full.
    if (error.recoveryConflict) {
      const { summary } = error.recoveryConflict;
      const { id, title } = state.pendingConversationSummary;
      if (state.recovery) clearChatRecovery();
      state.resumedConversationSave = false;
      // The receipt confirms the historical commit. Leave the local response
      // copyable, but do not show the old revision as an active saved chat.
      // Keeping the pending summary also prevents another send in this view.
      state.activeConversation = null;
      state.conversations = state.conversations.filter((conversation) => conversation.id !== id);
      if (summary) {
        state.conversations.push(summary);
        state.conversations.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      }
      el("activeChatTitle").textContent = `${title} — local copy`;
      el("retrySave").hidden = true;
      renderConversationList();
      showError(
        summary ? "This chat changed after this response was saved." : "This chat was deleted after this response was saved.",
        "Copy any text you want to keep, then reload this tab to see the current chat history."
      );
      return;
    }
    markActiveChatUnsaved();
    // A definitive storage rejection cannot be repaired by replaying the same
    // mutation on reload. Keep the answer visible for copying as before.
    if (state.recovery && [400, 403, 404, 409, 413].includes(error.status)) clearChatRecovery();
    el("retrySave").hidden = false;
    debugLog("conversation_save_error", { message: error.message || String(error) });
    showError(
      state.history.at(-1)?.role === "user" ? "The message could not be saved." : "This response finished, but the chat could not be saved.",
      error.message || "It is still visible in this tab. Server storage may be full or unavailable."
    );
  }
}

function downloadChatDebug() {
  if (!state.history.length || state.storageLoading || state.requestInProgress) return;
  const snapshot = {
    version: 2,
    exportedAt: new Date().toISOString(),
    conversation: state.activeConversation,
    threadId: state.threadId,
    hasUnsavedChanges: Boolean(state.pendingConversationSummary),
    settings: {
      model: el("model").value,
      backend: state.inferenceBackend ?? null,
      configuredContextSize: getContextLength() ?? null,
      systemInstruction: window.hypermaniaPreferences.getSystemInstruction(),
    },
    messages: state.history,
    documents: state.documents,
    lastChatRequest: state.lastChatRequest,
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "debug.json";
  link.click();
  // Give the browser time to start reading the blob before releasing it.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function deleteConversation(conversation) {
  if (state.requestInProgress || state.storageLoading || state.pendingConversationSummary) return;
  const draftWarning = state.activeConversation?.id === conversation.id && hasDraft()
    ? " Your unsent draft will also be discarded."
    : "";
  if (!window.confirm(`Delete “${conversation.title}”? This cannot be undone.${draftWarning}`)) return;

  state.storageLoading = true;
  // Prevent new drafts/sends while deletion owns the context and its fallback.
  setBusy(true, "Deleting chat…");
  try {
    await window.hypermaniaStorage.request(`conversations/${conversation.id}`, "DELETE", {
      revision: conversation.revision, mutationId: makeConversationId(),
    });

    state.storageLoading = false;
    state.conversations = state.conversations.filter((candidate) => candidate.id !== conversation.id);
    if (state.activeConversation?.id === conversation.id) {
      // Clear the deleted context before opening a fallback. If that fallback is
      // corrupt, the deleted chat must not remain resumable in memory.
      startNewConversation({ focus: false, confirmDraft: false });
      if (state.conversations.length) {
        await selectConversation(state.conversations[0].id, { confirmDraft: false });
      }
    } else {
      renderConversationList();
    }
    setStatus("Chat deleted.");
  } catch (error) {
    showError("Could not delete this chat.", error.message || "Server storage could not be updated.");
  } finally {
    state.storageLoading = false;
    setBusy(false);
  }
}

async function loadConversationHistory(openLatest = true) {
  state.storageLoading = true;
  setBusy(true, "Loading saved chats…");
  try {
    const conversations = await window.hypermaniaStorage.request("conversations?progress=1");
    state.historyAvailable = true;
    state.storageLoading = false;
    state.conversations = conversations
      .filter(isValidConversationSummary)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    renderConversationList();
    if (!openLatest) return;
    if (state.conversations.length) {
      await selectConversation(state.conversations[0].id, { focus: false, confirmDraft: false, reload: true });
    } else {
      startNewConversation({ focus: false, confirmDraft: false });
    }
  } catch (error) {
    state.historyAvailable = false;
    renderConversationList();
    showError(
      "Server chat storage is unavailable.",
      "Check server storage and restart Hypermania. Inference requires readable configuration storage; copy any unsaved text before reloading."
    );
    debugLog("conversation_load_error", { message: error.message || String(error) });
  } finally {
    state.storageLoading = false;
    setBusy(false);
  }
}

async function refreshSharedChats() {
  if (document.hidden || state.sharedChatRefresh || state.requestInProgress || state.storageLoading || state.pendingConversationSummary) return;
  state.sharedChatRefresh = true;
  const previous = state.conversations;
  try {
    const response = await window.hypermaniaStorage.request("conversations?progress=1");
    // A local send, save, or navigation can finish while the list is in flight.
    if (state.requestInProgress || state.storageLoading || state.pendingConversationSummary || state.conversations !== previous) return;
    const conversations = response.filter(isValidConversationSummary).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    if (conversations.length !== previous.length || conversations.some((chat, index) =>
      chat.id !== previous[index].id || chat.revision !== previous[index].revision || chat.progress !== previous[index].progress)) {
      state.conversations = conversations;
      renderConversationList();
    }
    const active = conversations.find(({ id }) => id === state.activeConversation?.id);
    // Keep the selected chat and any local draft. Only refresh a clean view of
    // the same chat when the server has committed a newer revision.
    if (active && active.revision > state.activeConversation.revision && !hasDraft()) {
      await selectConversation(active.id, { focus: false, confirmDraft: false, reload: true });
    }
  } catch {
    // A background refresh is best effort. Manual reload still reports errors.
  } finally {
    state.sharedChatRefresh = false;
  }
}

function getContextLength() {
  const value = Number.parseInt(el("contextSize").value, 10);
  if (!Number.isFinite(value) || value < 2048) return undefined;
  return value;
}

function buildRequestBody(model, messages, thinkValue, stream, documentContext = {}) {
  const systemInstruction = state.requestInProgress && typeof state.activeSystemInstruction === "string"
    ? state.activeSystemInstruction : window.hypermaniaPreferences.getSystemInstruction();
  const body = {
    model,
    messages: documentContext.mode === "none"
      ? toOllamaMessages(messages, systemInstruction)
      : buildDocumentMessages({
        history: messages,
        documents: state.documents,
        systemInstruction,
        ...documentContext,
      }),
    stream,
  };

  if (state.requestInProgress && state.activeInference) body.turnId = state.activeInference.id;

  const options = {};
  const numCtx = state.resumedContextLength ?? getContextLength();
  if (numCtx !== undefined) {
    options.num_ctx = numCtx;
  }
  if (Object.keys(options).length) {
    body.options = options;
  }

  if (thinkValue !== undefined) {
    body.think = thinkValue;
  }

  return body;
}

function setStatus(text) {
  const status = el("status");
  if (status.textContent !== text) status.textContent = text;
}

function setBusy(isBusy, statusText = "") {
  const sharedProgress = el("sharedChatProgress");
  if (sharedProgress && state.requestInProgress) sharedProgress.hidden = true;
  el("exportChatDebug").disabled = state.history.length === 0 || state.storageLoading || state.requestInProgress;
  const status = el("status");
  status.classList.toggle("loading", isBusy);
  if (statusText && status.textContent !== statusText) {
    status.textContent = statusText;
    // Keep the visible in-message progress label aligned with the live region
    // instead of maintaining a second, independently updated status.
    if (state.assistantWaitLabel) {
      state.assistantWaitLabel.textContent = statusText.replace(/\.{3}/g, "…");
    }
  }

  const notice = el("responseNotice");
  if (state.activeJobId && statusText && !state.assistantWaitLabel) {
    // The waiting bubble owns progress until the first answer token removes it.
    // Only then use the composer notice, including reconnect and pending Stop.
    notice.textContent = statusText;
    notice.hidden = false;
    state.responseNoticeIsProgress = true;
  } else if ((state.activeJobId && state.assistantWaitLabel) || (!state.activeJobId && state.responseNoticeIsProgress)) {
    notice.hidden = true;
    notice.textContent = "";
    state.responseNoticeIsProgress = false;
  }

  const send = el("send");
  updateSendState();
  send.hidden = Boolean(state.activeJobId);
  send.textContent = isBusy ? "Waiting..." : state.sendLabel;
  el("keepWorking").disabled = isBusy;
  const expand = el("expandComposer");
  if (expand) expand.disabled = isBusy;
  el("stopResponse").hidden = !state.activeJobId;
  el("stopResponse").disabled = state.stopRequested;
  el("stopResponse").textContent = state.stopRequested ? "Stopping…" : "Stop";

  const dropzone = el("dropzone");
  el("model").disabled = isBusy;
  el("thinkMode").disabled = isBusy || el("thinkingControl").hidden;
  el("prompt").disabled = isBusy;
  // Inspection stays available while a request runs; only file mutation locks.
  dropzone.classList.toggle("disabled", isBusy);
  dropzone.setAttribute("aria-disabled", String(isBusy));
  // A late streaming response belongs to the active chat. Lock navigation until
  // it is saved so it cannot land in, or resurrect, a different conversation.
  el("newChat").disabled = isBusy;
  el("conversationList").querySelectorAll("button").forEach((button) => {
    button.disabled = isBusy;
  });
  el("preview").querySelectorAll(".attachment-remove").forEach((button) => {
    button.disabled = isBusy;
  });
}

function ensureErrorControls() {
  const box = el("errorBox");
  let reference = box.querySelector(".error-reference");
  let actions = box.querySelector(".error-actions");
  if (reference && actions) return { reference, actions };

  reference = document.createElement("p");
  reference.className = "error-reference";
  reference.hidden = true;

  actions = document.createElement("div");
  actions.className = "error-actions";
  actions.hidden = true;

  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = "secondary error-retry";
  retry.textContent = "Retry request";
  retry.addEventListener("click", async () => {
    // Send reuses a saved user message when the restored draft is unchanged.
    if (state.requestInProgress || state.storageLoading) return;
    retry.disabled = true;
    try {
      if (state.modelReady === false) {
        // A stale readiness result may outlive the banner that offered Retry.
        // Refresh first and let the user review any changed model before Send.
        await loadModels();
        return;
      }
      await sendChat();
    } finally {
      // sendChat can exit before creating a request (for example an empty
      // draft). Such an exit must not leave the recovery button disabled.
      retry.disabled = false;
    }
  });

  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "secondary error-copy-reference";
  copy.textContent = "Copy reference";
  copy.addEventListener("click", async () => {
    const referenceId = reference.dataset.referenceId || "";
    if (!referenceId) return;
    try {
      await navigator.clipboard.writeText(referenceId);
      copy.textContent = "Reference copied";
    } catch {
      copy.textContent = "Select reference to copy";
    }
  });

  const partial = document.createElement("button");
  partial.type = "button";
  partial.className = "secondary error-partial";
  partial.textContent = "Use available PDF evidence";
  partial.hidden = true;
  partial.addEventListener("click", async () => {
    if (state.requestInProgress || state.storageLoading || state.modelReady === false) return;
    await runChat(undefined, true);
  });
  actions.append(retry, partial, copy);
  // Actions stay directly below the headline. Only explanatory/diagnostic
  // content may scroll on small screens; recovery itself must stay reachable.
  const explanation = box.querySelector(".error-explanation");
  box.insertBefore(actions, explanation);
  explanation.append(reference);
  return { reference, actions };
}

function renderOllamaErrorDetails(message = "", status) {
  const box = el("errorBox");
  let details = box.querySelector(".ollama-error-details");
  if (!details) {
    details = document.createElement("details");
    details.className = "ollama-error-details";
    const summary = document.createElement("summary");
    summary.textContent = "Ollama error details";
    const notice = document.createElement("p");
    notice.textContent = "Reported by Ollama; may contain file paths or request text. Review before sharing.";
    const content = document.createElement("pre");
    details.append(summary, notice, content);
    box.querySelector(".error-explanation").appendChild(details);
  }
  const text = window.hypermaniaOllamaErrors.normalizeOllamaError(message);
  const httpStatus = Number.isInteger(status) && status >= 400 && status <= 599 ? status : null;
  details.open = false;
  details.hidden = !text && !httpStatus;
  details.querySelector("pre").textContent = details.hidden ? "" : [
    httpStatus ? `Ollama HTTP ${httpStatus}` : "",
    text || "Ollama did not provide readable error details. Check its server logs.",
  ].filter(Boolean).join("\n\n");
}

function clearError() {
  const box = el("errorBox");
  renderOllamaErrorDetails();
  box.hidden = true;
  el("errorMessage").textContent = "";
  el("errorHint").textContent = "";
  const { reference, actions } = ensureErrorControls();
  reference.hidden = true;
  reference.textContent = "";
  reference.removeAttribute("data-reference-id");
  actions.hidden = true;
  state.errorNeedsModelRefresh = false;
  state.errorRetry = false;
  state.errorCanUsePartial = false;
  actions.querySelector(".error-partial").hidden = true;
  actions.querySelector(".error-retry").disabled = false;
  actions.querySelector(".error-copy-reference").textContent = "Copy reference";
}

function renderErrorRetry({ reference, actions }) {
  // Unavailable models temporarily hide request Retry while leaving the
  // error and its reference visible. Discovery only clears readiness errors.
  const canRetry = state.errorRetry && !state.errorNeedsModelRefresh && state.modelReady !== false;
  actions.hidden = !canRetry && reference.hidden;
  actions.querySelector(".error-retry").hidden = !canRetry;
  actions.querySelector(".error-partial").hidden = !canRetry || !state.errorCanUsePartial;
}

function showError(message, hint = "", { referenceId = "", retry = false, needsModelRefresh = false, ollamaError = "", upstreamStatus, canUsePartial = false } = {}) {
  renderOllamaErrorDetails(ollamaError, upstreamStatus);
  const box = el("errorBox");
  const controls = ensureErrorControls();
  state.errorNeedsModelRefresh = needsModelRefresh;
  state.errorRetry = retry;
  state.errorCanUsePartial = canUsePartial;
  el("errorMessage").textContent = message;
  el("errorHint").textContent = hint;
  controls.reference.hidden = !referenceId;
  controls.reference.dataset.referenceId = referenceId;
  // The reference is safe to share; upstream diagnostic text stays separately
  // collapsed and is never copied into the routine lifecycle log.
  controls.reference.textContent = referenceId
    ? `Reference ID: ${referenceId}`
    : "";
  renderErrorRetry(controls);
  controls.actions.querySelector(".error-retry").disabled = false;
  controls.actions.querySelector(".error-copy-reference").hidden = !referenceId;
  controls.actions.querySelector(".error-copy-reference").textContent = "Copy reference";
  box.hidden = false;
  box.focus();
}

function scrollMessagesToBottom(force = false) {
  const messages = el("messages");
  if (force || state.followOutput !== false) {
    messages.scrollTop = messages.scrollHeight;
    state.followOutput = true;
  }
  const latest = el("jumpToLatest");
  if (latest) latest.hidden = state.followOutput !== false;
}

function isSafeLink(url) {
  try {
    const parsed = new URL(url, window.location.origin);
    return ["http:", "https:", "mailto:"].includes(parsed.protocol);
  } catch {
    return false;
  }
}

function appendInlineMarkdownTokens(target, source, mathTokens) {
  const tokenPattern = /(\uE000\d+\uE001|`[^`]*`|\*\*[^*]+\*\*|__[^_]+__|~~[^~]+~~|\*[^*]+\*|_[^_]+_|\[D\d{1,2}:p\d{1,3}\]|\[[^\]]+\]\([^\s)]+\)|https?:\/\/[^\s<]+)/g;
  let cursor = 0;

  for (const match of source.matchAll(tokenPattern)) {
    target.append(document.createTextNode(source.slice(cursor, match.index)));
    const token = match[0];
    let node;

    if (/^\uE000\d+\uE001$/.test(token)) {
      const math = mathTokens[Number(token.slice(1, -1))];
      node = document.createTextNode(math?.raw || token);
    } else if (token.startsWith("`")) {
      node = document.createElement("code");
      node.textContent = token.slice(1, -1);
    } else if (token.startsWith("**") || token.startsWith("__")) {
      node = document.createElement("strong");
      appendInlineMarkdownTokens(node, token.slice(2, -2), mathTokens);
    } else if (token.startsWith("~~")) {
      node = document.createElement("s");
      appendInlineMarkdownTokens(node, token.slice(2, -2), mathTokens);
    } else if (token.startsWith("*") || token.startsWith("_")) {
      node = document.createElement("em");
      appendInlineMarkdownTokens(node, token.slice(1, -1), mathTokens);
    } else if (/^\[D\d{1,2}:p\d{1,3}\]$/.test(token)) {
      const [, documentNumber, pageNumber] = /^\[D(\d{1,2}):p(\d{1,3})\]$/.exec(token);
      const sourceDocument = state.documents?.[Number(documentNumber) - 1];
      if (sourceDocument?.pages.some((page) => page.number === Number(pageNumber))) {
        node = document.createElement("button");
        node.type = "button";
        node.className = "document-citation";
        node.textContent = `D${documentNumber} · p. ${pageNumber}`;
        node.title = sourceDocument.name;
        node.addEventListener("click", () => showDocumentSource(sourceDocument.id, Number(pageNumber)));
      }
    } else if (token.startsWith("[")) {
      const linkMatch = token.match(/^\[([^\]]+)\]\(([^\s)]+)\)$/);
      if (linkMatch && isSafeLink(linkMatch[2])) {
        node = document.createElement("a");
        node.href = linkMatch[2];
        node.target = "_blank";
        node.rel = "noreferrer noopener";
        appendInlineMarkdownTokens(node, linkMatch[1], mathTokens);
      }
    } else if (isSafeLink(token)) {
      node = document.createElement("a");
      node.href = token;
      node.target = "_blank";
      node.rel = "noreferrer noopener";
      node.textContent = token;
    }

    target.append(node || document.createTextNode(token));
    cursor = (match.index || 0) + token.length;
  }

  target.append(document.createTextNode(source.slice(cursor)));
}

function appendInlineMarkdown(target, source) {
  const segments = window.hypermaniaMath.splitMathSegments(source);
  const mathTokens = segments.filter((segment) => segment.type === "math");
  if (!mathTokens.length) {
    appendInlineMarkdownTokens(target, source, mathTokens);
    return;
  }

  let mathIndex = 0;
  // Private-use placeholders keep Markdown emphasis from splitting TeX such as
  // x_i + y_j. They become ordinary text nodes before the KaTeX DOM pass.
  const protectedSource = segments.map((segment) => {
    if (segment.type === "text") return segment.value;
    const placeholder = `\uE000${mathIndex}\uE001`;
    mathIndex += 1;
    return placeholder;
  }).join("");
  appendInlineMarkdownTokens(target, protectedSource, mathTokens);
}

function appendMarkdownParagraph(container, lines) {
  if (!lines.length) return;
  const paragraph = document.createElement("p");
  lines.forEach((line, index) => {
    if (index) paragraph.append(document.createElement("br"));
    appendInlineMarkdown(paragraph, line);
  });
  container.appendChild(paragraph);
}

function markdownTableCells(line) {
  return line.trim().replace(/^\||(?<!\\)\|$/g, "").split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

function isMarkdownTableSeparator(line) {
  const cells = markdownTableCells(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function renderMarkdown(target, source) {
  target.replaceChildren();
  target.classList.remove("is-streaming");
  if (!source) return;

  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  let paragraphLines = [];
  const flushParagraph = () => {
    appendMarkdownParagraph(target, paragraphLines);
    paragraphLines = [];
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const fence = line.match(/^\s*```([^`]*)$/);
    if (fence) {
      flushParagraph();
      const codeLines = [];
      index += 1;
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index])) {
        codeLines.push(lines[index]);
        index += 1;
      }
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      if (fence[1].trim()) code.dataset.language = fence[1].trim();
      code.textContent = codeLines.join("\n");
      pre.appendChild(code);
      target.appendChild(pre);
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      flushParagraph();
      const node = document.createElement(`h${heading[1].length}`);
      appendInlineMarkdown(node, heading[2]);
      target.appendChild(node);
      continue;
    }

    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      flushParagraph();
      target.appendChild(document.createElement("hr"));
      continue;
    }

    if (line.includes("|") && index + 1 < lines.length && isMarkdownTableSeparator(lines[index + 1])) {
      flushParagraph();
      const headers = markdownTableCells(line);
      const tableWrap = document.createElement("div");
      tableWrap.className = "markdown-table-wrap";
      const table = document.createElement("table");
      const thead = document.createElement("thead");
      const headerRow = document.createElement("tr");
      headers.forEach((header) => {
        const cell = document.createElement("th");
        appendInlineMarkdown(cell, header);
        headerRow.appendChild(cell);
      });
      thead.appendChild(headerRow);
      table.appendChild(thead);

      const tbody = document.createElement("tbody");
      index += 2;
      while (index < lines.length && lines[index].includes("|") && lines[index].trim()) {
        const values = markdownTableCells(lines[index]);
        const row = document.createElement("tr");
        headers.forEach((_, cellIndex) => {
          const cell = document.createElement("td");
          appendInlineMarkdown(cell, values[cellIndex] || "");
          row.appendChild(cell);
        });
        tbody.appendChild(row);
        index += 1;
      }
      index -= 1;
      table.appendChild(tbody);
      tableWrap.appendChild(table);
      target.appendChild(tableWrap);
      continue;
    }

    const quote = line.match(/^>\s?(.*)$/);
    if (quote) {
      flushParagraph();
      const blockquote = document.createElement("blockquote");
      const quoteLines = [quote[1]];
      while (index + 1 < lines.length && /^>\s?/.test(lines[index + 1])) {
        index += 1;
        quoteLines.push(lines[index].replace(/^>\s?/, ""));
      }
      appendMarkdownParagraph(blockquote, quoteLines);
      target.appendChild(blockquote);
      continue;
    }

    const list = line.match(/^\s*((?:[-+*])|\d+[.)])\s+(.+)$/);
    if (list) {
      flushParagraph();
      const ordered = /^\d/.test(list[1]);
      const listNode = document.createElement(ordered ? "ol" : "ul");
      while (index < lines.length) {
        const item = lines[index].match(/^\s*((?:[-+*])|\d+[.)])\s+(.+)$/);
        if (!item || /^\d/.test(item[1]) !== ordered) break;
        const listItem = document.createElement("li");
        appendInlineMarkdown(listItem, item[2]);
        listNode.appendChild(listItem);
        index += 1;
      }
      index -= 1;
      target.appendChild(listNode);
      continue;
    }

    if (!line.trim()) {
      flushParagraph();
      continue;
    }
    paragraphLines.push(line);
  }
  flushParagraph();
  // Markdown establishes code boundaries first; the math pass can then skip
  // code/pre elements while typesetting formulas in ordinary answer text.
  window.hypermaniaMath.renderMathInElement(target);
}

function setAssistantAnswerText(target, content) {
  target.classList.add("is-streaming");
  target.textContent = content;
  scrollMessagesToBottom();
}

function createMessage(role, content, meta = "") {
  const row = document.createElement("div");
  row.className = `message-row ${role}`;

  const node = document.createElement("article");
  node.className = `message-bubble ${role}`;

  if (meta) {
    const metaNode = document.createElement("div");
    metaNode.className = "message-meta";
    metaNode.textContent = meta;
    node.appendChild(metaNode);
  }

  const pre = document.createElement("pre");
  pre.textContent = content;

  node.appendChild(pre);
  row.appendChild(node);
  el("messages").appendChild(row);
  scrollMessagesToBottom();

  return { row, node, pre };
}

function createAssistantMessage(meta = "") {
  const pending = document.createElement("div");
  pending.className = "wait-indicator";
  // The hidden status live region announces progress to assistive technology;
  // this mirrored label is visual only so the same update is not read twice.
  pending.setAttribute("aria-hidden", "true");
  const pendingLabel = document.createElement("span");
  pendingLabel.textContent = el("status").textContent.replace(/\.{3}/g, "…") || "Waiting…";
  pending.appendChild(pendingLabel);
  const cursor = document.createElement("span");
  cursor.className = "text-cursor Primer_Brand__TextCursorAnimation-module__TextCursorAnimation-cursor___1_9mQ";
  cursor.setAttribute("aria-hidden", "true");
  cursor.setAttribute("data-testid", "TextCursorAnimation-cursor");
  pending.appendChild(cursor);

  const answerRow = document.createElement("div");
  answerRow.className = "message-row assistant";

  const answerNode = document.createElement("article");
  answerNode.className = "message-bubble assistant final-answer-bubble is-pending";

  if (meta) {
    const metaNode = document.createElement("div");
    metaNode.className = "message-meta";
    metaNode.textContent = meta;
    answerNode.appendChild(metaNode);
  }

  const answerPre = document.createElement("div");
  answerPre.className = "final-answer-text";
  answerPre.textContent = "";

  answerNode.appendChild(pending);
  answerNode.appendChild(answerPre);
  answerRow.appendChild(answerNode);

  el("messages").appendChild(answerRow);
  scrollMessagesToBottom();

  return {
    answerRow,
    answerNode,
    answerPre,
    pending,
    pendingLabel,
  };
}

function addMessage(role, content, meta = "") {
  return createMessage(role, content, meta);
}

function appendDocumentSources(target, documentIds = []) {
  const sources = state.documents.filter((entry) => documentIds.includes(entry.id));
  if (!target || !sources.length) return;
  const details = document.createElement("details");
  details.className = "document-source-list";
  const summary = document.createElement("summary");
  const pageCount = sources.reduce((count, entry) => count + entry.pages.length, 0);
  summary.textContent = `${sources.length} PDF${sources.length === 1 ? "" : "s"} · ${pageCount} pages`;
  details.appendChild(summary);
  for (const source of sources) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary document-source-button";
    button.textContent = `${source.name} · ${source.pages.length} pages`;
    button.addEventListener("click", () => showDocumentSource(source.id, source.pages[0].number));
    details.appendChild(button);
  }
  target.appendChild(details);
}

function appendDocumentCoverage(target, progress) {
  if (!target || !isValidDocumentAnalysisProgress(progress)) return;
  const note = document.createElement("p");
  note.className = "document-coverage";
  note.textContent = progress.totalBatches === 0
    ? `Document inventory · ${progress.totalDocuments} PDFs, ${progress.sourcePages} pages available`
    : `Document coverage · ${progress.completedDocuments}/${progress.totalDocuments} PDFs, ${progress.processedPages}/${progress.sourcePages} pages processed${progress.failedBatches ? ` · ${progress.failedBatches} incomplete batches` : ""}`;
  target.appendChild(note);
}

function showDocumentSource(documentId, pageNumber) {
  const source = state.documents.find((entry) => entry.id === documentId);
  const index = source?.pages.findIndex((page) => page.number === pageNumber) ?? -1;
  if (index < 0) return;
  const page = source.pages[index];
  const dialog = el("documentSourceDialog");
  el("documentSourceTitle").textContent = source.name;
  el("documentSourcePage").textContent = `Page ${page.number} of ${source.pages.length}`;
  const image = el("documentSourceImage");
  image.hidden = !page.image;
  if (page.image) image.src = `data:image/png;base64,${page.image}`;
  else image.removeAttribute("src");
  el("documentSourceText").textContent = page.text || "No native PDF text was available for this page.";
  const previous = el("documentSourcePrevious");
  const next = el("documentSourceNext");
  previous.disabled = index === 0;
  next.disabled = index === source.pages.length - 1;
  previous.onclick = () => showDocumentSource(documentId, source.pages[index - 1]?.number);
  next.onclick = () => showDocumentSource(documentId, source.pages[index + 1]?.number);
  if (!dialog.open) dialog.showModal();
}

function renderPreview() {
  const preview = el("preview");
  preview.replaceChildren();

  if (!state.images.length && !state.pdfs.length) {
    preview.classList.remove("has-items");
    return;
  }

  preview.classList.add("has-items");
  const renderItem = (attachment, kind, index) => {
    const figure = document.createElement("figure");
    figure.className = `attachment-item attachment-${kind.toLowerCase()}`;
    figure.setAttribute("role", "listitem");

    if (kind === "Image") {
      const image = document.createElement("img");
      image.src = attachment.dataUrl;
      image.alt = "";
      figure.appendChild(image);
    }

    const caption = document.createElement("figcaption");
    const kindLabel = document.createElement("span");
    kindLabel.className = "attachment-kind";
    kindLabel.textContent = kind;
    const name = document.createElement("span");
    name.className = "attachment-name";
    // Filenames are untrusted input, so inventory text is never interpolated
    // into HTML even though local previews may contain user-selected content.
    name.textContent = attachment.name;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "secondary attachment-remove";
    remove.textContent = "Remove";
    remove.setAttribute("aria-label", `Remove ${attachment.name}`);
    remove.disabled = state.requestInProgress;
    remove.addEventListener("click", () => {
      if (state.requestInProgress || state.storageLoading) return;
      const removalIndex = Array.from(preview.querySelectorAll(".attachment-remove")).indexOf(remove);
      const collection = kind === "Image" ? state.images : state.pdfs;
      collection.splice(index, 1);
      renderPreview();
      setDropLabel();
      updateSendState();
      renderModelMeta();
      // Rebuilding removes the clicked control; preserve a useful focus target.
      const remaining = preview.querySelectorAll(".attachment-remove");
      (remaining[Math.min(removalIndex, remaining.length - 1)] || el("attachmentToggle")).focus();
    });
    caption.append(kindLabel, name, remove);
    figure.appendChild(caption);
    preview.appendChild(figure);
  };

  state.images.forEach((image, index) => renderItem(image, "Image", index));
  state.pdfs.forEach((pdf, index) => renderItem(pdf, "PDF", index));
}

function attachmentSummary(images = state.images, pdfs = state.pdfs) {
  const parts = [];
  if (images.length) parts.push(`${images.length} image${images.length === 1 ? "" : "s"}`);
  if (pdfs.length) parts.push(`${pdfs.length} PDF${pdfs.length === 1 ? "" : "s"}`);
  return parts.join(" and ");
}

function setDropLabel() {
  const summary = attachmentSummary();
  el("dropLabel").textContent = summary
    ? `${summary} attached`
    : "Drop images or PDFs here, click to browse, or paste images in the message box";
  el("dropHint").textContent = summary
    ? state.pdfs.length ? "PDF pages will be prepared when you send." : "Ready to send with your next prompt."
    : "PNG, JPG, WEBP, GIF, PDF (up to 32 pages)";
  const open = !el("attachmentTray").hidden;
  el("attachmentToggle").textContent = summary
    ? `${open ? "Hide" : "Show"} ${summary} attached`
    : open ? "Hide files" : "+ Attach";
  el("attachmentToggle").setAttribute("aria-label", summary
    ? `${open ? "Hide" : "Show"} ${summary} attached` : "Add images or PDF");
  updateSendState();
}

function setAttachmentTrayOpen(open) {
  const tray = el("attachmentTray");
  const toggle = el("attachmentToggle");
  // Auto-collapse may follow file selection with focus still inside the tray.
  // Move it before hiding so keyboard focus never stays in hidden content.
  if (!open && tray.contains(document.activeElement)) toggle.focus();
  tray.hidden = !open;
  toggle.setAttribute("aria-expanded", String(open));
  setDropLabel();
}

function isGptOssModel(modelName, info) {
  const family = String(info?.details?.family || "");
  return /gpt[- ]?oss/i.test(modelName) || /gpt[- ]?oss/i.test(family);
}

function supportsThinking(info) {
  const capabilities = Array.isArray(info?.capabilities) ? info.capabilities : [];
  const values = Array.isArray(info?.thinking?.values) ? info.thinking.values : [];
  // Ollama uses [false] to explicitly report that the think request field is
  // unavailable, even if older or imported metadata claims the capability.
  return capabilities.includes("thinking") && !(values.length === 1 && values[0] === false);
}

function renderThinkOptions(modelName, info) {
  const select = el("thinkMode");
  const control = el("thinkingControl");
  const supported = supportsThinking(info);
  control.hidden = !supported;
  control.parentElement.classList.toggle("has-thinking", supported);
  select.disabled = state.requestInProgress || !supported;

  if (!supported) {
    select.replaceChildren();
    return;
  }

  const gptOss = isGptOssModel(modelName, info);
  const selected = state.thinkMode || "auto";
  const reportedValues = Array.isArray(info?.thinking?.values) ? info.thinking.values : [];
  let options;

  if (reportedValues.length) {
    options = [["auto", "Thinking: Auto"]];
    for (const value of reportedValues) {
      if (value === false) options.push(["off", "Thinking: Off"]);
      else if (value === true) options.push(["on", "Thinking: On"]);
      else if (typeof value === "string" && value.trim()) {
        const normalized = value.trim();
        const label = normalized.replace(/[-_]+/g, " ").replace(/^./, (character) => character.toUpperCase());
        options.push([normalized, `Thinking: ${label}`]);
      }
    }
  } else {
    options = gptOss
      ? [
          ["auto", "Thinking: Auto"],
          ["low", "Thinking: Low"],
          ["medium", "Thinking: Medium"],
          ["high", "Thinking: High"],
        ]
      : [
          ["auto", "Thinking: Auto"],
          ["off", "Thinking: Off"],
          ["on", "Thinking: On"],
        ];
  }

  select.innerHTML = "";
  for (const [value, label] of options) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    select.appendChild(option);
  }

  let reportedDefault = info?.thinking?.default;
  if (reportedDefault === true) reportedDefault = "on";
  if (reportedDefault === false) reportedDefault = "off";
  const fallback = options.some(([value]) => value === reportedDefault)
    ? reportedDefault
    : gptOss && !reportedValues.length ? "medium" : "auto";
  select.value = options.some(([value]) => value === selected) ? selected : fallback;
  state.thinkMode = select.value;
  const modelSummary = el("modelSummary");
  if (modelSummary) {
    modelSummary.textContent = `${modelName} · Thinking: ${state.thinkMode}`;
    modelSummary.title = modelSummary.textContent;
  }

  const hint = el("thinkHint");
  if (hint) {
    hint.textContent = gptOss
      ? "GPT-OSS uses Low, Medium, or High. Auto maps to Medium here."
      : "Auto lets the model decide. Off and On are best for Qwen-style models.";
  }
}

function getThinkPayload(modelName, info) {
  if (!supportsThinking(info)) return undefined;

  const mode = state.thinkMode;
  const reportedValues = Array.isArray(info?.thinking?.values) ? info.thinking.values : [];
  if (reportedValues.length) {
    if (mode === "off" && reportedValues.includes(false)) return false;
    if (mode === "on" && reportedValues.includes(true)) return true;
    if (reportedValues.includes(mode)) return mode;
    return undefined;
  }

  if (isGptOssModel(modelName, info)) {
    if (mode === "low" || mode === "medium" || mode === "high") {
      return mode;
    }
    return "medium";
  }

  if (mode === "off") return false;
  if (mode === "on") return true;
  return undefined;
}

function cleanThinkingText(text) {
  if (!text) return "";
  return String(text)
    .replace(/^<think>\s*/i, "")
    .replace(/\s*<\/think>\s*$/i, "")
    .trim();
}

function buildPolishMessages(messages, thinking, promptText) {
  return [
    {
      role: "system",
      content:
        "You are polishing a local model response for the user. Return only the final answer. Do not include reasoning, labels, or analysis. If the answer should be JSON, output valid JSON only.",
    },
    ...messages,
    {
      role: "assistant",
      content: `Hidden reasoning transcript:\n${cleanThinkingText(thinking)}`,
    },
    {
      role: "user",
      content:
        `Write the final answer only for this request. Keep it concise and polished.\n\nUser request:\n${promptText}`,
    },
  ];
}

async function polishFinalAnswer(model, messages, thinking, promptText) {
  const polishMessages = buildPolishMessages(messages, thinking, promptText);
  debugLog("polish_start", {
    requestId: state.activeRequestId,
    promptChars: promptText.length,
    thinkingChars: cleanThinkingText(thinking).length,
  });

  // The first pass already consumed the source documents and produced the
  // reasoning being polished. Reattaching document pages here would repeat the
  // expensive vision prefill without adding evidence to this formatting pass.
  const result = await fetchChatOnce(model, polishMessages, false, { mode: "none" });
  debugLog("polish_complete", {
    requestId: state.activeRequestId,
    replyChars: result.content.length,
    thinkingChars: result.thinking.length,
  });
  return result;
}

function pdfPreparationStatus(pdf, index, count) {
  return `Preparing ${pdf.name} (${index} of ${count})…`;
}

function formatGenerationElapsed(seconds) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  return hours ? `${hours}h${minutes}m${remainder}s`
    : minutes ? `${minutes}m${remainder}s` : `${remainder}s`;
}

function appendThinkingPreview(preview, text) {
  // Parse each new character once. Fence state survives chunk boundaries and
  // long code blocks, while unfinished prose stays within 2048 UTF-16 units.
  for (const character of text) {
    if (character === "\n" || character === "\r") {
      const fenceLine = preview.markerRun >= 3;
      if (fenceLine) {
        if (!preview.fence) {
          preview.fence = preview.marker;
          preview.fenceLength = preview.markerRun;
        } else if (preview.marker === preview.fence && preview.markerRun >= preview.fenceLength
          && preview.fenceTailWhitespace) {
          preview.fence = "";
          preview.fenceLength = 0;
        }
      }
      // A closing fence is authoritative only after its entire line arrives:
      // shorter runs and runs followed by code must leave suppression active.
      const suppressed = Boolean(preview.fence) || fenceLine;
      preview.marker = "";
      preview.markerRun = 0;
      preview.lineIndent = 0;
      preview.lineBody = false;
      preview.fenceTailWhitespace = true;
      if (suppressed) {
        preview.buffer = "";
        preview.unsuitable = false;
        continue;
      }
    } else if (!preview.lineBody) {
      // Fence markers must start a line with at most three leading spaces.
      // Retain the complete opening run length across arbitrary stream chunks.
      if (preview.marker) {
        if (character === preview.marker) {
          preview.markerRun++;
          continue;
        }
        preview.lineBody = true;
      } else if (character === " " && preview.lineIndent < 3) {
        preview.lineIndent++;
        continue;
      } else if (character === "`" || character === "~") {
        preview.marker = character;
        preview.markerRun = 1;
        preview.unsuitable = true;
        continue;
      } else {
        preview.lineBody = true;
      }
    }
    if (preview.markerRun >= 3) {
      if (character !== " " && character !== "\t") preview.fenceTailWhitespace = false;
      continue;
    }
    if (preview.fence) continue;
    if (character === "`" || character === "~") preview.unsuitable = true;
    if (preview.buffer.length + character.length <= 2048) preview.buffer += character;
    else preview.unsuitable = true;
    if (!/[.!?。！？]/u.test(character)) continue;

    const sentence = preview.buffer.replace(/\s+/gu, " ").trim();
    // This is a readability filter, not a redaction boundary. All model text
    // still goes through the shared literal-text status sink, never Markdown.
    if (!preview.unsuitable && /\p{L}/u.test(sentence)
      && !/[<>{}`=;]/u.test(sentence) && !/^(?:[-*#]|\d+[.)])/u.test(sentence)) {
      let excerpt = Array.from(sentence).slice(0, 160).join("");
      if (excerpt.length < sentence.length) {
        const lastSpace = excerpt.lastIndexOf(" ");
        if (lastSpace > 80) excerpt = excerpt.slice(0, lastSpace);
        excerpt = `${excerpt.trimEnd()}…`;
      }
      preview.candidate = excerpt;
    }
    preview.buffer = "";
    preview.unsuitable = false;
  }
}

function updateDocumentProgress(progress, activity) {
  const session = state.generationSession;
  if (!session) return;
  const previous = session.documentProgress;
  // Repeated polls do not prove the batch advanced. Failed batches do advance
  // the work queue, even when the successful coverage counters stay at zero.
  if (!previous || previous.phase !== progress.phase
    || previous.completedBatches !== progress.completedBatches
    || previous.failedBatches !== progress.failedBatches) {
    session.documentProgressChangedAt = Date.now();
  }
  session.documentProgress = progress;
  // Per-document progress is transient and must not change saved coverage.
  const fields = ["documentIndex", "totalDocuments", "batchIndex", "totalDocumentBatches"];
  session.documentActivity = activity && fields.every(key => Number.isSafeInteger(activity[key]) && activity[key] > 0)
    && activity.documentIndex <= activity.totalDocuments && activity.batchIndex <= activity.totalDocumentBatches ? activity : undefined;
}

function renderGenerationStatus() {
  const session = state.generationSession;
  if (!session || session.reconnecting || state.stopRequested) return;
  const seconds = Math.max(1, Math.round((Date.now() - state.generationLastChunkAt) / 1000));
  const elapsed = formatGenerationElapsed(seconds);
  const backendLabel = state.activeInference?.backend === "llama.cpp" ? "llama.cpp" : "Ollama";
  if (state.generationPingFailures >= 2) {
    setBusy(true, `Cannot reach ${backendLabel} — no new model output for ${elapsed}`);
  } else if (session.phase === "waiting" && session.documentQueued) {
    setBusy(true, `Waiting for another PDF analysis to finish (${elapsed})`);
  } else if (session.phase === "waiting" && session.documentProgress?.phase === "extracting") {
    const progress = session.documentProgress;
    const attempted = progress.completedBatches + progress.failedBatches;
    const batchElapsed = formatGenerationElapsed(Math.floor((Date.now() - session.documentProgressChangedAt) / 1000));
    const activity = session.documentActivity;
    const document = activity ? `PDF ${activity.documentIndex}/${activity.totalDocuments}, batch ${activity.batchIndex}/${activity.totalDocumentBatches} — ` : "";
    const cachedOnly = activity?.cachedOnly === true;
    const failures = progress.failedBatches ? `, ${progress.completedBatches} complete, ${progress.failedBatches} ${cachedOnly ? "unavailable" : "failed"}` : "";
    const stage = cachedOnly ? "Using available PDF evidence" : "Analyzing PDFs";
    setBusy(true, `${stage} — ${document}${attempted}/${progress.totalBatches} batches ${cachedOnly ? "checked" : "attempted"}${failures}, ${progress.completedDocuments}/${progress.totalDocuments} documents complete (${batchElapsed} since last batch update)`);
  } else if (session.phase === "waiting" && session.documentProgress?.phase === "aggregating") {
    const aggregationElapsed = formatGenerationElapsed(Math.floor((Date.now() - session.documentProgressChangedAt) / 1000));
    setBusy(true, `Combining document evidence… (${aggregationElapsed} elapsed)`);
  } else if (Date.now() - state.generationLastChunkAt >= 8000) {
    setBusy(true, session.phase === "waiting"
      ? `Waiting for ${backendLabel} — no model output yet (${elapsed})`
      : `Waiting for more ${session.phase === "thinking" ? "reasoning" : "answer text"} — no new output for ${elapsed}`);
  } else {
    const preview = session.preview;
    // Keep the latest candidate while throttled; health/poll callbacks can
    // publish it later without a separate timer or per-token announcements.
    if (session.phase === "thinking" && preview.candidate !== preview.shown
      && Date.now() - preview.shownAt >= 2000) {
      preview.shown = preview.candidate;
      preview.shownAt = Date.now();
    }
    setBusy(true, session.phase === "waiting" ? `Waiting for ${backendLabel}…`
      : session.phase === "thinking" ? (preview.shown ? `Thinking: ${preview.shown}` : "Thinking…") : "Generating answer…");
  }
}

function beginGenerationMonitor() {
  stopGenerationMonitor();
  // Identity guards prevent a slow health check from updating a later send.
  const session = {
    phase: "waiting", reconnecting: false, pinging: false,
    preview: { buffer: "", fence: "", fenceLength: 0, marker: "", markerRun: 0,
      lineIndent: 0, lineBody: false, fenceTailWhitespace: true, unsuitable: false,
      candidate: "", shown: "", shownAt: -Infinity },
  };
  state.generationSession = session;
  state.generationActive = true;
  state.generationLastChunkAt = Date.now();
  state.generationPingFailures = 0;

  state.generationTimer = setInterval(async () => {
    if (state.generationSession !== session) return;

    const idleMs = Date.now() - state.generationLastChunkAt;
    const idleSeconds = Math.max(1, Math.round(idleMs / 1000));

    if (idleMs >= 8000) {
      debugLog("generation_idle", {
        requestId: state.activeRequestId,
        idleSeconds,
      });
    }

    renderGenerationStatus();
    // Do not accumulate overlapping health checks when the endpoint is slow.
    if (session.pinging) return;
    session.pinging = true;
    try {
      const res = await fetch(state.activeJobId ? `/api/chat/jobs/${encodeURIComponent(state.activeJobId)}?offset=${state.activeJobOffset || 0}` : "/api/inference/models", { cache: "no-store" });
      if (state.generationSession !== session) return;
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      state.generationPingFailures = 0;
    } catch {
      if (state.generationSession !== session) return;
      state.generationPingFailures += 1;
      debugLog("ollama_ping_failed", {
        requestId: state.activeRequestId,
        idleSeconds,
        failures: state.generationPingFailures,
      });
    } finally {
      session.pinging = false;
      if (state.generationSession === session) renderGenerationStatus();
    }
  }, 5000);
}

function touchGeneration(phase, thinking = "", renderNow = true) {
  const session = state.generationSession;
  if (!session) return;
  state.generationLastChunkAt = Date.now();
  if (phase === "thinking" || phase === "answer") {
    // Answer generation is monotonic: late reasoning still proves activity,
    // but must never revive a removed preview or change the visible phase.
    if (session.phase !== "answer") {
      session.phase = phase;
      if (phase === "thinking") appendThinkingPreview(session.preview, thinking);
      else session.preview = null;
    }
    // Actual model output is stronger evidence of activity than a failed ping.
    state.generationPingFailures = 0;
    if (renderNow) renderGenerationStatus();
  }
}

function stopGenerationMonitor() {
  state.generationActive = false;
  state.generationSession = null;
  if (state.generationTimer) {
    clearInterval(state.generationTimer);
    state.generationTimer = null;
  }
}

function endGenerationMonitor(statusText = "Done.") {
  stopGenerationMonitor();
  setBusy(false, statusText);
}

function supportsVision(info, modelName = "") {
  if (info?.capabilitiesKnown === false) return false;
  if (info?.backend === "llama.cpp") return info.capabilities?.includes("vision") === true;
  const capabilities = info?.capabilities || [];
  if (Array.isArray(capabilities) && capabilities.includes("vision")) {
    return true;
  }
  return /vision|vl|llava|gemma3/i.test(modelName);
}

function formatCapabilities(info, modelName) {
  const capabilities = Array.isArray(info?.capabilities) ? info.capabilities : [];
  if (!capabilities.length) {
    return supportsVision(info, modelName) ? ["vision"] : ["text"];
  }
  return capabilities;
}

const MODEL_CAPABILITY_DETAILS = {
  completion: {
    label: "Text generation",
    description: "Understands prompts and generates text responses.",
  },
  vision: {
    label: "Vision",
    description: "Accepts images with text and can answer questions about what they contain.",
  },
  tools: {
    label: "Tool calling",
    description: "Can request function calls when an app provides tools. Hypermania does not currently provide callable tools.",
  },
  thinking: {
    label: "Thinking",
    description: "Can return reasoning separately from its final response.",
  },
  embedding: {
    label: "Embeddings",
    description: "Creates numeric representations for search and similarity workflows.",
  },
  insert: {
    label: "Text insertion",
    description: "Can generate text that fits between a supplied prefix and suffix.",
  },
};

function renderModelCapabilities() {
  const modelName = el("model").value;
  const info = state.modelInfo.get(modelName);
  const backendLabel = info?.backend === "llama.cpp" || state.inferenceBackend === "llama.cpp" ? "llama.cpp" : "Ollama";
  const summary = el("modelCapabilitiesSummary");
  const list = el("modelCapabilitiesList");
  list.replaceChildren();

  if (!modelName) {
    summary.textContent = "No model is selected.";
    return;
  }

  if (!info || info.capabilitiesKnown === false) {
    summary.textContent = state.modelInfoErrors.has(modelName)
      ? `${backendLabel} could not provide capability details for ${modelName}.`
      : `Loading capabilities reported by ${backendLabel} for ${modelName}…`;
    return;
  }

  // Use only the server's reported list here. Filename heuristics are useful for
  // attachment safeguards, but would overstate what the model advertises.
  const capabilities = [...new Set(
    (Array.isArray(info.capabilities) ? info.capabilities : [])
      .filter((capability) => typeof capability === "string" && capability.trim())
      .map((capability) => capability.trim().toLowerCase().slice(0, 64))
  )].slice(0, 24);
  summary.textContent = capabilities.length
    ? `Capabilities reported by ${backendLabel} for ${modelName}.`
    : `${backendLabel} did not report any capabilities for ${modelName}. This does not necessarily mean the model has none.`;

  for (const capability of capabilities) {
    const details = MODEL_CAPABILITY_DETAILS[capability] || {
      label: capability.replace(/[-_]+/g, " ").replace(/^./, (character) => character.toUpperCase()),
      description: "Reported by the model server; Hypermania does not have a specific description for this capability yet.",
    };
    const item = document.createElement("li");
    const heading = document.createElement("h3");
    const description = document.createElement("p");
    heading.textContent = details.label;
    description.textContent = details.description;
    item.append(heading, description);
    list.appendChild(item);
  }
}

function openModelCapabilities() {
  const model = el("model").value;
  if (model && !state.modelInfo.has(model) && state.modelInfoErrors.delete(model)) {
    renderModelMeta();
  }
  renderModelCapabilities();
  if (!el("modelCapabilitiesDialog").open) el("modelCapabilitiesDialog").showModal();
  el("closeModelCapabilities").focus();

  // Reopening after a failure retries, while the loading set prevents a second
  // request when background model annotation is already fetching this model.
  if (model && (!state.modelInfo.has(model) || state.modelInfoErrors.has(model)) && !state.modelInfoLoading.has(model)) {
    refreshModelInfo(model, true);
  }
}

function renderModelMeta() {
  const container = el("modelMeta");
  container.innerHTML = "";

  const modelName = el("model").value;
  const info = state.modelInfo.get(modelName);
  const modelSummary = el("modelSummary");
  if (modelSummary) {
    modelSummary.textContent = modelName
      ? `${state.inferenceBackend === "llama.cpp" ? "llama.cpp" : "Ollama"} · ${modelName}${supportsThinking(info) ? ` · Thinking: ${state.thinkMode}` : ""}`
      : "Choose model";
    modelSummary.title = modelSummary.textContent;
  }
  const summary = document.createElement("div");
  // The selector now shows the model name in the conversation header. Keep its
  // description accessible without duplicating those labels; warnings stay visible.
  summary.className = "model-meta-summary visually-hidden";

  if (!modelName) {
    summary.textContent = "No model selected";
  } else if ((!info || info.capabilitiesKnown === false) && state.modelInfoErrors.has(modelName)) {
    summary.textContent = `${modelName} · details unavailable`;
  } else if (!info) {
    summary.textContent = `${modelName} · loading details…`;
  } else {
    const parts = [modelName];
    parts.push(supportsVision(info, modelName) ? "supports images" : "text only");

    if (info.details?.family && info.details.family !== modelName) {
      parts.push(info.details.family);
    }

    summary.textContent = parts.join(" · ");
  }

  container.appendChild(summary);

  const hasHistoricalImages = historyHasImages(state.history);
  const hasPendingAttachments = state.images.length;
  // Never imply that switching models discarded earlier images. The user must
  // choose a compatible model or explicitly start a context-free conversation.
  if ((hasHistoricalImages || hasPendingAttachments) && !supportsVision(info, modelName)) {
    const note = document.createElement("div");
    note.className = "model-meta-note warn";
    note.textContent = hasHistoricalImages
      ? `This chat contains images. ${modelName} can't continue it. Choose a vision model or start a new chat.`
      : "Attachments added, but this model cannot use image input.";
    container.appendChild(note);
    return;
  }

  const previousAssistant = [...state.history].reverse().find((message) => message.role === "assistant");
  const previousModel = previousAssistant?.model || state.activeConversation?.model;
  // A selection is only a pending handoff. Keep this note visible until the
  // next successful response records the newly selected model in history.
  if (state.history.length && previousModel && (previousModel !== modelName
    || (previousAssistant?.backend && previousAssistant.backend !== state.inferenceBackend))) {
    const note = document.createElement("div");
    note.className = "model-meta-note";
    note.textContent = `Next response: ${modelName} (${state.inferenceBackend === "llama.cpp" ? "llama.cpp" : "Ollama"}). Previous messages in this chat will be included as context.`;
    container.appendChild(note);
  }
}

async function fetchModelInfo(model) {
  const res = await fetch("/api/inference/model", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, verbose: false }),
  });

  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }

  return res.json();
}

function renderModelReadiness(message = "", retry = false) {
  el("modelReadiness").hidden = !message;
  el("modelReadinessText").textContent = message;
  el("retryModels").hidden = !retry;
  el("retryModels").disabled = !retry;
  if (state.errorRetry) renderErrorRetry(ensureErrorControls());
  updateSendState();
}

async function refreshInferenceSettings() {
  if (state.requestInProgress || state.storageLoading) {
    state.inferenceRefreshPending = true;
    return;
  }
  state.inferenceRefreshPending = false;
  try {
    const response = await fetch("/api/inference/config", { cache: "no-store", headers: { "X-Hypermania-Storage": "1" } });
    if (!response.ok) throw new Error("Configuration unavailable");
    const config = await response.json();
    // Focus reads may finish after Send. Refresh only between turns, leaving
    // the server-owned snapshot and current generation controls untouched.
    if (state.requestInProgress || state.storageLoading) { state.inferenceRefreshPending = true; return; }
    if (config.revision !== state.inferenceRevision) await loadModels();
  } catch {
    if (state.requestInProgress || state.storageLoading) { state.inferenceRefreshPending = true; return; }
    state.modelReady = false;
    renderModelReadiness("Could not refresh inference settings. Retry models or check Settings.", true);
  }
}

async function loadModels() {
  if (state.requestInProgress || state.storageLoading) return;
  const select = el("model");
  const previousModel = select.value;
  const previousBackend = state.inferenceBackend || "ollama";
  // Refreshes can overlap with older discovery/capability requests. Only the
  // newest load may populate this page's model list and capability cache.
  const loadVersion = state.modelLoadVersion = (state.modelLoadVersion || 0) + 1;
  state.modelReady = false;
  state.models = [];
  renderModelReadiness("Loading models…");
  select.innerHTML = "";
  state.modelInfo.clear();
  state.modelInfoErrors.clear();
  state.modelInfoLoading.clear();
  debugLog("load_models_start");

  try {
    const res = await fetch("/api/inference/models");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (loadVersion !== state.modelLoadVersion) return;
    state.inferenceRevision = data.revision;
    state.inferenceBackend = data.backend;
    const sameBackend = previousBackend === (data.backend || "ollama");
    if (!sameBackend) state.preferredConversationModel = "";
    const backendLabel = data.backend === "llama.cpp" ? "llama.cpp" : "Ollama";
    state.models = (Array.isArray(data.models) ? data.models : [])
      .map((m) => m?.name).filter((name) => typeof name === "string" && name.trim());

    const fallback = state.models.find((m) => /vision|llava|gemma3/i.test(m)) || state.models[0] || "";

    for (const name of state.models) {
      const option = document.createElement("option");
      option.value = name;
      option.textContent = name;
      select.appendChild(option);
    }

    if (!state.models.length) {
      renderThinkOptions("", undefined);
      renderModelMeta();
      renderModelReadiness(`No models available. Add a model in ${backendLabel}, then retry.`, true);
      setStatus(`${backendLabel} is running, but no models are installed.`);
      return;
    }

    const savedModel = (sameBackend ? previousModel || state.preferredConversationModel : "")
      || window.hypermaniaPreferences.getModel(data.backend);
    select.value = state.models.includes(savedModel) ? savedModel : fallback;
    state.modelReady = true;


    if (state.preferredConversationModel && !state.models.includes(state.preferredConversationModel)
      && (!state.errorRetry || state.errorNeedsModelRefresh)) {
      showError(
        "The saved model is not currently installed.",
        `This chat is open with ${select.value} selected instead.`
      );
    }

    await refreshModelInfo(select.value, true);
    if (loadVersion !== state.modelLoadVersion) return;
    renderThinkOptions(select.value, state.modelInfo.get(select.value));
    renderModelReadiness();
    if (state.errorNeedsModelRefresh) clearError();
    setStatus(state.models.length ? `${backendLabel} is ready.` : `${backendLabel} is running, but no models are installed.`);
    debugLog("load_models_success", {
      count: state.models.length,
      selected: select.value,
    });
    annotateOptionsInBackground();
  } catch (error) {
    if (loadVersion !== state.modelLoadVersion) return;
    state.modelReady = false;
    state.models = [];
    select.innerHTML = "";
    const backendLabel = state.inferenceBackend === "llama.cpp" ? "llama.cpp" : "Ollama";
    setStatus(`${backendLabel} is unavailable. Check the connection and retry.`);
    debugLog("load_models_error", {
      message: error.message,
    });
    renderModelReadiness(`${backendLabel} unavailable. Check Settings or retry.`, true);
    renderThinkOptions(select.value, state.modelInfo.get(select.value));
    renderModelMeta();
  }
}

async function refreshModelInfo(model, immediate = false) {
  if (!model || state.modelInfoLoading.has(model)) return;
  state.modelInfoLoading.add(model);
  const loadVersion = state.modelLoadVersion;
  debugLog("model_info_start", { model });

  try {
    const info = await fetchModelInfo(model);
    if (loadVersion !== state.modelLoadVersion) return;
    if (info.revision !== undefined && info.revision !== state.inferenceRevision) throw new Error("Configuration changed");
    state.modelInfo.set(model, info);
    state.modelInfoErrors.delete(model);

    const option = [...el("model").options].find((candidate) => candidate.value === model);
    if (option) {
      const vision = supportsVision(info, model);
      option.textContent = vision ? `${model} (vision)` : `${model} (text)`;
    }
  } catch {
    if (loadVersion !== state.modelLoadVersion) return;
    // Unknown capabilities permit text, never filename-based image/thinking
    // guesses. Keep the error marker so reopening capability details can retry.
    state.modelInfo.set(model, { backend: state.inferenceBackend, capabilities: [], capabilitiesKnown: false });
    state.modelInfoErrors.add(model);
    debugLog("model_info_error", { model });
  } finally {
    if (loadVersion === state.modelLoadVersion) {
      state.modelInfoLoading.delete(model);
      // A slower request for the previous selection must not replace the current
      // model's thinking controls after the user switches models.
      if (immediate && el("model").value === model) {
        renderModelMeta();
        renderThinkOptions(model, state.modelInfo.get(model));
      }
      if (el("modelCapabilitiesDialog").open) renderModelCapabilities();
    }
  }
}

function annotateOptionsInBackground() {
  for (const option of [...el("model").options]) {
    if (state.modelInfo.has(option.value)) continue;
    refreshModelInfo(option.value).then(() => {
      if (el("model").value === option.value) {
        renderModelMeta();
        renderThinkOptions(option.value, state.modelInfo.get(option.value));
      }
    });
  }
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function isPdf(file) {
  return file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
}

async function renderPdf(pdf, attachmentIndex, attachmentCount) {
  const dataUrl = await fileToDataUrl(pdf.file);
  const response = await fetch("/api/pdf/render", {
    method: "POST",
    headers: traceHeaders(),
    body: JSON.stringify({ data: dataUrl, attachmentIndex, attachmentCount }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw publicError(
      result.error || "The PDF could not be prepared.",
      `PDF rendering failed (HTTP ${response.status}).`,
      result.requestId
    );
  }
  if (!Array.isArray(result.images) || !result.images.length) throw new Error("PDF rendering returned no pages.");

  const pageMetadata = Array.isArray(result.pages) && result.pages.length === result.images.length
    ? result.pages
    : result.images.map((_, index) => ({ pageNumber: index + 1, imageIndex: index, text: "" }));
  return {
    id: pdf.id,
    name: pdf.name,
    pages: pageMetadata.map((page, index) => ({
      number: page.pageNumber || index + 1,
      text: typeof page.text === "string" ? page.text : "",
      image: result.images[page.imageIndex ?? index],
      ...(typeof page.textTruncated === "boolean" && { textTruncated: page.textTruncated }),
    })),
  };
}

async function ingestFiles(fileList, { append = true, pasted = false } = {}) {
  if (state.requestInProgress || state.storageLoading) return;
  const files = Array.from(fileList).filter((file) => file.type.startsWith("image/") || isPdf(file));
  if (!files.length) return;

  try {
    const uploaded = [];
    const pdfs = [];
    for (const file of files) {
      if (isPdf(file)) {
        // The artifact survives a failed send in memory, so Retry can reuse the
        // completed Poppler work instead of rendering every page again.
        pdfs.push({ id: makeConversationId(), name: file.name, file, artifact: null });
        continue;
      }
      const dataUrl = await fileToDataUrl(file);
      uploaded.push({
        name: file.name,
        dataUrl,
        base64: dataUrl.split(",")[1],
      });
    }

    // Image reads can finish after Send locks the composer; discard that late
    // selection rather than changing the attachment snapshot being processed.
    if (state.requestInProgress || state.storageLoading) return;
    const nextPdfCount = append ? state.pdfs.length + pdfs.length : pdfs.length;
    if (state.documents.length + nextPdfCount > MAX_CONVERSATION_DOCUMENTS) {
      throw new Error(`A conversation can contain up to ${MAX_CONVERSATION_DOCUMENTS} PDFs. Start a new chat to attach more.`);
    }

    state.images = append ? [...state.images, ...uploaded] : uploaded;
    state.pdfs = append ? [...state.pdfs, ...pdfs] : pdfs;
    renderPreview();
    setDropLabel();
    setAttachmentTrayOpen(false);
    renderModelMeta();
    if (pasted) {
      setStatus(`Added ${uploaded.length} pasted image${uploaded.length === 1 ? "" : "s"}.`);
    } else if (pdfs.length) {
      setStatus(`${pdfs.length} PDF${pdfs.length === 1 ? " is" : "s are"} ready to send.`);
    }
  } catch (error) {
    const message = error.message || "Could not render the PDF.";
    showError("Could not add this attachment.", message);
    setStatus("Attachment could not be added.");
    debugLog("attachment_error", { message });
  }
}

function extractErrorDetails(raw) {
  let current = raw;
  for (let i = 0; i < 4; i += 1) {
    if (typeof current !== "string") break;
    try {
      const parsed = JSON.parse(current);
      current = parsed.error ?? parsed.message ?? parsed;
    } catch {
      break;
    }
  }

  if (typeof current === "object" && current) {
    if (typeof current.message === "string") return current.message;
    if (typeof current.error === "string") return current.error;
  }

  return typeof current === "string" ? current : "Unexpected Ollama error";
}

function publicError(publicMessage, diagnostic = publicMessage, referenceId = "", ollamaError = "", upstreamStatus) {
  const error = new Error(diagnostic);
  error.publicMessage = publicMessage;
  error.referenceId = referenceId;
  // Keep upstream text separate from Error.message and all lifecycle log fields.
  error.ollamaError = window.hypermaniaOllamaErrors.normalizeOllamaError(ollamaError);
  error.upstreamStatus = upstreamStatus;
  return error;
}

function apiResponseError(raw, fallback, status) {
  let payload = {};
  try {
    payload = JSON.parse(raw);
  } catch {
    // Raw HTML and proxy text are diagnostic data, not safe UI copy.
  }
  return publicError(
    typeof payload.error === "string" ? payload.error : fallback,
    extractErrorDetails(raw) || `HTTP ${status}`,
    typeof payload.requestId === "string" ? payload.requestId : ""
  );
}

function imageSupportHint(modelName) {
  const supported = [...state.modelInfo.entries()]
    .filter(([name, info]) => supportsVision(info, name))
    .map(([name]) => name);

  if (supported.length) {
    return `Try one of the vision-capable models already installed: ${supported.join(", ")}.`;
  }

  return `Install a vision model such as gemma3, llama4, qwen2.5-vl, or another multimodal Ollama model, then refresh the model list.`;
}

function requestResponseStop() {
  if (!state.activeJobId || state.stopRequested) return;
  state.stopRequested = true;
  if (state.recovery) rememberRecovery({ stopRequested: true });
  if (state.generationSession) state.generationSession.reconnecting = true;
  setBusy(true, "Stopping response…");
  state.wakeChatPoll?.();
}

async function streamChat(model, messages, thinkValue, documentContext = {}, renderOutput = true) {
  let documentAnalysis;
  const resumedJobId = state.resumeJobId;
  state.resumeJobId = null;
  const requestBody = resumedJobId ? null : buildRequestBody(model, messages, thinkValue, true, documentContext);
  // A stage keeps its ID even if its creation acknowledgment is lost. Retrying
  // this exact request can recover the retained job without duplicate inference.
  let jobId = resumedJobId || (state.recovery
    ? (renderOutput ? state.recovery.id : state.recovery.finalJobId)
    : makeConversationId());
  if (requestBody) {
    requestBody.jobId = jobId;
    requestBody.keepWorking = state.activeKeepWorking;
    // Associate the job with the acknowledged prompt, including prepared
    // attachments. Never publish progress for an unsaved draft or a new revision.
    if (state.activeSavedChat) requestBody.savedChat = state.activeSavedChat;
    if (documentContext.mode === "analysis" && state.activeSavedChat) requestBody.documentAnalysis = { mode: documentContext.cachedOnly ? "cached" : "all" };
    if (state.recovery) rememberRecovery({ jobId, stage: renderOutput ? "main" : "final", accepted: false });
  }
  if (renderOutput && requestBody) {
    // Record the main request before any fallback or polish stage replaces its inputs.
    state.lastChatRequest = {
      atEpochMs: Date.now(),
      requestId: state.activeRequestId,
      backend: state.activeInference?.backend ?? null,
      // Keep the constructed body so the export reflects the actual send,
      // including any document excerpts selected for this particular follow-up.
      body: requestBody,
    };
  }
  state.activeJobId = jobId;
  state.activeJobOffset = 0;
  if (renderOutput) setBusy(true, state.activeInference?.backend === "llama.cpp" ? "Waiting for llama.cpp…" : "Waiting for Ollama…");
  else setBusy(true);
  try {
    let started = resumedJobId ? { id: resumedJobId } : null;
    const serializedBody = requestBody && JSON.stringify(requestBody);
    while (!started) {
      try {
        started = await fetchJobUpdate("/api/chat/jobs", {
          method: "POST", headers: traceHeaders(), body: serializedBody,
        });
      } catch (error) {
        if (error.retryable === false) throw error;
        showReconnecting();
        await waitForNextPoll();
      }
    }
    if (!started.id) throw new Error("Hypermania did not return a response ID.");
    jobId = started.id;
    if (!resumedJobId && state.recovery) rememberRecovery({ jobId, accepted: true });

    debugLog("stream_started", {
      requestId: state.activeRequestId,
      jobId,
      model,
      thinkValue: thinkValue === undefined ? "default" : String(thinkValue),
    });

    let buffer = "";
    let full = "";
    let thinkingFull = "";
    let sawFirstChunk = false;
    // Reasoning can arrive one token per chunk; record the phase transition once
    // instead of producing a diagnostic log entry for every token.
    let reportedThinkingStart = false;
    let offset = 0;

    function consumeBufferedLines(includeTrailing = false) {
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (line) {
          let chunk;
          try {
            chunk = JSON.parse(line);
          } catch {
            // ignore malformed partial chunks
            chunk = null;
          }
          if (chunk) {
            if (chunk.error) {
              throw publicError("The model request failed.", "Ollama reported a generation error.", "", chunk.error);
            }
            if (chunk.message?.thinking) {
              thinkingFull += chunk.message.thinking;
              if (renderOutput) touchGeneration("thinking", chunk.message.thinking, false);
              if (!reportedThinkingStart) {
                reportedThinkingStart = true;
                debugLog("stream_thinking_seen", {
                  requestId: state.activeRequestId,
                  chars: thinkingFull.length,
                });
              }
            }
            if (chunk.message?.content) {
              const isFirstAnswerChunk = !sawFirstChunk;
              if (renderOutput && !sawFirstChunk && state.assistantWait) {
                state.assistantWait.remove();
                state.assistantWait = null;
                state.assistantWaitLabel = null;
                state.assistantPendingBubble?.classList.remove("is-pending");
              }
              sawFirstChunk = true;
              full += chunk.message.content;
              if (renderOutput && state.assistantPre) {
                setAssistantAnswerText(state.assistantPre, full);
              }
              if (renderOutput) touchGeneration("answer", "", false);
              if (isFirstAnswerChunk) {
                debugLog("stream_answer_seen", {
                  requestId: state.activeRequestId,
                  chars: full.length,
                });
              }
            }
          }
        }
        newlineIndex = buffer.indexOf("\n");
      }

      if (includeTrailing) {
        const trailing = buffer.trim();
        buffer = "";
        if (trailing) {
          let chunk;
          try {
            chunk = JSON.parse(trailing);
          } catch {
            chunk = null;
          }

          if (chunk?.error) throw publicError("The model request failed.", "Ollama reported a generation error.", "", chunk.error);
          if (chunk?.message?.thinking) {
            thinkingFull += chunk.message.thinking;
            if (renderOutput) touchGeneration("thinking", chunk.message.thinking, false);
            if (!reportedThinkingStart) {
              reportedThinkingStart = true;
              debugLog("stream_thinking_seen", {
                requestId: state.activeRequestId,
                chars: thinkingFull.length,
              });
            }
          }
          if (chunk?.message?.content) {
            if (renderOutput && !sawFirstChunk && state.assistantWait) {
              state.assistantWait.remove();
              state.assistantWait = null;
              state.assistantWaitLabel = null;
              state.assistantPendingBubble?.classList.remove("is-pending");
            }
            sawFirstChunk = true;
            full += chunk.message.content;
            if (renderOutput && state.assistantPre) setAssistantAnswerText(state.assistantPre, full);
            if (renderOutput) touchGeneration("answer", "", false);
          }
        }
      }
    }

    async function waitForNextPoll() {
      await new Promise((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          document.removeEventListener("visibilitychange", finish);
          if (state.wakeChatPoll === finish) state.wakeChatPoll = null;
          resolve();
        };
        const timer = setTimeout(finish, document.hidden ? CHAT_JOB_HIDDEN_POLL_MS : CHAT_JOB_POLL_MS);
        state.wakeChatPoll = finish;
        document.addEventListener("visibilitychange", finish, { once: true });
      });
    }

    function showReconnecting() {
      // Connectivity failures do not prove the model stopped. Retain this stage
      // and all provisional UI until the server confirms a terminal outcome.
      if (state.generationSession) state.generationSession.reconnecting = true;
      setBusy(true, state.stopRequested
        ? "Stop pending — reconnecting to response…"
        : document.hidden ? "Response continues in the background…" : "Reconnecting to response…");
    }

    async function fetchJobUpdate(url, options = {}) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), CHAT_JOB_FETCH_TIMEOUT_MS);
      try {
        const response = await fetch(url, { cache: "no-store", headers: traceHeaders(), ...options, signal: controller.signal });
        if (!response.ok) {
          const body = await response.text();
          const responseError = apiResponseError(body, "The response could not be retrieved.", response.status);
          responseError.retryable = response.status >= 500;
          responseError.status = response.status;
          if (url === "/api/chat/jobs" && responseError.referenceId) {
            // A structured application rejection (for example retained-job
            // capacity) is definitive. Only ambiguous transport/proxy failures
            // should keep retrying creation with the same stage ID.
            responseError.retryable = false;
          }
          throw responseError;
        }
        return await response.json();
      } finally {
        clearTimeout(timeout);
      }
    }

    // During reload the original POST can still be reaching the server. Try
    // the read briefly in that case, without ever issuing a second POST.
    let pendingAdmission = resumedJobId && !state.recovery?.accepted ? 3 : 0;
    while (true) {
      let update;
      try {
        if (state.stopRequested) {
          // Repeat cancellation after an ambiguous disconnect. The endpoint is
          // idempotent, and polling decides whether Stop or completion won.
          await fetchJobUpdate(`/api/chat/jobs/${encodeURIComponent(jobId)}/cancel`, { method: "POST" });
        }
        update = await fetchJobUpdate(`/api/chat/jobs/${encodeURIComponent(jobId)}?offset=${offset}`);
        if (pendingAdmission && state.recovery) rememberRecovery({ accepted: true });
        pendingAdmission = 0;
        if (state.generationSession) {
          state.generationSession.reconnecting = state.stopRequested;
        } else {
          // Follow-up jobs run after the first-pass monitor stops. A successful
          // poll must replace their reconnect label as well.
          setBusy(true, state.stopRequested ? "Stopping response…" : "Generating final answer…");
        }
      } catch (error) {
        if (error.status === 404 && pendingAdmission > 0) pendingAdmission--;
        else if (error.retryable === false) throw error;
        showReconnecting();
        await waitForNextPoll();
        continue;
      }

      if (!Number.isInteger(update.offset) || update.offset < offset || typeof update.data !== "string") {
        throw new Error("Hypermania returned an invalid response update.");
      }
      offset = update.offset;
      state.activeJobOffset = offset;
      if (state.generationSession) state.generationSession.documentQueued = update.documentActivity?.queued === true;
      if (update.documentProgress && isValidDocumentAnalysisProgress(update.documentProgress)) {
        updateDocumentProgress(update.documentProgress, update.documentActivity);
        if (["complete", "partial"].includes(update.documentProgress.phase)) documentAnalysis = update.documentProgress;
      }
      if (update.status === "canceled") {
        const error = new Error("Response stopped.");
        error.name = "ChatCanceledError";
        throw error;
      }
      buffer += update.data;
      consumeBufferedLines(update.status === "complete" || update.status === "failed");
      // Publish once per poll so recovered batches show their latest sentence.
      if (renderOutput) renderGenerationStatus();

      if (renderOutput && state.assistantPre && !sawFirstChunk) {
        setAssistantAnswerText(state.assistantPre, "");
        scrollMessagesToBottom();
      }
      if (update.status === "failed") {
        const error = publicError(
          update.error || "The model request failed.",
          update.error || "The model request failed.",
          update.requestId, update.ollamaError, update.upstreamStatus
        );
        error.canUsePartial = update.canUsePartial === true;
        throw error;
      }
      if (update.status === "complete") break;
      await waitForNextPoll();
    }

    if (renderOutput && state.assistantWait) {
      state.assistantWait.remove();
      state.assistantWait = null;
      state.assistantWaitLabel = null;
    }

    if (renderOutput) state.assistantPendingBubble?.classList.remove("is-pending");

    if (renderOutput && state.assistantPre) {
      const cleanedThinking = cleanThinkingText(thinkingFull);
      if (full) {
        setAssistantAnswerText(state.assistantPre, full);
      } else if (cleanedThinking) {
        setAssistantAnswerText(state.assistantPre, "(The model completed its reasoning but returned no final answer.)");
      } else {
        setAssistantAnswerText(state.assistantPre, "(Model returned no visible answer.)");
      }
      scrollMessagesToBottom();
    }

    return { content: full, thinking: cleanThinkingText(thinkingFull), ...(documentAnalysis && { documentAnalysis }) };
  } finally {
    state.activeJobId = null;
    state.wakeChatPoll = null;
    setBusy(true);
  }
}

async function fetchChatOnce(model, messages, thinkValue, documentContext = {}) {
  // Follow-up generation needs the same retention and Stop semantics as the
  // first pass, without replacing the visible first-pass text while it runs.
  const result = await streamChat(model, messages, thinkValue, documentContext, false);
  debugLog("fallback_response", {
    requestId: state.activeRequestId,
    contentChars: result.content.length,
    thinkingChars: result.thinking.length,
  });
  return result;
}

async function releaseInferenceTurn(id) {
  state.turnReleaseTasks ||= new Map();
  if (state.turnReleaseTasks.has(id)) return state.turnReleaseTasks.get(id);
  state.pendingTurnReleases ||= new Set();
  state.pendingTurnReleases.add(id);
  const task = (async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await fetch(`/api/inference/turns/${encodeURIComponent(id)}`, {
          method: "DELETE", signal: AbortSignal.timeout(10000),
        });
        if (response.ok) { state.pendingTurnReleases.delete(id); return; }
      } catch { /* Keep ambiguous cleanup failures queued for the next send. */ }
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 500));
    }
  })();
  // Focus/new-send retries can overlap the previous send's cleanup. Share one
  // in-flight task per ID; DELETE itself remains idempotent after reconnecting.
  state.turnReleaseTasks.set(id, task);
  try { await task; } finally { state.turnReleaseTasks.delete(id); }
}

function clearChatRecovery() {
  const { id } = state.recovery;
  state.recovery = null;
  state.recoverySave = null;
  window.hypermaniaChatRecovery.clear(id);
}

function rememberRecovery(changes) {
  Object.assign(state.recovery, changes);
  try {
    window.hypermaniaChatRecovery.point(state.recovery);
  } catch {
    clearChatRecovery();
  }
}

async function writeRecoveryPiece(name, value) {
  try {
    await window.hypermaniaChatRecovery.put(state.recovery.id, name, value);
    return true;
  } catch {
    // A full or disabled browser store must not stop the current response.
    clearChatRecovery();
    return false;
  }
}

async function sendChat() {
  await runChat();
}

async function runChat(recovered, cachedOnly = false) {
  if (state.pendingConversationSummary) {
    showError("Save the chat first.", "Use Retry saving to save the current transcript.");
    return;
  }
  if (state.settingsPending && !state.requestInProgress) syncSettingsPreferences();
  if (!recovered && state.modelReady === false) return;
  if (state.requestInProgress || state.storageLoading) return;
  clearError();
  el("responseNotice").hidden = true;
  el("responseNotice").textContent = "";

  // Preserve the exact draft for recovery while continuing to send the
  // whitespace-normalized prompt used by the existing request contract.
  const draftText = recovered?.turn.draftText ?? el("prompt").value;
  const prompt = draftText.trim();
  const model = recovered?.turn.model ?? el("model").value;
  const info = state.modelInfo.get(model);
  const hasImages = state.images.length > 0;
  const pendingPdfs = [...state.pdfs];
  const hasAttachments = hasImages || pendingPdfs.length > 0;
  const hasHistoricalImages = historyHasImages(state.history);
  const thinkValue = recovered ? recovered.turn.thinkValue : getThinkPayload(model, info);

  if (!recovered && !prompt && !hasAttachments) return;

  // Historical images remain part of the exact conversation context. Blocking
  // before provisional UI/history changes preserves the draft and avoids a
  // misleading request that silently omits information the user can still see.
  if (!recovered && hasHistoricalImages && !supportsVision(info, model)) {
    showError(
      "This model can't continue this chat.",
      `${model} does not support the images in earlier messages. Choose a vision-capable model or start a new chat.`
    );
    setStatus("Choose a vision-capable model or start a new chat.");
    return;
  }

  if (!recovered && hasImages && !supportsVision(info, model)) {
    const message = `The selected model, ${model}, does not support image input.`;
    const hint = imageSupportHint(model);
    showError(message, hint);
    setStatus("Choose a vision-capable model before sending images.");
    return;
  }

  const userContent = prompt || "Describe the attached image or PDF.";
  const directAttachments = state.images.map((img) => img.base64);
  const attachmentLabel = attachmentSummary(state.images, pendingPdfs);
  const lastMessage = state.history.at(-1);
  const failed = state.failedSubmission;
  const resumingSavedSubmission = recovered?.turn.submitted === true;
  // The restored composer is a retry of the same message when its content and
  // attachments match. An edited draft is a new message and keeps the old one.
  const retryingSavedSubmission = !recovered && failed && failed.message === lastMessage
    && lastMessage.content === userContent
    && failed.images.length === state.images.length && failed.images.every((image, index) => image === state.images[index])
    && failed.pdfs.length === pendingPdfs.length && failed.pdfs.every((pdf, index) => pdf === pendingPdfs[index]);
  const reuseSubmission = resumingSavedSubmission || retryingSavedSubmission;
  // Partial synthesis must refer to the exact saved task whose extraction
  // failed. Editing a draft requires a normal extraction for the new query.
  if (cachedOnly && !retryingSavedSubmission) {
    showError("The draft has changed.", "Send the updated request to extract evidence for the new question.");
    return;
  }
  const userMessage = reuseSubmission ? lastMessage : { role: "user", content: userContent };
  if (!reuseSubmission && directAttachments.length) userMessage.images = directAttachments;
  const submission = { message: userMessage, images: [...state.images], pdfs: pendingPdfs };
  // One request ID follows the complete send across every PDF render, model
  // request, retry, and client/server log entry triggered by this action.
  const requestId = recovered?.pointer.id ?? makeConversationId();
  state.activeRequestId = requestId;
  state.requestInProgress = true;
  // Follow-up generation belongs to this send, even if another tab edits Settings.
  state.activeSystemInstruction = recovered
    ? recovered.turn.systemInstruction : window.hypermaniaPreferences.getSystemInstruction();
  state.followOutput = true;
  state.composerExpanded = false;
  el("modelOptions").open = false;
  // Every generation stage in this send shares the policy chosen at submission;
  // later preference changes must not alter an already-running request.
  state.activeKeepWorking = recovered?.turn.keepWorking ?? el("keepWorking").checked;
  state.stopRequested = Boolean(recovered?.pointer.stopRequested);
  const historyStartIndex = state.history.length;
  const documentsStartIndex = state.documents.length;

  const renderedUserMessage = !reuseSubmission && addMessage(
    "user",
    hasAttachments ? `${userContent}\n\n[${attachmentLabel} attached]` : userContent
  );

  // Display the submitted text in history while the composer is locked.
  // Restore the exact editable draft if the send needs another attempt.
  el("prompt").value = "";
  setAttachmentTrayOpen(false);
  setBusy(true, recovered ? "Reconnecting to response…" : "Saving message…");
  let assistant = null;
  let stopped = false;
  let processingStage;

  try {
    if (!reuseSubmission) {
      state.history.push(userMessage);
      // Commit text and direct images before model discovery or PDF rendering
      // can fail. A PDF's extracted context is saved once it is available.
      if (!recovered) {
        processingStage = "prompt_save";
        debugLog("chat_stage", { stage: processingStage, outcome: "started" });
        await persistCurrentConversation();
        debugLog("chat_stage", { stage: processingStage, outcome: "completed" });
      }
    }
    if (!recovered) setBusy(true, "Preparing inference…");
    // Cleanup owns no state needed by this send. Retry it in the background so
    // a stalled DELETE cannot delay healthy model discovery or generation.
    for (const id of state.pendingTurnReleases || []) releaseInferenceTurn(id);
    // Reserve the immutable server-owned turn before PDF preparation can yield.
    // Every fallback/polish job below carries this ID instead of choosing again.
    if (recovered) {
      state.activeInference = recovered.turn.inference;
      state.resumeJobId = recovered.pointer.jobId;
      state.resumedContextLength = recovered.turn.contextLength;
    }
    const turnBody = JSON.stringify({ id: requestId, model, revision: state.inferenceRevision });
    processingStage = "inference_preparation";
    if (!recovered) debugLog("chat_stage", { stage: processingStage, outcome: "started" });
    for (let attempt = 0; !recovered && attempt < 3; attempt++) {
      try {
        const turnResponse = await fetch("/api/inference/turns", {
          method: "POST", headers: traceHeaders(), signal: AbortSignal.timeout(30000), body: turnBody,
        });
        if (!turnResponse.ok) {
          const error = apiResponseError(await turnResponse.text(), "Could not prepare inference. Refresh models and retry.", turnResponse.status);
          if (turnResponse.status === 409) {
            // Only a stale turn configuration is fixed by discovering models.
            error.needsModelRefresh = true;
            state.modelReady = false;
            renderModelReadiness("Inference settings changed. Refresh models to keep sending this draft.", true);
          }
          throw error;
        }
        state.activeInference = await turnResponse.json();
        break;
      } catch (error) {
        // Retry ambiguous transport/acknowledgment failures with the SAME ID;
        // definitive validation/upstream errors preserve the draft immediately.
        if (error.publicMessage || attempt === 2) throw error;
        setBusy(true, "Reconnecting to inference…");
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    if (!recovered) debugLog("chat_stage", { stage: processingStage, outcome: "completed" });
    assistant = createAssistantMessage(`Model: ${model} · ${state.activeInference.backend === "llama.cpp" ? "llama.cpp" : "Ollama"}`);
    state.assistantPre = assistant.answerPre;
    state.assistantPendingBubble = assistant.answerNode;
    state.assistantWait = assistant.pending;
    state.assistantWaitLabel = assistant.pendingLabel;
    setAssistantAnswerText(state.assistantPre, "");

    if (pendingPdfs.length && !userMessage.documentIds?.length && !resumingSavedSubmission) {
      processingStage = "pdf_preparation";
      debugLog("chat_stage", { stage: processingStage, outcome: "started" });
      const currentDocuments = [];
      for (const [index, pdf] of pendingPdfs.entries()) {
        setBusy(true, pdfPreparationStatus(pdf, index + 1, pendingPdfs.length));
        if (!pdf.artifact) {
          pdf.artifact = await renderPdf(pdf, index + 1, pendingPdfs.length);
        }
        currentDocuments.push(pdf.artifact);
      }
      state.documents.push(...currentDocuments);
      userMessage.documentIds = currentDocuments.map((document) => document.id);
      if (renderedUserMessage?.node) appendDocumentSources(renderedUserMessage.node, userMessage.documentIds);
      if (!recovered) {
        setBusy(true, "Saving PDF context…");
        await persistCurrentConversation();
      }
      debugLog("chat_stage", { stage: processingStage, outcome: "completed" });
    }
    processingStage = undefined;
    const currentDocumentIds = userMessage.documentIds || [];
    const saved = state.activeConversation;
    if ((!recovered || resumingSavedSubmission) && saved?.revision > 0) {
      state.activeSavedChat = { id: saved.id, revision: saved.revision };
    }
    const availableDocuments = new Set(state.history.flatMap((message) => message.documentIds || []));
    const sourcePages = state.documents.reduce((total, document) =>
      total + (availableDocuments.has(document.id) ? document.pages.length : 0), 0);
    debugLog("send_start", {
      requestId,
      model,
      thinkMode: state.thinkMode,
      thinkValue: thinkValue === undefined ? "default" : String(thinkValue),
      numCtx: getContextLength() ?? "default",
      promptChars: userContent.length,
      imageCount: directAttachments.length,
      documentCount: currentDocumentIds.length,
      availableDocuments: availableDocuments.size,
      sourcePages,
    });
    // Keep raw File objects untouched until persistence succeeds. A failed
    // attempt can then reuse them alongside the restored text draft.

    beginGenerationMonitor();
    renderGenerationStatus();

    const documentContext = {
      mode: availableDocuments.size && state.activeSavedChat ? "analysis" : "context",
      cachedOnly: recovered?.turn.cachedOnly === true || cachedOnly,
      currentDocumentIds,
      query: userContent,
      includeImages: recovered?.turn.includeImages ?? supportsVision(info, model),
    };
    if (!recovered && window.hypermaniaChatRecovery) {
      state.recovery = { id: requestId, finalJobId: makeConversationId() };
      // Recover from the revision that already includes the submitted message.
      // A concurrent edit must still conflict when the answer is saved.
      await writeRecoveryPiece("turn", {
        draftText, model, thinkValue, includeImages: documentContext.includeImages, cachedOnly: documentContext.cachedOnly,
        submitted: true, summary: state.activeConversation, threadId: state.threadId,
        history: state.history, documents: state.documents,
        images: state.images, pdfs: pendingPdfs, inference: state.activeInference,
        keepWorking: state.activeKeepWorking, systemInstruction: state.activeSystemInstruction,
        contextLength: getContextLength(),
      });
    }

    const resumingFinal = recovered?.pointer.stage === "final";
    let reply = recovered?.answer?.reply || "";
    let thinking = recovered?.answer?.thinking || recovered?.thinking || "";
    let documentAnalysis = recovered?.answer?.documentAnalysis;
    if (!recovered?.answer && !resumingFinal) {
      ({ content: reply, thinking, documentAnalysis } = await streamChat(model, state.history, thinkValue, documentContext));
    }
    // Streaming is over. Fallback and persistence own their status from here.
    stopGenerationMonitor();
    if (!reply && !recovered?.answer) {
      // Stop may race a completed first pass with no answer. Do not let that
      // intent silently start another expensive model request.
      if (state.stopRequested && !resumingFinal) {
        const error = new Error("Response stopped.");
        error.name = "ChatCanceledError";
        throw error;
      }
      debugLog("stream_without_final_answer", {
        requestId,
        thinkingChars: thinking.length,
      });
      setBusy(true, thinking
        ? "Polishing final answer…"
        : "Retrying final answer…");
      if (state.recovery && !resumingFinal) await writeRecoveryPiece("thinking", thinking);
      if (cleanThinkingText(thinking)) {
        const polished = await polishFinalAnswer(model, state.history, thinking, userContent);
        reply = polished.content || reply;
        thinking = thinking || polished.thinking;
      } else {
        const fallback = await fetchChatOnce(model, state.history, false, documentContext);
        reply = fallback.content || reply;
        thinking = thinking || fallback.thinking;
        documentAnalysis ||= fallback.documentAnalysis;
      }
    }
    // Attribute the response to its reserved turn, even if Settings changed
    // during generation. Outbound serializers remove this local provenance.
    state.history.push({ role: "assistant", content: reply, thinking, model, backend: state.activeInference.backend,
      ...(documentAnalysis && { documentAnalysis }) });

    if (reply) {
      renderMarkdown(state.assistantPre, reply);
      scrollMessagesToBottom();
    } else {
      setAssistantAnswerText(state.assistantPre, cleanThinkingText(thinking)
        ? "(The model completed its reasoning but returned no final answer.)"
        : "(Model returned no visible answer.)");
    }
    if (documentAnalysis) appendDocumentCoverage(state.assistantPendingBubble || assistant?.answerNode, documentAnalysis);

    setBusy(true, "Saving chat...");
    // Keep the resumed save flag for in-page retries, including when the
    // browser cannot write another checkpoint after recovery.
    state.resumedConversationSave = Boolean(recovered);
    state.pendingConversationSummary = recovered?.answer?.summary || conversationSaveSummary(model);
    state.pendingAnswerRequestId = requestId;
    if (state.recovery && !recovered?.answer) {
      // Save intent precedes the first upload. If the job expires while the
      // browser is reloading, a completed answer can still finish saving.
      await writeRecoveryPiece("answer", { reply, thinking, summary: state.pendingConversationSummary, ...(documentAnalysis && { documentAnalysis }) });
    }
    await persistCurrentConversationSafely();
    state.failedSubmission = null;

    debugLog("send_complete", {
      requestId,
      replyChars: reply.length,
      thinkingChars: thinking.length,
    });
    endGenerationMonitor("Done.");
    el("images").value = "";
    el("prompt").value = "";
    state.images = [];
    state.pdfs = [];
    renderPreview();
    setDropLabel();
    setAttachmentTrayOpen(false);
    renderModelMeta();
  } catch (error) {
    if (processingStage) debugLog("chat_stage", { stage: processingStage, outcome: "failed" });
    if (state.recovery) clearChatRecovery();
    if (!recovered || resumingSavedSubmission) {
      state.failedSubmission = submission;
      // Keep the submitted turn and discard only any provisional model output.
      state.history.splice(state.history.indexOf(userMessage) + 1);
    } else {
      // A checkpoint from before prompt-first saving has no committed user turn.
      state.history.splice(historyStartIndex);
      state.documents.splice(documentsStartIndex);
      renderedUserMessage.row.remove();
    }
    const diagnostic = extractErrorDetails(error.message || String(error));
    const publicMessage = error.publicMessage
      || (diagnostic.toLowerCase().includes("multimodal")
        ? diagnostic
        : "An internal or connection error interrupted the request.");
    const hint = publicMessage.toLowerCase().includes("multimodal")
      ? imageSupportHint(model)
      : `${publicMessage} Your message and attachments are ready to send again.${error.canUsePartial ? " Use available PDF evidence to continue with incomplete document coverage." : ""}`;
    const referenceId = error.referenceId || requestId;

    el("prompt").value = draftText;

    assistant?.answerRow.remove();
    if (state.pendingConversationSummary) {
      markActiveChatUnsaved();
      el("retrySave").hidden = false;
      showError("The message could not be saved.", error.status === 409
        ? "This chat changed in another browser. Copy your draft and reload the page to see the latest chat."
        : "Use Retry saving to keep the message before requesting a response.");
      endGenerationMonitor("Message save failed.");
      return;
    }
    if (error.name === "ChatCanceledError") {
      stopped = true;
      clearError();
      debugLog("send_stopped", { requestId });
      // The provisional progress bubble is gone. Keep a neutral confirmation
      // beside the restored draft; the existing status live region announces it.
      el("responseNotice").textContent = "Stopped. Your message and attachments are ready to send again.";
      el("responseNotice").hidden = false;
      endGenerationMonitor("Stopped. Your message and attachments are ready to send again.");
      return;
    }
    const httpStatus = Number.isInteger(error.upstreamStatus) && error.upstreamStatus >= 400 && error.upstreamStatus <= 599
      ? error.upstreamStatus : null;
    // The title uses validated status metadata, never untrusted upstream text.
    const backendLabel = state.activeInference?.backend === "llama.cpp" ? "llama.cpp" : "Ollama";
    const headline = httpStatus ? `${backendLabel} returned a ${httpStatus} error.`
      : error.ollamaError ? "Ollama reported a generation error." : "The response could not be completed.";
    const contextOverflow = backendLabel === "Ollama"
      && window.hypermaniaOllamaErrors.isOllamaContextOverflow(httpStatus, error.ollamaError);
    showError(headline, contextOverflow
      ? "This request exceeds the model's active context. Choose a larger Context length in Settings if your model and system support it, or start a new chat with less context. Your message and attachments are ready to send again."
      : hint, {
      referenceId,
      retry: true,
      canUsePartial: error.canUsePartial === true,
      needsModelRefresh: error.needsModelRefresh,
      ollamaError: error.ollamaError,
      upstreamStatus: backendLabel === "Ollama" ? error.upstreamStatus : undefined,
    });
    // Model/proxy error text may echo private prompts, filenames, or output.
    // The correlated backend event owns diagnostics; client logs record only a
    // fixed lifecycle classification, never the untrusted exception message.
    debugLog("send_error", { requestId, reason: "request_failed" });
    endGenerationMonitor("Request failed. Your message is ready to retry.");
  } finally {
    // Completed jobs remain recoverable on their own. Release the turn snapshot
    // so ordinary sequential sends cannot exhaust the bounded reservation pool.
    // Cleanup uses the known reservation ID even if its acknowledgment was lost.
    releaseInferenceTurn(requestId);
    state.requestInProgress = false;
    endGenerationMonitor(el("status").textContent || "Done.");
    state.assistantPre = null;
    state.assistantPendingBubble = null;
    state.assistantWait = null;
    state.assistantWaitLabel = null;
    state.activeRequestId = null;
    state.activeSystemInstruction = null;
    state.activeInference = null;
    state.resumeJobId = null;
    state.activeSavedChat = null;
    state.resumedContextLength = null;
    state.activeJobId = null;
    state.stopRequested = false;
    setBusy(false);
    if (state.settingsPending) syncSettingsPreferences();
    if (state.inferenceRefreshPending) refreshInferenceSettings();
    // The Stop control disappears when its job resolves; return keyboard users
    // to the recovered draft instead of leaving focus on a hidden control.
    if (stopped) el("prompt").focus();
  }
}

function syncSettingsPreferences() {
  // Separate settings tabs must not require reloading (and abandoning) a chat.
  // Apply edits between sends; the active send keeps its original controls.
  if (state.requestInProgress) {
    state.settingsPending = true;
    return;
  }
  state.settingsPending = false;
  el("keepWorking").checked = window.hypermaniaPreferences.getKeepWorking();
  state.thinkMode = window.hypermaniaPreferences.getThinkMode();
  const context = window.hypermaniaPreferences.getContextSize();
  if ([...el("contextSize").options].some((option) => option.value === context)) {
    el("contextSize").value = context;
    state.contextSize = Number.parseInt(context, 10);
  }
  renderThinkOptions(el("model").value, state.modelInfo.get(el("model").value));
  renderModelMeta();
}

function initializeConversationUI() {
  const body = document.body;
  const history = document.querySelector(".chat-history");
  const workspace = document.querySelector(".chat-workspace");
  const historyLink = document.querySelector(".mobile-history-link");
  const historyDialog = el("historyDialog");
  historyLink.addEventListener("click", (event) => {
    event.preventDefault();
    historyDialog.appendChild(history);
    el("closeHistory").hidden = false;
    historyDialog.showModal();
    el("closeHistory").focus();
  });
  el("closeHistory").addEventListener("click", () => historyDialog.close());
  historyDialog.addEventListener("close", () => {
    // Reuse the same history controls/listeners rather than maintaining a copy.
    workspace.insertBefore(history, workspace.firstChild);
    el("closeHistory").hidden = true;
    historyLink.focus();
  });
  el("newChat").addEventListener("click", () => {
    if (!state.requestInProgress && historyDialog.open) historyDialog.close();
  });
  el("conversationList").addEventListener("click", (event) => {
    if (!state.requestInProgress && event.target.closest(".conversation-open") && historyDialog.open) historyDialog.close();
  });
  el("readingMode").addEventListener("click", () => {
    const reading = body.classList.toggle("reading-mode");
    el("readingMode").setAttribute("aria-pressed", String(reading));
  });
  el("navToggle").addEventListener("click", () => {
    const open = body.classList.toggle("navigation-open");
    el("navToggle").setAttribute("aria-expanded", String(open));
  });
  el("expandComposer").addEventListener("click", () => {
    state.composerExpanded = !state.composerExpanded;
    resizeComposer();
    el("prompt").focus();
  });
  el("retryModels").addEventListener("click", loadModels);
  el("jumpToLatest").addEventListener("click", () => scrollMessagesToBottom(true));
  el("messages").addEventListener("scroll", () => {
    const messages = el("messages");
    // Treat a small bottom margin as following; rounding and line wrapping
    // should not require the user to hit the exact final pixel to resume.
    state.followOutput = messages.scrollHeight - messages.clientHeight - messages.scrollTop < 64;
    el("jumpToLatest").hidden = state.followOutput;
  });
  document.addEventListener("click", (event) => {
    for (const id of ["modelOptions", "requestHelp"]) {
      // The capability dialog is a child workflow. Do not hide its return
      // target when a click inside that modal bubbles to the document.
      if (id === "modelOptions" && (el("modelCapabilitiesDialog").open || el("modelCapabilitiesDialog").contains(event.target))) continue;
      if (!el(id).contains(event.target)) el(id).open = false;
    }
    if (!el("headerNavigation").contains(event.target) && !el("navToggle").contains(event.target)) {
      body.classList.remove("navigation-open");
      el("navToggle").setAttribute("aria-expanded", "false");
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (el("modelCapabilitiesDialog").open || historyDialog.open) return;
    for (const id of ["modelOptions", "requestHelp"]) {
      if (el(id).open) {
        el(id).open = false;
        el(id).querySelector("summary").focus();
      }
    }
    if (body.classList.contains("navigation-open")) {
      body.classList.remove("navigation-open");
      el("navToggle").setAttribute("aria-expanded", "false");
      el("navToggle").focus();
    }
  });
  window.addEventListener("beforeunload", (event) => {
    // Reload can use the checkpoint, but closing the tab can discard the
    // session pointer. beforeunload does not distinguish those actions.
    if (!state.requestInProgress && !state.pendingConversationSummary && !hasDraft()) return;
    event.preventDefault();
    event.returnValue = "";
  });
  window.addEventListener("focus", async () => {
    if (await window.hypermaniaPreferences.reload()) syncSettingsPreferences();
    await refreshInferenceSettings();
  });
  const fitViewport = () => {
    // visualViewport also reflects the on-screen keyboard where supported.
    const height = window.visualViewport?.height || window.innerHeight;
    body.style.setProperty("--chat-viewport-height", `${height}px`);
    resizeComposer();
  };
  window.addEventListener("resize", fitViewport);
  window.visualViewport?.addEventListener("resize", fitViewport);
  fitViewport();
}

function attachFileHandling() {
  const input = el("images");
  const dropzone = el("dropzone");

  el("attachmentToggle").addEventListener("click", () => {
    setAttachmentTrayOpen(el("attachmentTray").hidden);
  });

  input.addEventListener("change", async (event) => {
    if (state.requestInProgress) {
      event.target.value = "";
      return;
    }
    await ingestFiles(event.target.files || []);
    event.target.value = "";
  });

  dropzone.addEventListener("click", () => {
    if (!state.requestInProgress) input.click();
  });
  dropzone.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!state.requestInProgress) input.click();
    }
  });

  const setDragState = (active) => dropzone.classList.toggle("dragging", active);
  dropzone.addEventListener("dragenter", (event) => {
    event.preventDefault();
    setDragState(true);
  });
  dropzone.addEventListener("dragover", (event) => {
    event.preventDefault();
    setDragState(true);
  });
  dropzone.addEventListener("dragleave", (event) => {
    if (event.target === dropzone) setDragState(false);
  });
  dropzone.addEventListener("drop", async (event) => {
    event.preventDefault();
    setDragState(false);
    if (state.requestInProgress || state.storageLoading) return;
    await ingestFiles(event.dataTransfer?.files || []);
  });
}

el("send").addEventListener("click", sendChat);
el("retrySave").addEventListener("click", async () => {
  if (state.storageLoading || state.requestInProgress) return;
  state.storageLoading = true;
  el("retrySave").disabled = true;
  setBusy(true, "Saving chat…");
  try {
    await persistCurrentConversationSafely();
    if (!state.pendingConversationSummary) clearError();
  }
  finally {
    el("retrySave").disabled = false;
    state.storageLoading = false;
    setBusy(false);
  }
});
el("reloadHistory").addEventListener("click", async () => {
  if (state.requestInProgress || state.storageLoading || state.pendingConversationSummary || !confirmDraftDiscard("reload saved chats")) return;
  await loadConversationHistory();
});
window.addEventListener("preference-error", (event) => showError("Preferences were not saved.", event.detail));
el("stopResponse").addEventListener("click", requestResponseStop);
el("keepWorking").checked = window.hypermaniaPreferences.getKeepWorking();
el("keepWorking").addEventListener("change", () => {
  window.hypermaniaPreferences.setKeepWorking(el("keepWorking").checked);
});
el("newChat").addEventListener("click", () => startNewConversation());
el("exportChatDebug").addEventListener("click", downloadChatDebug);
el("modelCapabilitiesButton").addEventListener("click", openModelCapabilities);
el("closeModelCapabilities").addEventListener("click", () => el("modelCapabilitiesDialog").close());
el("closeDocumentSource").addEventListener("click", () => el("documentSourceDialog").close());
el("documentSourceDialog").addEventListener("close", () => el("documentSourceImage").removeAttribute("src"));
el("modelCapabilitiesDialog").addEventListener("close", () => el("modelCapabilitiesButton").focus());
el("modelCapabilitiesDialog").addEventListener("click", (event) => {
  // A native dialog handles focus containment and Escape. Only clicks on the
  // backdrop itself close it; clicks within the panel keep it open.
  if (event.target === el("modelCapabilitiesDialog")) el("modelCapabilitiesDialog").close();
});

el("model").addEventListener("change", () => {
  const model = el("model").value;
  window.hypermaniaPreferences.setModel(model, state.inferenceBackend);
  if (!state.modelInfo.has(model)) {
    // Clear controls from the previous model while this selection's metadata
    // loads; only a confirmed thinking capability should expose the selector.
    renderModelMeta();
    renderThinkOptions(model, undefined);
    refreshModelInfo(model, true);
  } else {
    renderModelMeta();
    renderThinkOptions(model, state.modelInfo.get(model));
  }
  if (el("modelCapabilitiesDialog").open) renderModelCapabilities();
  clearError();
});

el("thinkMode").addEventListener("change", () => {
  state.thinkMode = el("thinkMode").value;
  window.hypermaniaPreferences.setThinkMode(state.thinkMode);
  renderModelMeta();
  clearError();
  debugLog("think_mode_changed", { thinkMode: state.thinkMode });
});

el("contextSize").addEventListener("change", () => {
  window.hypermaniaPreferences.setContextSize(el("contextSize").value);
  debugLog("context_size_changed", {
    numCtx: getContextLength() ?? "invalid",
  });
});

el("prompt").addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;

  event.preventDefault();
  sendChat();
});

el("prompt").addEventListener("input", updateSendState);

el("prompt").addEventListener("paste", (event) => {
  const clipboard = event.clipboardData;
  const imageFiles = Array.from(clipboard?.files || []).filter((file) => file.type.startsWith("image/"));
  const pastedImages = imageFiles.length
    ? imageFiles
    : Array.from(clipboard?.items || [])
        .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
        .map((item) => item.getAsFile())
        .filter(Boolean);

  if (pastedImages.length) {
    if (state.requestInProgress || state.storageLoading) return;
    event.preventDefault();
    ingestFiles(pastedImages, { append: true, pasted: true });
    return;
  }

  const text = event.clipboardData?.getData("text/plain");
  if (typeof text !== "string" || !text) return;

  event.preventDefault();
  const normalized = text.replace(/\r\n?/g, "\n");
  const target = el("prompt");
  const start = target.selectionStart ?? target.value.length;
  const end = target.selectionEnd ?? target.value.length;
  target.setRangeText(normalized, start, end, "end");
  updateSendState();
});

attachFileHandling();
initializeConversationUI();
el("messages").setAttribute("aria-live", "off");
el("preview").setAttribute("role", "list");
el("preview").setAttribute("aria-label", "Attachments ready to send");
el("errorBox").setAttribute("role", "alert");
el("errorBox").setAttribute("aria-atomic", "true");
el("errorBox").setAttribute("tabindex", "-1");
clearError();
setDropLabel();
state.sendLabel = el("send").textContent;
updateSendState();
const savedContextSize = window.hypermaniaPreferences.getContextSize();
const contextSelect = el("contextSize");
contextSelect.value = [...contextSelect.options].some((option) => option.value === savedContextSize) ? savedContextSize : "8192";
state.contextSize = Number.parseInt(contextSelect.value, 10);


async function initializeApp() {
  const recovered = await window.hypermaniaChatRecovery?.load().catch(() => null);
  await loadConversationHistory(!recovered);
  if (recovered) {
    const { turn } = recovered;
    state.recovery = recovered.pointer;
    state.recoverySave = recovered.save;
    state.activeConversation = turn.summary;
    state.threadId = turn.threadId;
    state.history = turn.history;
    state.documents = turn.documents;
    state.images = turn.images;
    state.pdfs = turn.pdfs;
    updateActiveChatHeading();
    renderConversationList();
    renderPreview();
    setDropLabel();
    renderModelReadiness();
    el("modelSummary").textContent = turn.model;
    if (turn.summary) renderStoredConversation(turn.summary);
    await runChat(recovered);
  }
  // Watch from visible tabs without taking over the sending tab's job or Stop control.
  setInterval(refreshSharedChats, 4000);
  document.addEventListener("visibilitychange", refreshSharedChats);
  await loadModels();
  if (window.hypermaniaPreferences.error) showError("Preferences could not be loaded.", window.hypermaniaPreferences.error);
  debugLog("app_loaded", { savedChatCount: state.conversations.length });
}

initializeApp();

})();
