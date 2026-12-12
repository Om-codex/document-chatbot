/**
 * Workspace controller.
 *
 * Rules of the house:
 *  - every string that came from a file, a model or the API is rendered with
 *    textContent (never innerHTML) unless it is sanitized assistant Markdown;
 *  - all network failures surface as a readable message, never an alert;
 *  - the UI talks to the mock adapter or the real API via the same interface.
 *
 * The backend contract is unchanged: the browser sends only the question, the
 * optional document selection and k. Conversation history and long-term memory
 * stay server-side. `retrieved_chunks` is always document-only.
 */

import { CONFIG } from "./config.js";
import { createRealApi, ApiError } from "./api.js";
import { createMockApi } from "./mock.js";
import { requireAuthentication, logoutUser } from "./auth.js";
import { loginUrl } from "./session.js";

const api = CONFIG.useMock ? createMockApi() : createRealApi();

const dom = {
  appShell: document.getElementById("app-shell"),
  authGate: document.getElementById("auth-gate"),
  authGateText: document.getElementById("auth-gate-text"),
  authGateLink: document.getElementById("auth-gate-link"),
  userEmail: document.getElementById("user-email"),
  logoutBtn: document.getElementById("logout-btn"),

  healthPill: document.getElementById("health-pill"),

  workspace: document.getElementById("workspace"),
  leftSidebar: document.getElementById("left-sidebar"),
  rightSidebar: document.getElementById("right-sidebar"),
  toggleLeft: document.getElementById("toggle-left"),
  toggleRight: document.getElementById("toggle-right"),
  collapseRight: document.getElementById("collapse-right"),

  historyList: document.getElementById("session-history"),
  historyCount: document.getElementById("history-count"),
  newChat: document.getElementById("new-chat"),

  dropzone: document.getElementById("dropzone"),
  fileInput: document.getElementById("file-input"),
  uploadBtn: document.getElementById("upload-btn"),
  pasteBtn: document.getElementById("paste-btn"),
  uploadProgress: document.getElementById("upload-progress"),
  uploadSpinner: document.getElementById("upload-spinner"),
  progressBar: document.getElementById("progress-bar"),
  progressPercent: document.getElementById("progress-percent"),
  progressLabel: document.getElementById("progress-label"),
  progressTrack: document.getElementById("progress-track"),
  uploadFeedback: document.getElementById("upload-feedback"),

  docCount: document.getElementById("doc-count"),
  selectAll: document.getElementById("select-all"),
  refreshDocs: document.getElementById("refresh-docs"),
  docList: document.getElementById("doc-list"),

  scopeSummary: document.getElementById("scope-summary"),
  chatLog: document.getElementById("chat-log"),
  chatForm: document.getElementById("chat-form"),
  question: document.getElementById("question"),
  questionCount: document.getElementById("question-count"),
  sendBtn: document.getElementById("send-btn"),
  composerHint: document.getElementById("composer-hint"),
  topK: document.getElementById("top-k"),
  reasoningEffort: document.getElementById("reasoning-effort"),
  clearChat: document.getElementById("clear-chat"),
  toggleFullscreen: document.getElementById("toggle-fullscreen"),
  chatEl: null,

  contextList: document.getElementById("context-list"),
  contextEmpty: document.getElementById("context-empty"),
  contextSubtitle: document.getElementById("context-subtitle"),
  contextFootnote: document.getElementById("context-footnote"),

  banner: document.getElementById("banner"),
  bannerText: document.getElementById("banner-text"),
  bannerClose: document.getElementById("banner-close"),
  toast: document.getElementById("toast"),
  announcer: document.getElementById("sr-announcer"),

  textDialog: document.getElementById("text-dialog"),
  textForm: document.getElementById("text-form"),
  textTitle: document.getElementById("text-title"),
  textContent: document.getElementById("text-content"),
  textCount: document.getElementById("text-count"),
  textError: document.getElementById("text-error"),
  textClose: document.getElementById("text-close"),
  textCancel: document.getElementById("text-cancel"),
  textSave: document.getElementById("text-save"),

  confirmDialog: document.getElementById("confirm-dialog"),
  confirmDocName: document.getElementById("confirm-doc-name"),
  confirmCancel: document.getElementById("confirm-cancel"),
  confirmDelete: document.getElementById("confirm-delete"),
  confirmClose: document.getElementById("confirm-close"),

  palette: document.getElementById("command-palette"),
  paletteInput: document.getElementById("palette-input"),
  paletteList: document.getElementById("palette-list"),
  openPalette: document.getElementById("open-palette"),
  shortcutsBtn: document.getElementById("shortcuts-btn"),
  shortcutsDialog: document.getElementById("shortcuts-dialog"),
  shortcutsClose: document.getElementById("shortcuts-close"),
};

const state = {
  documents: [],
  scope: "all", // "all" | "selected"
  selected: new Set(),
  deleting: new Set(),
  messages: [],
  busy: false,
  uploading: false,
  chatController: null,
  loaded: false,
  health: null,
  topK: readStoredTopK(),
  reasoningEffort: readStoredReasoningEffort(),
  isFullscreen: readStoredFullscreen(),
  activeMessage: null,
  activeUserMessage: null,
  leftCollapsed: readFlag(CONFIG.leftSidebarStorageKey, false),
  rightCollapsed: readFlag(CONFIG.rightSidebarStorageKey, false),
  leftOpen: false,
  rightOpen: false,
  paletteItems: [],
  paletteIndex: 0,
};

let progressHideTimer = null;
let toastTimer = null;

const REDUCED_MOTION = () =>
  window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const isMobileLayout = () =>
  window.matchMedia && window.matchMedia("(max-width: 980px)").matches;

/* ------------------------------------------------------------------ utils */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function svgIcon(paths) {
  const wrap = document.createElement("span");
  wrap.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    paths +
    "</svg>";
  return wrap.firstChild;
}

function extensionOf(filename) {
  const dot = String(filename).lastIndexOf(".");
  return dot >= 0 ? String(filename).slice(dot).toLowerCase() : "";
}

function plural(count, singular, pluralForm) {
  return count === 1 ? singular : pluralForm || `${singular}s`;
}

function safeFilename(title) {
  const cleaned = String(title)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")
    .replace(/[. ]+$/g, "")
    .trim();
  return cleaned || "pasted-text";
}

function clampTopK(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return CONFIG.defaultTopK;
  return Math.min(CONFIG.maxTopK, Math.max(CONFIG.minTopK, Math.round(numeric)));
}

function readFlag(key, fallback) {
  try {
    const value = window.localStorage.getItem(key);
    if (value === null) return fallback;
    return value === "true";
  } catch {
    return fallback;
  }
}

function storeFlag(key, value) {
  try {
    window.localStorage.setItem(key, String(value));
  } catch {
    // Storage can be unavailable; the value still applies to this session.
  }
}

function readStoredTopK() {
  try {
    const stored = window.localStorage.getItem(CONFIG.topKStorageKey);
    return stored === null ? CONFIG.defaultTopK : clampTopK(stored);
  } catch {
    return CONFIG.defaultTopK;
  }
}

function storeTopK(value) {
  try {
    window.localStorage.setItem(CONFIG.topKStorageKey, String(value));
  } catch {
    // Storage can be unavailable (private mode / blocked cookies). The value
    // still applies to the current session.
  }
}

function normalizeReasoningEffort(value) {
  const cleaned = String(value || "").trim().toLowerCase();
  return ["low", "medium", "high"].includes(cleaned) ? cleaned : "";
}

function readStoredReasoningEffort() {
  try {
    return normalizeReasoningEffort(
      window.localStorage.getItem(CONFIG.reasoningEffortStorageKey),
    );
  } catch {
    return "";
  }
}

function storeReasoningEffort(value) {
  try {
    window.localStorage.setItem(CONFIG.reasoningEffortStorageKey, String(value));
  } catch {
    // Storage can be unavailable (private mode / blocked cookies).
  }
}

function applyReasoningEffortFromInput() {
  const value = normalizeReasoningEffort(dom.reasoningEffort.value);
  state.reasoningEffort = value;
  dom.reasoningEffort.value = value;
  storeReasoningEffort(value);
}

function readStoredFullscreen() {
  try {
    return window.localStorage.getItem(CONFIG.fullscreenStorageKey) === "true";
  } catch {
    return false;
  }
}

function storeFullscreen(value) {
  try {
    window.localStorage.setItem(CONFIG.fullscreenStorageKey, String(value));
  } catch {
    // Storage can be unavailable (private mode / blocked cookies).
  }
}

function setFullscreen(fullscreen) {
  try {
    if (!dom.chatEl) return;
    state.isFullscreen = fullscreen;
    storeFullscreen(fullscreen);
    if (fullscreen) {
      dom.chatEl.classList.add("chat--fullscreen");
      document.body.classList.add("chat-fullscreen-body");
      dom.toggleFullscreen.setAttribute("aria-label", "Exit fullscreen");
      dom.toggleFullscreen.title = "Exit fullscreen";
    } else {
      dom.chatEl.classList.remove("chat--fullscreen");
      document.body.classList.remove("chat-fullscreen-body");
      dom.toggleFullscreen.setAttribute("aria-label", "Toggle fullscreen");
      dom.toggleFullscreen.title = "Toggle fullscreen";
    }
    updateComposer();
  } catch (err) {
    console.error("setFullscreen error:", err);
  }
}

function applyTopKFromInput({ commit = false } = {}) {
  const raw = dom.topK.value.trim();

  if (raw !== "") {
    const value = Number(raw);
    if (Number.isInteger(value) && value >= CONFIG.minTopK && value <= CONFIG.maxTopK) {
      state.topK = value;
      storeTopK(value);
    }
  }

  if (commit) {
    state.topK = clampTopK(raw === "" ? state.topK : raw);
    dom.topK.value = String(state.topK);
    storeTopK(state.topK);
  }

  updateComposer();
}

function errorText(error) {
  if (error instanceof ApiError) {
    const retry = error.retryAfter ? ` Retry in about ${error.retryAfter}s.` : "";
    return `${error.message}${retry}`;
  }
  return (error && error.message) || "Something went wrong.";
}

function typeLabel(sourceType) {
  return { pdf: "PDF", txt: "TXT", docx: "DOCX", text: "TEXT" }[sourceType] || "FILE";
}

function documentType(doc) {
  const ext = extensionOf(doc && doc.filename ? doc.filename : "");
  return { ".pdf": "pdf", ".txt": "txt", ".docx": "docx" }[ext] || "text";
}

function scrollToBottom() {
  dom.chatLog.scrollTo({
    top: dom.chatLog.scrollHeight,
    behavior: REDUCED_MOTION() ? "auto" : "smooth",
  });
}

/**
 * Render markdown text as sanitized HTML for assistant answers.
 * Returns null when either library is unavailable so the caller can fall back
 * to plain textContent instead of injecting unsanitized model output.
 */
function renderMarkdown(text) {
  if (typeof marked === "undefined" || typeof DOMPurify === "undefined") return null;
  try {
    return DOMPurify.sanitize(marked.parse(text || ""));
  } catch {
    return null;
  }
}

function announce(message) {
  dom.announcer.textContent = "";
  setTimeout(() => {
    dom.announcer.textContent = message;
  }, 30);
}

/** Keep the dashboard hidden until authentication has been verified. */
function showAuthGate(message) {
  if (dom.authGateText) dom.authGateText.textContent = message;
  if (dom.authGateLink) dom.authGateLink.hidden = false;
  if (dom.authGate) dom.authGate.hidden = false;
  if (dom.appShell) dom.appShell.hidden = true;
}

/* ---------------------------------------------------------- panel state */

function applySidebarState() {
  if (!dom.workspace) return;
  const mobile = isMobileLayout();

  dom.workspace.classList.toggle("is-left-collapsed", !mobile && state.leftCollapsed);
  dom.workspace.classList.toggle("is-right-collapsed", !mobile && state.rightCollapsed);
  dom.workspace.classList.toggle("is-left-open", mobile && state.leftOpen);
  dom.workspace.classList.toggle("is-right-open", mobile && state.rightOpen);

  if (dom.toggleLeft) {
    dom.toggleLeft.setAttribute("aria-pressed", String(!state.leftCollapsed));
    dom.toggleLeft.title = state.leftCollapsed
      ? "Show documents panel (Ctrl/⌘ B)"
      : "Hide documents panel (Ctrl/⌘ B)";
  }
  if (dom.toggleRight) {
    dom.toggleRight.setAttribute("aria-pressed", String(!state.rightCollapsed));
    dom.toggleRight.title = state.rightCollapsed
      ? "Show context panel (Ctrl/⌘ J)"
      : "Hide context panel (Ctrl/⌘ J)";
  }
}

function toggleLeft() {
  if (isMobileLayout()) {
    state.leftOpen = !state.leftOpen;
    if (state.leftOpen) state.rightOpen = false;
  } else {
    state.leftCollapsed = !state.leftCollapsed;
    storeFlag(CONFIG.leftSidebarStorageKey, state.leftCollapsed);
  }
  applySidebarState();
}

function toggleRight() {
  if (isMobileLayout()) {
    state.rightOpen = !state.rightOpen;
    if (state.rightOpen) state.leftOpen = false;
  } else {
    state.rightCollapsed = !state.rightCollapsed;
    storeFlag(CONFIG.rightSidebarStorageKey, state.rightCollapsed);
  }
  applySidebarState();
}

function ensureContextVisible() {
  if (isMobileLayout()) {
    if (!state.rightOpen) {
      state.rightOpen = true;
      state.leftOpen = false;
      applySidebarState();
    }
  } else if (state.rightCollapsed) {
    state.rightCollapsed = false;
    storeFlag(CONFIG.rightSidebarStorageKey, false);
    applySidebarState();
  }
}

/* --------------------------------------------------------------- health UI */

function renderMode() {
  if (CONFIG.useMock) {
    dom.healthPill.className = "pill pill--mock";
    dom.healthPill.textContent = "Mock mode";
    dom.healthPill.title =
      "The UI is running against the mock adapter. Remove ?mock=1 from the URL to use the real API.";
  } else {
    dom.healthPill.className = "pill pill--pending";
    dom.healthPill.textContent = "Connecting…";
    dom.healthPill.title = "Checking the backend…";
  }
}

function renderHealth() {
  if (!state.health) return;
  const isMock = CONFIG.useMock;
  const degraded = !isMock && state.health.status && state.health.status !== "ok";
  dom.healthPill.className = isMock
    ? "pill pill--mock"
    : degraded
      ? "pill pill--error"
      : "pill pill--ok";
  dom.healthPill.textContent = isMock ? "Mock mode" : degraded ? "Degraded" : "Connected";
  dom.healthPill.title =
    `LLM: ${state.health.llm_model}\nEmbeddings: ${state.health.embedding_model}` +
    `\nCollection: ${state.health.collection}`;
}

function renderHealthError(error) {
  dom.healthPill.className = "pill pill--error";
  dom.healthPill.textContent = CONFIG.useMock ? "Mock error" : "API offline";
  dom.healthPill.title = errorText(error);
}

/** Show "Backend starting…" while Render spins up the service. */
function renderHealthStarting() {
  dom.healthPill.className = "pill pill--pending";
  dom.healthPill.textContent = "Backend starting…";
  dom.healthPill.title = "Waiting for the backend to become available…";
}

/**
 * Retry the health check every `intervalMs` for up to `maxWaitMs`.
 * Resolves with the health response on success, or rejects with the last error.
 */
async function waitForHealth(maxWaitMs, intervalMs) {
  const start = Date.now();
  let lastError;

  while (Date.now() - start < maxWaitMs) {
    try {
      return await api.health();
    } catch (error) {
      lastError = error;
      renderHealthStarting();
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  throw lastError || new Error("Backend not reachable");
}

/* ----------------------------------------------------------------- banner */

function setBanner(message) {
  if (!message) {
    dom.banner.hidden = true;
    dom.bannerText.textContent = "";
    return;
  }
  dom.bannerText.textContent = message;
  dom.banner.hidden = false;
}

function showToast(message) {
  dom.toast.textContent = message;
  dom.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    dom.toast.hidden = true;
  }, 2600);
}

/* -------------------------------------------------------------- data layer */

function normalizeSelection() {
  const valid = new Set(state.documents.map((doc) => doc.doc_id));
  for (const id of state.selected) {
    if (!valid.has(id)) state.selected.delete(id);
  }
  if (state.scope === "all") state.selected.clear();
}

async function refreshDocuments({ addIds = [], silent = false } = {}) {
  try {
    const data = await api.listDocuments();
    state.documents = Array.isArray(data && data.documents) ? data.documents : [];
    state.loaded = true;
    normalizeSelection();

    if (state.scope === "selected") {
      const valid = new Set(state.documents.map((doc) => doc.doc_id));
      for (const id of addIds) if (valid.has(id)) state.selected.add(id);
    }

    renderLibrary();
    updateScopeUI();
    updateComposer();
    return true;
  } catch (error) {
    if (!silent) setBanner(errorText(error));
    if (!state.loaded) {
      state.loaded = true;
      renderLibraryError(errorText(error));
      updateScopeUI();
      updateComposer();
    }
    return false;
  }
}

async function loadInitial() {
  // Retry health check for up to 3 minutes while Render spins up the service.
  renderHealthStarting();
  let healthResult;
  try {
    healthResult = await waitForHealth(180_000, 5_000);
  } catch (error) {
    renderHealthError(error);
    setBanner(errorText(error));
    state.loaded = true;
    renderLibraryError(errorText(error));
    updateScopeUI();
    updateComposer();
    return;
  }

  state.health = healthResult;
  renderHealth();

  try {
    const docsResult = await api.listDocuments();
    state.documents = Array.isArray(docsResult && docsResult.documents)
      ? docsResult.documents
      : [];
    state.loaded = true;
    normalizeSelection();
    renderLibrary();
  } catch (error) {
    if (!state.loaded) {
      state.loaded = true;
      renderLibraryError(errorText(error));
      updateScopeUI();
      updateComposer();
    }
  }

  updateScopeUI();
  updateComposer();
}

/* --------------------------------------------------------- document library */

function isSelected(doc) {
  return state.scope === "all" || state.selected.has(doc.doc_id);
}

function renderLibrarySkeleton() {
  dom.docList.replaceChildren();
  for (let index = 0; index < 3; index += 1) {
    const row = el("div", "skeleton-row");
    const avatar = el("div", "skeleton skeleton-avatar");
    const stack = el("div", "skeleton-stack");
    stack.append(el("div", "skeleton skeleton-line"), el("div", "skeleton skeleton-line skeleton-line--short"));
    row.append(avatar, stack);
    dom.docList.append(row);
  }
}

function renderLibrary() {
  dom.docCount.textContent = String(state.documents.length);
  dom.selectAll.disabled = state.documents.length === 0;
  dom.selectAll.checked = state.scope === "all" && state.documents.length > 0;
  dom.selectAll.indeterminate = state.scope === "selected" && state.selected.size > 0;

  dom.docList.replaceChildren();

  if (state.documents.length === 0) {
    const empty = el("p", "empty-note");
    empty.append(
      el("strong", null, "No documents yet"),
      document.createTextNode("Upload a PDF, TXT or DOCX file, or paste text to begin.")
    );
    dom.docList.append(empty);
    if (state.messages.length === 0) renderEmptyChat({ replace: true });
    return;
  }

  const fragment = document.createDocumentFragment();

  for (const doc of state.documents) {
    const deleting = state.deleting.has(doc.doc_id);
    const row = el("article", "doc-row");
    if (deleting) row.classList.add("is-deleting");

    const check = document.createElement("input");
    check.type = "checkbox";
    check.className = "doc-check";
    check.checked = isSelected(doc);
    check.disabled = deleting;
    check.setAttribute("aria-label", `Include “${doc.filename}” in search`);
    check.addEventListener("change", () => toggleDocument(doc, check.checked));

    const main = el("div", "doc-main");
    const titleRow = el("div", "doc-title-row");
    const name = el("span", "doc-name", doc.filename);
    name.title = doc.filename;
    const safeType = documentType(doc);
    const badge = el("span", `type-badge type-badge--${safeType}`, typeLabel(safeType));
    titleRow.append(name, badge);

    const chunkCount = Number(doc.total_chunks) || 0;
    const pageCount = Number(doc.total_pages);
    const metaParts = [`${chunkCount} ${plural(chunkCount, "chunk")}`];
    if (Number.isFinite(pageCount) && pageCount > 0) {
      metaParts.push(`${pageCount} ${plural(pageCount, "page")}`);
    }
    const meta = el("p", "doc-meta", metaParts.join(" · "));

    main.append(titleRow, meta);

    const del = el("button", "icon-btn icon-btn--danger");
    del.type = "button";
    del.disabled = deleting;
    del.title = "Delete document";
    del.setAttribute("aria-label", `Delete “${doc.filename}”`);
    del.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/>' +
      '<path d="M8 6V4h8v2"/><path d="m6 6 1 14h10l1-14"/><path d="M10 11v6M14 11v6"/></svg>';
    del.addEventListener("click", () => deleteDocument(doc));

    row.append(check, main, del);
    fragment.append(row);
  }

  dom.docList.append(fragment);
  if (state.messages.length === 0) renderEmptyChat({ replace: true });
}

function renderLibraryError(message) {
  dom.docCount.textContent = "—";
  dom.docList.replaceChildren();
  const empty = el("p", "empty-note");
  empty.append(
    el("strong", null, "Could not load documents"),
    document.createTextNode(message)
  );
  dom.docList.append(empty);
}

function toggleDocument(doc, checked) {
  if (checked) {
    if (state.scope === "all") {
      // All documents are already included; an explicit check changes nothing.
      renderLibrary();
      return;
    }
    state.selected.add(doc.doc_id);
    if (state.selected.size === state.documents.length) {
      state.scope = "all";
      state.selected.clear();
    }
  } else {
    if (state.scope === "all") {
      state.scope = "selected";
      state.selected = new Set(state.documents.map((item) => item.doc_id));
    }
    state.selected.delete(doc.doc_id);
  }

  renderLibrary();
  updateScopeUI();
  updateComposer();
}

function setSelectAll(checked) {
  if (checked) {
    state.scope = "all";
    state.selected.clear();
  } else {
    state.scope = "selected";
    state.selected.clear();
  }
  renderLibrary();
  updateScopeUI();
  updateComposer();
}

function removeDocumentLocally(docId) {
  state.documents = state.documents.filter((doc) => doc.doc_id !== docId);
  state.selected.delete(docId);
}

async function deleteDocument(doc) {
  if (state.deleting.has(doc.doc_id)) return;

  // Show confirmation dialog instead of native window.confirm.
  const confirmed = await confirmDeletion(doc.filename);
  if (!confirmed) return;

  state.deleting.add(doc.doc_id);
  renderLibrary();

  try {
    await api.deleteDocument(doc.doc_id);
    removeDocumentLocally(doc.doc_id);
    showToast(`“${doc.filename}” deleted`);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      removeDocumentLocally(doc.doc_id);
      showToast("Document was already removed.");
    } else {
      setBanner(errorText(error));
    }
  } finally {
    state.deleting.delete(doc.doc_id);
    renderLibrary();
    updateScopeUI();
    updateComposer();
  }
}

/**
 * Show a confirmation dialog for document deletion.
 * Resolves to true if the user confirms, false if they cancel or close.
 */
function confirmDeletion(filename) {
  return new Promise((resolve) => {
    dom.confirmDocName.textContent = filename;

    let settled = false;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const onCancel = () => finish(false);
    const onConfirm = () => finish(true);
    const onClose = () => finish(false);
    const onDialogCancel = (event) => {
      // Escape should resolve as a cancel rather than leaving the promise open.
      event.preventDefault();
      finish(false);
    };

    function cleanup() {
      dom.confirmCancel.removeEventListener("click", onCancel);
      dom.confirmDelete.removeEventListener("click", onConfirm);
      dom.confirmClose.removeEventListener("click", onClose);
      dom.confirmDialog.removeEventListener("cancel", onDialogCancel);
      if (dom.confirmDialog.open) dom.confirmDialog.close();
    }

    dom.confirmCancel.addEventListener("click", onCancel);
    dom.confirmDelete.addEventListener("click", onConfirm);
    dom.confirmClose.addEventListener("click", onClose);
    dom.confirmDialog.addEventListener("cancel", onDialogCancel);

    dom.confirmDialog.showModal();
  });
}

async function manualRefresh() {
  dom.refreshDocs.disabled = true;
  setBanner(null);
  try {
    const ok = await refreshDocuments();
    if (ok) showToast("Library refreshed");
  } finally {
    dom.refreshDocs.disabled = false;
  }
}

/* ------------------------------------------------------------------ upload */

function openPicker() {
  dom.fileInput.click();
}

function renderFeedback(items) {
  dom.uploadFeedback.replaceChildren();

  if (!items || items.length === 0) {
    dom.uploadFeedback.hidden = true;
    return;
  }

  for (const item of items) {
    const li = document.createElement("li");
    if (item.code === "DUPLICATE_DOCUMENT") li.classList.add("is-warning");

    const copy = el("div");
    copy.append(
      el("strong", null, item.filename || "File"),
      el("span", null, item.message || "Could not process this item.")
    );

    const dismiss = el("button", "feedback-dismiss", "×");
    dismiss.type = "button";
    dismiss.setAttribute("aria-label", "Dismiss upload messages");
    dismiss.addEventListener("click", () => renderFeedback([]));

    li.append(copy, dismiss);
    dom.uploadFeedback.append(li);
  }

  dom.uploadFeedback.hidden = false;
}

function showProgress(percent, label) {
  clearTimeout(progressHideTimer);

  const value = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
  dom.uploadProgress.hidden = false;
  dom.progressBar.style.width = `${value}%`;
  dom.progressPercent.textContent = `${value}%`;
  dom.progressLabel.textContent = label || "Uploading…";
  dom.progressTrack.setAttribute("aria-valuenow", String(value));
}

function hideProgress(delay = 0) {
  clearTimeout(progressHideTimer);
  progressHideTimer = setTimeout(() => {
    dom.uploadProgress.hidden = true;
    dom.progressBar.style.width = "0%";
  }, delay);
}

async function uploadFiles(files, initialProblems = []) {
  state.uploading = true;
  setBanner(null);
  renderFeedback([]);
  dom.uploadBtn.disabled = true;
  dom.uploadSpinner.hidden = false;
  updateComposer();

  // The backend accepts one file per request, so upload sequentially. This also
  // keeps progress meaningful and isolates one bad file from the rest.
  const total = files.length;
  const added = [];
  const errors = [...initialProblems];

  try {
    for (let index = 0; index < total; index += 1) {
      const file = files[index];
      const label =
        total === 1
          ? `Uploading “${file.name}”…`
          : `Uploading ${index + 1} of ${total}: “${file.name}”…`;

      showProgress(Math.round((index / total) * 100), label);

      try {
        const result = await api.uploadDocument(file, (percent) => {
          const overall = Math.round(((index + percent / 100) / total) * 100);
          showProgress(
            overall,
            percent >= 100 ? `Indexing “${file.name}”…` : label
          );
        });

        if (result && result.doc_id) added.push(result);
      } catch (error) {
        errors.push({
          filename: file.name,
          code: error instanceof ApiError ? error.code : "UPLOAD_FAILED",
          message: errorText(error),
        });
      }
    }

    showProgress(100, "Upload complete");

    if (state.scope === "selected") {
      for (const doc of added) state.selected.add(doc.doc_id);
    }

    await refreshDocuments({ addIds: added.map((doc) => doc.doc_id), silent: true });

    if (state.scope === "selected" && state.selected.size === state.documents.length) {
      state.scope = "all";
      state.selected.clear();
      renderLibrary();
      updateScopeUI();
    }

    renderFeedback(errors);

    if (added.length > 0) {
      showToast(`${added.length} ${plural(added.length, "document")} added`);
    } else if (errors.length === 0) {
      setBanner("Upload finished, but the server returned no documents.");
    }
  } finally {
    state.uploading = false;
    dom.uploadBtn.disabled = false;
    dom.uploadSpinner.hidden = true;
    hideProgress(600);
    updateComposer();
  }
}

async function handleFiles(fileList) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  const accepted = [];
  const problems = [];
  const maxBytes = CONFIG.maxFileMb * 1024 * 1024;

  if (files.length > CONFIG.maxFilesPerUpload) {
    problems.push({
      filename: "Selection",
      code: "TOO_MANY_FILES",
      message: `Choose at most ${CONFIG.maxFilesPerUpload} files at a time. Extra files were ignored.`,
    });
  }

  for (const file of files.slice(0, CONFIG.maxFilesPerUpload)) {
    const ext = extensionOf(file.name);

    if (!CONFIG.allowedExtensions.includes(ext)) {
      problems.push({
        filename: file.name,
        code: "INVALID_FILE_TYPE",
        message: `Unsupported file type${ext ? `: ${ext}` : ""}. Allowed: ${CONFIG.allowedExtensions.join(", ")}.`,
      });
    } else if (file.size === 0) {
      problems.push({ filename: file.name, code: "EMPTY_DOCUMENT", message: "This file is empty." });
    } else if (file.size > maxBytes) {
      problems.push({
        filename: file.name,
        code: "FILE_TOO_LARGE",
        message: `File is larger than ${CONFIG.maxFileMb} MB.`,
      });
    } else {
      accepted.push(file);
    }
  }

  if (accepted.length === 0) {
    renderFeedback(problems);
    return;
  }

  await uploadFiles(accepted, problems);
}

/* --------------------------------------------------------------- paste text */

function openTextDialog() {
  dom.textForm.reset();
  dom.textError.hidden = true;
  dom.textError.textContent = "";
  dom.textCount.textContent = `0 / ${CONFIG.maxTextChars.toLocaleString()} characters`;
  dom.textSave.disabled = false;
  dom.textSave.textContent = "Add to library";
  dom.textDialog.showModal();
  dom.textTitle.focus();
}

function showTextError(message) {
  dom.textError.textContent = message;
  dom.textError.hidden = false;
}

async function submitText(event) {
  event.preventDefault();

  const title = dom.textTitle.value.trim();
  const content = dom.textContent.value;

  if (!title) return showTextError("Add a title so citations are readable.");
  if (!content.trim()) return showTextError("Paste some text first.");
  if (content.length > CONFIG.maxTextChars) return showTextError("Text is too long.");

  dom.textSave.disabled = true;
  dom.textSave.textContent = "Adding…";
  dom.textError.hidden = true;

  try {
    // The backend only accepts files, so paste-text is uploaded as a .txt file.
    const base = safeFilename(title);
    const filename = base.toLowerCase().endsWith(".txt") ? base : `${base}.txt`;
    const file = new File([content.trim()], filename, { type: "text/plain" });
    const result = await api.uploadDocument(file, null);

    dom.textDialog.close();
    showToast(`“${title}” added to the library`);

    await refreshDocuments({ addIds: result && result.doc_id ? [result.doc_id] : [], silent: true });

    if (state.scope === "selected" && state.selected.size === state.documents.length) {
      state.scope = "all";
      state.selected.clear();
      renderLibrary();
      updateScopeUI();
    }
  } catch (error) {
    showTextError(errorText(error));
  } finally {
    dom.textSave.disabled = false;
    dom.textSave.textContent = "Add to library";
  }
}

/* --------------------------------------------------------------- history UI */

function renderHistory() {
  if (!dom.historyList) return;
  const users = state.messages.filter((message) => message.role === "user");
  dom.historyCount.textContent = String(users.length);

  dom.historyList.replaceChildren();

  if (users.length === 0) {
    dom.historyList.append(
      el(
        "li",
        "history-empty",
        "Questions you ask in this tab appear here. Server-side history is not listed."
      )
    );
    return;
  }

  for (const message of users) {
    const item = el("li");
    const button = el("button", "history-item");
    button.type = "button";
    if (message === state.activeUserMessage) button.classList.add("is-active");
    button.append(
      el("span", "history-item__q", message.content),
      el("span", "history-item__meta", message.pending ? "sending…" : "question")
    );
    button.addEventListener("click", () => {
      if (!message._node) return;
      message._node.scrollIntoView({
        block: "center",
        behavior: REDUCED_MOTION() ? "auto" : "smooth",
      });
      message._node.classList.add("is-flash");
      setTimeout(() => message._node.classList.remove("is-flash"), 1200);
      dom.question.focus();
    });
    item.append(button);
    dom.historyList.append(item);
  }
}

/* --------------------------------------------------------------- context UI */

/**
 * Normalize retrieved chunks into display sources. Memory is never part of
 * this list; `retrieved_chunks` always comes from the document collection.
 */
function normalizeSources(chunks) {
  if (!Array.isArray(chunks)) return [];

  return chunks.map((chunk) => {
    const metadata = (chunk && chunk.metadata) || {};
    const pageNumber =
      metadata.page_number ??
      (Number.isInteger(metadata.page) ? metadata.page + 1 : null);
    const scoreCandidate =
      Number.isFinite(metadata.score) ? Number(metadata.score)
        : Number.isFinite(chunk && chunk.score) ? Number(chunk.score)
          : null;

    return {
      chunk_id: chunk && chunk.chunk_id ? chunk.chunk_id : null,
      filename: metadata.filename || "Unknown",
      page: pageNumber,
      page_label: metadata.page_label || null,
      total_pages: Number.isFinite(Number(metadata.total_pages)) ? Number(metadata.total_pages) : null,
      chunk_index: metadata.chunk_index,
      snippet: chunk && chunk.content ? chunk.content : "",
      score: scoreCandidate,
    };
  });
}

function sourceMetaLine(source) {
  const parts = [];
  if (source.page !== null && source.page !== undefined) parts.push(`Page ${source.page}`);
  if (source.chunk_index !== null && source.chunk_index !== undefined) {
    parts.push(`Chunk ${source.chunk_index}`);
  }
  return parts.join(" · ");
}

function renderContextPanel(message) {
  if (!dom.contextList || !dom.contextEmpty) return;

  const sources = message && Array.isArray(message.sources) ? message.sources : [];

  dom.contextList.replaceChildren();

  if (sources.length === 0) {
    dom.contextList.hidden = true;
    dom.contextEmpty.hidden = false;
    dom.contextSubtitle.textContent = "Retrieved passages";
    if (dom.contextFootnote) dom.contextFootnote.hidden = true;
    return;
  }

  dom.contextEmpty.hidden = true;
  dom.contextList.hidden = false;
  dom.contextSubtitle.textContent = `${sources.length} ${plural(sources.length, "passage")}`;
  if (dom.contextFootnote) {
    dom.contextFootnote.hidden = sources.every((source) => source.score !== null);
  }

  sources.forEach((source, index) => {
    const card = el("article", "passage");
    card.dataset.rank = String(index + 1);
    card.tabIndex = 0;

    const top = el("div", "passage-top");
    top.append(el("span", "passage-rank", String(index + 1)));

    const file = el("span", "passage-file", source.filename || "Untitled");
    file.title = source.filename || "Untitled";
    top.append(file);

    const body = el("p", "passage-body", source.snippet || "(empty passage)");

    const meta = el("div", "passage-meta");
    const metaLine = sourceMetaLine(source);
    if (metaLine) meta.append(el("span", null, metaLine));
    if (source.score !== null) {
      meta.append(el("span", null, `Score ${source.score.toFixed(3)}`));
    }
    if (source.total_pages) meta.append(el("span", null, `${source.total_pages} pages`));

    card.append(top, body, meta);

    const activate = () => {
      highlightPassage(index);
      announce(`Source ${index + 1}: ${source.filename}`);
    };
    card.addEventListener("click", activate);
    card.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        activate();
      }
    });

    dom.contextList.append(card);
  });
}

function highlightPassage(index) {
  if (!dom.contextList) return;
  const cards = Array.from(dom.contextList.querySelectorAll(".passage"));
  cards.forEach((card, cardIndex) => {
    card.classList.toggle("is-highlighted", cardIndex === index);
  });
  const target = cards[index];
  if (target) {
    ensureContextVisible();
    target.scrollIntoView({
      block: "nearest",
      behavior: REDUCED_MOTION() ? "auto" : "smooth",
    });
  }
}

function setActiveMessage(message) {
  state.activeMessage = message;
  dom.chatLog.querySelectorAll(".message--active").forEach((node) => {
    node.classList.remove("message--active");
  });
  if (message && message._node) message._node.classList.add("message--active");
  renderContextPanel(message);
}

function activateCitation(message, number) {
  const source = message.sources && message.sources[number - 1];
  if (!source) return;
  setActiveMessage(message);
  highlightPassage(number - 1);
  announce(`Source ${number}: ${source.filename}, ${sourceMetaLine(source) || "passage"}`);
}

/* ---------------------------------------------------------------- chat UI */

function removeEmptyState() {
  const empty = dom.chatLog.querySelector(".chat-empty");
  if (empty) empty.remove();
}

function renderEmptyChat({ replace = false } = {}) {
  if (replace) dom.chatLog.replaceChildren();
  if (dom.chatLog.querySelector(".chat-empty")) return;

  const hasDocs = state.documents.length > 0;
  const wrapper = el("div", "chat-empty");
  const inner = el("div", "chat-empty-inner");

  const icon = el("div", "chat-empty-icon");
  icon.setAttribute("aria-hidden", "true");
  icon.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" ' +
    'stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>' +
    '<path d="M14 2v6h6"/><path d="M9 13h6M9 17h4"/></svg>';

  inner.append(
    icon,
    el("h3", null, hasDocs ? "Ask your first question" : "Add your first document"),
    el(
      "p",
      null,
      hasDocs
        ? "Answers are grounded in the documents currently selected in the library. Recent turns and saved preferences can shape follow-ups, but sources stay document-only."
        : "Upload a PDF, TXT or DOCX file, or paste text. Then ask a question about it."
    )
  );

  if (hasDocs) {
    const examples = el("div", "example-list");
    for (const text of [
      "Summarize the key points",
      "What are the main definitions?",
      "Explain the conclusion in simple terms",
    ]) {
      const button = el("button", "example-btn", text);
      button.type = "button";
      button.dataset.example = text;
      examples.append(button);
    }
    inner.append(examples);
  }

  wrapper.append(inner);
  dom.chatLog.append(wrapper);
}

/**
 * Turn inline "[1]" references in an assistant answer into safe citation
 * buttons. The answer HTML is already sanitized; this only rewrites text nodes
 * created from that output.
 */
function decorateCitations(container, message) {
  const sources = Array.isArray(message.sources) ? message.sources : [];
  if (sources.length === 0) return;

  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const textNodes = [];
  while (walker.nextNode()) textNodes.push(walker.currentNode);

  const pattern = /\[(\d{1,2})\]/g;

  for (const node of textNodes) {
    const text = node.nodeValue || "";
    if (!pattern.test(text)) continue;
    pattern.lastIndex = 0;

    const fragment = document.createDocumentFragment();
    let lastIndex = 0;
    let match;
    let changed = false;

    while ((match = pattern.exec(text)) !== null) {
      const number = Number(match[1]);
      if (!Number.isInteger(number) || number < 1 || number > sources.length) continue;

      changed = true;
      if (match.index > lastIndex) {
        fragment.append(document.createTextNode(text.slice(lastIndex, match.index)));
      }

      const button = document.createElement("button");
      button.type = "button";
      button.className = "cite-ref";
      button.textContent = match[0];
      button.dataset.cite = String(number);
      button.setAttribute("aria-label", `Show source ${number}`);
      button.addEventListener("click", (event) => {
        event.preventDefault();
        activateCitation(message, number);
      });
      fragment.append(button);

      lastIndex = match.index + match[0].length;
    }

    if (changed) {
      if (lastIndex < text.length) {
        fragment.append(document.createTextNode(text.slice(lastIndex)));
      }
      node.parentNode.replaceChild(fragment, node);
    }
  }
}

function buildSources(sources, message) {
  const details = el("details", "sources");
  details.append(el("summary", null, `${sources.length} ${plural(sources.length, "source")}`));

  const list = el("ol", "source-list");

  sources.forEach((source, index) => {
    const item = el("li", "source");
    const top = el("div", "source-top");
    top.append(el("span", "source-file", source.filename || "Untitled"));

    const metaParts = [];
    if (source.page !== null && source.page !== undefined) metaParts.push(`Page ${source.page}`);
    if (source.chunk_index !== null && source.chunk_index !== undefined) {
      metaParts.push(`Chunk ${source.chunk_index}`);
    }

    item.append(top);
    if (metaParts.length > 0) item.append(el("p", "source-meta", metaParts.join(" · ")));
    if (source.snippet) item.append(el("p", "source-snippet", source.snippet));

    item.addEventListener("click", () => {
      setActiveMessage(message);
      highlightPassage(index);
    });

    list.append(item);
  });

  details.append(list);
  return details;
}

function buildMessage(message) {
  const wrapper = el("div", `message message--${message.role}`);
  if (message.error) wrapper.classList.add("message--error");
  if (message === state.activeMessage) wrapper.classList.add("message--active");

  const avatar = el("div", "avatar", message.role === "user" ? "YOU" : "AI");
  avatar.setAttribute("aria-hidden", "true");

  const body = el("div", "message-body");

  if (message.pending) {
    const line = el("div", "message-text");
    const typing = el("span", "typing");
    typing.append(el("span"), el("span"), el("span"));
    const label = el("span", "typing-label", "Searching documents and memory…");
    line.append(typing, label);
    body.append(line);
  } else if (message.role === "assistant" && !message.error) {
    const messageText = el("div", "message-text");
    const html = renderMarkdown(message.content);
    if (html === null) {
      // Fail closed: no sanitizer means plain text, never raw HTML.
      messageText.textContent = message.content;
    } else {
      messageText.innerHTML = html;
      decorateCitations(messageText, message);
    }
    body.append(messageText);

    if (Array.isArray(message.sources) && message.sources.length > 0) {
      body.append(buildSources(message.sources, message));
    } else {
      body.append(el("p", "message-meta", "No matching document sources were returned."));
    }
  } else {
    const messageText = el("p", "message-text");
    messageText.textContent = message.content;
    body.append(messageText);

    if (message.error) {
      if (message.code) {
        const meta = el("div", "message-meta");
        meta.append(el("span", "error-code", message.code));
        body.append(meta);
      }

      if (message.retryQuestion) {
        const retry = el("button", "retry-btn", "Try again");
        retry.type = "button";
        retry.addEventListener("click", () => retryMessage(message));
        body.append(retry);
      }
    }
  }

  wrapper.append(avatar, body);
  return wrapper;
}

function appendMessage(message) {
  removeEmptyState();
  const node = buildMessage(message);
  message._node = node;
  dom.chatLog.append(node);
  scrollToBottom();
  renderHistory();
}

function replaceMessage(previous, next) {
  const index = state.messages.indexOf(previous);
  if (index !== -1) state.messages[index] = next;

  const node = buildMessage(next);
  next._node = node;

  if (previous._node && previous._node.parentNode) {
    previous._node.replaceWith(node);
  } else {
    dom.chatLog.append(node);
  }

  scrollToBottom();
  renderHistory();
}

function removeMessage(message) {
  const index = state.messages.indexOf(message);
  if (index !== -1) state.messages.splice(index, 1);

  if (message._node && message._node.parentNode) message._node.remove();

  if (state.messages.length === 0 && !dom.chatLog.querySelector(".chat-empty")) {
    renderEmptyChat();
  }
  renderHistory();
}

function canAsk() {
  if (state.documents.length === 0) return false;
  if (state.scope === "selected" && state.selected.size === 0) return false;
  return true;
}

function updateScopeUI() {
  const total = state.documents.length;

  if (!state.loaded) {
    dom.scopeSummary.textContent = "Loading documents…";
  } else if (total === 0) {
    dom.scopeSummary.textContent = "No documents indexed yet";
  } else if (state.scope === "all") {
    dom.scopeSummary.textContent = `Searching all ${total} ${plural(total, "document")}`;
  } else {
    dom.scopeSummary.textContent = `Searching ${state.selected.size} of ${total} ${plural(total, "document")}`;
  }

  dom.selectAll.checked = state.scope === "all" && total > 0;
  dom.selectAll.indeterminate = state.scope === "selected" && state.selected.size > 0;
}

function updateComposer() {
  const value = dom.question.value;
  dom.questionCount.textContent = `${value.length} / ${CONFIG.maxQuestionChars}`;

  const askable = canAsk();
  const hasText = value.trim().length > 0;

  dom.sendBtn.disabled = state.busy || !askable || !hasText;
  dom.sendBtn.textContent = state.busy ? "Sending…" : "Send";

  if (!state.loaded) {
    dom.composerHint.textContent = "Loading documents…";
  } else if (state.documents.length === 0) {
    dom.composerHint.textContent = "Add a document to start.";
  } else if (state.scope === "selected" && state.selected.size === 0) {
    dom.composerHint.textContent = "Select at least one document.";
  } else if (state.busy) {
    dom.composerHint.textContent = "Searching documents and memory…";
  } else {
    dom.composerHint.textContent = "Answers cite document sources · Enter to send";
  }
}

async function sendQuestion(raw) {
  const question = String(raw || "").trim();
  if (!question || state.busy || !canAsk()) {
    updateComposer();
    return;
  }

  setBanner(null);

  const userMessage = { role: "user", content: question };
  state.messages.push(userMessage);
  state.activeUserMessage = userMessage;
  appendMessage(userMessage);

  dom.question.value = "";
  autoGrow();
  updateComposer();

  await requestAnswer(question);
}

async function requestAnswer(question) {
  const pending = { role: "assistant", pending: true };
  state.messages.push(pending);
  appendMessage(pending);

  state.busy = true;
  updateComposer();

  const controller = new AbortController();
  state.chatController = controller;

  try {
    const documentIds = state.scope === "all" ? null : Array.from(state.selected);
    const result = await api.chat({
      question,
      documentIds,
      topK: state.topK,
      reasoningEffort: state.reasoningEffort || null,
      signal: controller.signal,
    });

    const finalMessage = {
      role: "assistant",
      content: (result && result.answer) || "The model returned an empty answer.",
      sources: normalizeSources(result && result.retrieved_chunks),
      question,
    };

    replaceMessage(pending, finalMessage);
    setActiveMessage(finalMessage);
    announce("Assistant replied.");
  } catch (error) {
    if (error instanceof ApiError && error.code === "ABORTED") {
      removeMessage(pending);
    } else {
      const failed = {
        role: "assistant",
        error: true,
        content: errorText(error),
        code: error instanceof ApiError ? error.code : "UNKNOWN",
        retryQuestion: question,
      };
      replaceMessage(pending, failed);
      setActiveMessage(failed);
      announce(`Assistant error: ${failed.content}`);
    }
  } finally {
    state.busy = false;
    state.chatController = null;
    updateComposer();
  }
}

function retryMessage(message) {
  if (state.busy || !message.retryQuestion) return;

  const index = state.messages.indexOf(message);
  if (index !== -1) state.messages.splice(index, 1);
  if (message._node && message._node.parentNode) message._node.remove();

  requestAnswer(message.retryQuestion);
}

function clearChat() {
  if (state.chatController) state.chatController.abort();

  state.messages = [];
  state.busy = false;
  state.chatController = null;
  state.activeMessage = null;
  state.activeUserMessage = null;

  dom.chatLog.replaceChildren();
  renderEmptyChat();
  renderHistory();
  renderContextPanel(null);
  updateComposer();
  announce("New conversation started. Server-side memory was not deleted.");
}

/* ------------------------------------------------------------ command palette */

const PALETTE_ICONS = {
  new: '<path d="M12 5v14M5 12h14"/>',
  focus: '<path d="M4 6h16M4 12h10M4 18h7"/>',
  upload: '<path d="M12 16V4"/><path d="m7 9 5-5 5 5"/><path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>',
  paste: '<path d="M9 4h6v4H9z"/><path d="M7 6H5v14h14V6h-2"/>',
  left: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
  right: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/>',
  theme: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/>',
  clear: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="m6 6 1 14h10l1-14"/>',
  site: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  keys: '<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>',
};

function paletteActions() {
  return [
    { label: "New conversation", group: "Chat", icon: "new", hint: "", run: clearChat },
    { label: "Focus question composer", group: "Chat", icon: "focus", hint: "F2", run: focusComposer },
    { label: "Upload documents", group: "Documents", icon: "upload", hint: "⌘⇧U", run: openPicker },
    { label: "Paste text as a document", group: "Documents", icon: "paste", hint: "", run: openTextDialog },
    { label: "Toggle documents panel", group: "Layout", icon: "left", hint: "⌘B", run: toggleLeft },
    { label: "Toggle context panel", group: "Layout", icon: "right", hint: "⌘J", run: toggleRight },
    { label: "Refresh library", group: "Documents", icon: "refresh", hint: "", run: manualRefresh },
    { label: "Toggle light / dark theme", group: "Appearance", icon: "theme", hint: "", run: toggleTheme },
    { label: "Clear chat view", group: "Chat", icon: "clear", hint: "", run: clearChat },
    { label: "Keyboard shortcuts", group: "Help", icon: "keys", hint: "", run: openShortcuts },
    { label: "Open project site", group: "Navigate", icon: "site", hint: "", run: () => { window.location.href = "index.html"; } },
  ];
}

function focusComposer() {
  dom.question.focus();
  const length = dom.question.value.length;
  try {
    dom.question.setSelectionRange(length, length);
  } catch {
    // setSelectionRange can throw for some input types; focus is enough.
  }
}

function toggleTheme() {
  const button = document.getElementById("theme-toggle");
  if (button) button.click();
}

function renderPalette(query) {
  const term = String(query || "").trim().toLowerCase();
  const actions = paletteActions().filter((action) => {
    if (!term) return true;
    return (
      action.label.toLowerCase().includes(term) ||
      action.group.toLowerCase().includes(term)
    );
  });

  state.paletteItems = actions;
  state.paletteIndex = 0;
  dom.paletteList.replaceChildren();

  if (actions.length === 0) {
    dom.paletteList.append(el("li", "palette-empty", "No matching commands."));
    return;
  }

  let currentGroup = null;
  actions.forEach((action, index) => {
    if (action.group !== currentGroup) {
      currentGroup = action.group;
      dom.paletteList.append(el("li", "palette-group", action.group));
    }

    const item = el("li", "palette-item");
    item.setAttribute("role", "option");
    item.dataset.index = String(index);
    item.append(svgIcon(PALETTE_ICONS[action.icon] || PALETTE_ICONS.focus));
    item.append(el("span", null, action.label));
    if (action.hint) item.append(el("kbd", null, action.hint));
    if (index === 0) item.classList.add("is-active");

    item.addEventListener("click", () => runPaletteAction(index));
    dom.paletteList.append(item);
  });
}

function setPaletteIndex(index) {
  const options = Array.from(dom.paletteList.querySelectorAll('.palette-item'));
  if (options.length === 0) return;
  const clamped = Math.max(0, Math.min(options.length - 1, index));
  state.paletteIndex = clamped;
  options.forEach((option, optionIndex) => {
    option.classList.toggle("is-active", optionIndex === clamped);
  });
  options[clamped].scrollIntoView({ block: "nearest" });
}

function runPaletteAction(index) {
  const action = state.paletteItems[index];
  if (!action) return;
  closePalette();
  // Let the dialog close before actions that move focus or open another dialog.
  setTimeout(() => action.run(), 0);
}

function openPalette() {
  if (!dom.palette) return;
  dom.paletteInput.value = "";
  renderPalette("");
  dom.palette.showModal();
  dom.paletteInput.focus();
}

function closePalette() {
  if (dom.palette && dom.palette.open) dom.palette.close();
}

function openShortcuts() {
  if (dom.shortcutsDialog) dom.shortcutsDialog.showModal();
}

/* ------------------------------------------------------------------ events */

function bindEvents() {
  dom.bannerClose.addEventListener("click", () => setBanner(null));
  dom.logoutBtn?.addEventListener("click", () => logoutUser());

  if (dom.toggleLeft) dom.toggleLeft.addEventListener("click", toggleLeft);
  if (dom.toggleRight) dom.toggleRight.addEventListener("click", toggleRight);
  if (dom.collapseRight) dom.collapseRight.addEventListener("click", toggleRight);
  if (dom.newChat) dom.newChat.addEventListener("click", clearChat);

  dom.uploadBtn.addEventListener("click", openPicker);
  dom.pasteBtn.addEventListener("click", openTextDialog);
  dom.refreshDocs.addEventListener("click", manualRefresh);
  dom.clearChat.addEventListener("click", clearChat);
  if (dom.toggleFullscreen) {
    dom.toggleFullscreen.addEventListener("click", () => setFullscreen(!state.isFullscreen));
  }

  if (dom.openPalette) dom.openPalette.addEventListener("click", openPalette);
  if (dom.shortcutsBtn) dom.shortcutsBtn.addEventListener("click", openShortcuts);
  if (dom.shortcutsClose) dom.shortcutsClose.addEventListener("click", () => dom.shortcutsDialog.close());

  if (dom.palette) {
    dom.paletteInput.addEventListener("input", () => renderPalette(dom.paletteInput.value));
    dom.paletteInput.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setPaletteIndex(state.paletteIndex + 1);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        setPaletteIndex(state.paletteIndex - 1);
      } else if (event.key === "Enter") {
        event.preventDefault();
        runPaletteAction(state.paletteIndex);
      } else if (event.key === "Escape") {
        event.preventDefault();
        closePalette();
      }
    });
  }

  dom.dropzone.addEventListener("click", openPicker);
  dom.dropzone.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      openPicker();
    }
  });

  dom.fileInput.addEventListener("change", async () => {
    const files = Array.from(dom.fileInput.files || []);
    dom.fileInput.value = "";
    await handleFiles(files);
  });

  dom.dropzone.addEventListener("dragenter", (event) => {
    event.preventDefault();
    dom.dropzone.classList.add("is-dragover");
  });
  dom.dropzone.addEventListener("dragover", (event) => {
    event.preventDefault();
    dom.dropzone.classList.add("is-dragover");
  });
  dom.dropzone.addEventListener("dragleave", (event) => {
    if (!dom.dropzone.contains(event.relatedTarget)) {
      dom.dropzone.classList.remove("is-dragover");
    }
  });
  dom.dropzone.addEventListener("drop", async (event) => {
    event.preventDefault();
    dom.dropzone.classList.remove("is-dragover");
    await handleFiles(event.dataTransfer ? event.dataTransfer.files : []);
  });

  // Prevent the browser from navigating away when a file is dropped outside.
  document.addEventListener("dragover", (event) => event.preventDefault());
  document.addEventListener("drop", (event) => event.preventDefault());

  dom.selectAll.addEventListener("change", () => setSelectAll(dom.selectAll.checked));

  dom.topK.addEventListener("input", () => applyTopKFromInput());
  dom.topK.addEventListener("change", () => applyTopKFromInput({ commit: true }));
  dom.topK.addEventListener("blur", () => applyTopKFromInput({ commit: true }));
  dom.reasoningEffort.addEventListener("change", applyReasoningEffortFromInput);

  dom.question.addEventListener("input", () => {
    autoGrow();
    updateComposer();
  });
  dom.question.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (!dom.sendBtn.disabled) dom.chatForm.requestSubmit();
    }
  });

  dom.chatForm.addEventListener("submit", (event) => {
    event.preventDefault();
    sendQuestion(dom.question.value);
  });

  dom.chatLog.addEventListener("click", (event) => {
    const example = event.target.closest("[data-example]");
    if (example) {
      dom.question.value = example.dataset.example || "";
      autoGrow();
      updateComposer();
      dom.question.focus();
    }
  });

  dom.textClose.addEventListener("click", () => dom.textDialog.close());
  dom.textCancel.addEventListener("click", () => dom.textDialog.close());
  dom.textDialog.addEventListener("click", (event) => {
    if (event.target === dom.textDialog) dom.textDialog.close();
  });
  dom.textDialog.addEventListener("close", () => dom.pasteBtn.focus());

  dom.textTitle.addEventListener("input", () => {
    dom.textError.hidden = true;
  });
  dom.textContent.addEventListener("input", () => {
    dom.textCount.textContent = `${dom.textContent.value.length.toLocaleString()} / ${CONFIG.maxTextChars.toLocaleString()} characters`;
    dom.textError.hidden = true;
  });
  dom.textForm.addEventListener("submit", submitText);

  // Global keyboard shortcuts.
  document.addEventListener("keydown", (event) => {
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();

    if (mod && key === "k") {
      event.preventDefault();
      openPalette();
      return;
    }
    if (mod && key === "b") {
      event.preventDefault();
      toggleLeft();
      return;
    }
    if (mod && key === "j") {
      event.preventDefault();
      toggleRight();
      return;
    }
    if (mod && event.shiftKey && key === "u") {
      event.preventDefault();
      openPicker();
      return;
    }
    if (event.key === "F2") {
      event.preventDefault();
      focusComposer();
      return;
    }
    if (event.key === "Escape") {
      if (dom.palette && dom.palette.open) {
        closePalette();
        return;
      }
      if (isMobileLayout() && (state.leftOpen || state.rightOpen)) {
        state.leftOpen = false;
        state.rightOpen = false;
        applySidebarState();
      }
    }
  });

  window.addEventListener("resize", applySidebarState);

  window.addEventListener("beforeunload", () => {
    if (state.chatController) state.chatController.abort();
  });
}

function autoGrow() {
  dom.question.style.height = "auto";
  dom.question.style.height = `${Math.min(dom.question.scrollHeight, 160)}px`;
}

/* -------------------------------------------------------------------- init */

async function init() {
  if (dom.authGateLink) dom.authGateLink.href = loginUrl();

  // Validate the session before rendering anything user-specific.
  let user;
  try {
    user = await requireAuthentication();
  } catch {
    showAuthGate("Could not verify your session. Check your connection, then try again.");
    return;
  }
  if (!user) {
    showAuthGate("You need to sign in to open the document library.");
    return;
  }

  if (dom.userEmail) {
    dom.userEmail.textContent = user.email || "Signed in";
    dom.userEmail.title = `Signed in as ${user.email || "your account"}`;
  }
  if (dom.authGate) dom.authGate.hidden = true;
  if (dom.appShell) dom.appShell.hidden = false;

  renderMode();
  dom.topK.value = String(state.topK);
  dom.reasoningEffort.value = state.reasoningEffort;
  bindEvents();
  dom.chatEl = document.querySelector("main.chat");
  if (state.isFullscreen) setFullscreen(true);
  applySidebarState();
  renderLibrarySkeleton();
  renderEmptyChat({ replace: true });
  renderHistory();
  renderContextPanel(null);
  updateScopeUI();
  updateComposer();
  autoGrow();
  await loadInitial();
}

init();
