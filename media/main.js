try {
const vscode = acquireVsCodeApi();

const messagesEl = document.querySelector('#messages');
const welcomeEl = document.querySelector('#welcome');
const form = document.querySelector('#chatForm');
const promptInput = document.querySelector('#prompt');
const includeContext = document.querySelector('#includeContext');
const sendButton = document.querySelector('#sendButton');
const addContextButton = document.querySelector('#addContextButton');
const fileChips = document.querySelector('#fileChips');
const modelSelect = document.querySelector('#modelSelect');
const clearButton = document.querySelector('#clearButton');
const undoButton = document.querySelector('#undoButton');
const redoButton = document.querySelector('#redoButton');
const projectSelect = document.querySelector('#projectSelect');
// Prefix marking a <option> value as a global-catalog entry (a project Navy
// remembers but that isn't part of THIS window's workspace right now) rather
// than one of this window's own roots — see populateProjects/the change
// handler below and openCatalogProject on the extension side.
const CATALOG_OPTION_PREFIX = '__catalog__:';
const approvalQueue = document.querySelector('#approvalQueue');
const approvalModeSelect = document.querySelector('#approvalModeSelect');
// Index of the next message to be added, mirroring the extension's own
// this.messages array — it is what a rewind request names. Reset wherever the
// transcript is rebuilt, and only user and assistant messages count, because
// only those two are persisted.
let messageIndex = 0;
const commandApprovalSelect = document.querySelector('#commandApprovalSelect');
const thinkingLevelSelect = document.querySelector('#thinkingLevelSelect');
const contextSelect = document.querySelector('#contextSelect');
// An icon, as markup. The path data lives once in the sprite the HTML shell
// embeds (src/icons.js — Font Awesome Free, bundled, no network), so this is
// only a reference to it: an icon costs ~40 bytes here rather than a repeated
// path, and it inherits the surrounding colour through currentColor instead of
// being an emoji whose colour and shape the OS chooses for us.
//
// Decorative by default: every icon in Navy either sits beside its own text or
// on a control that already carries a title/aria-label, so announcing it again
// would just say everything twice. Pass `label` where the icon IS the content.
function icon(name, cls = '', label = '') {
  // The name reaches an href attribute, and the slash menu takes it from a
  // command definition a repository can write — so anything that is not an
  // icon id is dropped rather than trusted. An unknown-but-clean name renders
  // nothing, which is the right failure for a decorative glyph.
  const id = String(name).replace(/[^a-z0-9-]/g, '');
  const className = cls ? 'icon ' + cls : 'icon';
  const a11y = label ? `role="img" aria-label="${label}"` : 'aria-hidden="true"';
  return `<svg class="${className}" ${a11y}><use href="#i-${id}"/></svg>`;
}

const queuedBadge = document.querySelector('#queuedBadge');
// Counter behind the id stamped on every sent bubble (`data-queue-id`). A
// prompt sent while a turn is running has not reached any model yet, so it can
// still be taken back, and that id is how the extension names it when it says
// so. Deliberately NOT mirrored in a Map: the transcript already holds this,
// and a parallel index only creates a second thing to keep in step — the first
// version cleared it whenever a turn ended and so lost the handle to prompts
// queued BEHIND that turn, stranding their Cancel buttons on screen forever.
let queueSeq = 0;
const statusText = document.querySelector('#statusText');
const memoryButton = document.querySelector('#memoryButton');
const memoryCount = document.querySelector('#memoryCount');
const memoryPanel = document.querySelector('#memoryPanel');
const memoryContent = document.querySelector('#memoryContent');
const clearMemoryButton = document.querySelector('#clearMemoryButton');
const closeMemoryButton = document.querySelector('#closeMemoryButton');
const tokenCounterEl = document.querySelector('#tokenCounter');
const stepBadgeEl = document.querySelector('#stepBadge');
const rulesBadgeEl = document.querySelector('#rulesBadge');
const contextBarFill = document.querySelector('#contextBarFill');
const compactButton = document.querySelector('#compactButton');
// True from the click until the extension answers. Kept apart from isBusy: a
// compaction is not a turn, and a turn ending mid-compaction must not re-enable
// the button and invite a second one.
let compacting = false;
const settingsButton = document.querySelector('#settingsButton');
const settingsPanel = document.querySelector('#settingsPanel');
const settingsForm = document.querySelector('#settingsForm');
const closeSettingsButton = document.querySelector('#closeSettingsButton');
const settingProvider = document.querySelector('#settingProvider');
const settingHost = document.querySelector('#settingHost');
const settingApiBase = document.querySelector('#settingApiBase');
const settingApiKey = document.querySelector('#settingApiKey');
const settingSearchApiKey = document.querySelector('#settingSearchApiKey');
const settingTemperature = document.querySelector('#settingTemperature');
const settingEditFormat = document.querySelector('#settingEditFormat');
const settingSystemPrompt = document.querySelector('#settingSystemPrompt');
const settingSpeechVoice = document.querySelector('#settingSpeechVoice');
const settingSpeechRate = document.querySelector('#settingSpeechRate');
const settingHostGroup = document.querySelector('#settingHostGroup');
const settingOllamaMode = document.querySelector('#settingOllamaMode');
const settingOllamaModeGroup = document.querySelector('#settingOllamaModeGroup');
const settingApiBaseGroup = document.querySelector('#settingApiBaseGroup');
const settingApiKeyGroup = document.querySelector('#settingApiKeyGroup');
const attachButton = document.querySelector('#attachButton');
const fileAttachInput = document.querySelector('#fileAttachInput');
const imageLightbox = document.querySelector('#imageLightbox');
const lightboxImg = document.querySelector('#lightboxImg');
const lightboxClose = document.querySelector('#lightboxClose');
const lightboxOpen = document.querySelector('#lightboxOpen');
const lightboxBackdrop = document.querySelector('#lightboxBackdrop');
const searchButton = document.querySelector('#searchButton');
const exportButton = document.querySelector('#exportButton');
const searchBar = document.querySelector('#searchBar');
const searchInput = document.querySelector('#searchInput');
const searchClose = document.querySelector('#searchClose');
const shellPanel = document.querySelector('#shellPanel');
const shellOutput = document.querySelector('#shellOutput');
const shellPanelClose = document.querySelector('#shellPanelClose');
const sessionTabsEl = document.querySelector('#sessionTabs');

// Which session (project) this webview is currently displaying — null until
// the first tagged message arrives. See the multi-session gate at the top of
// the message listener below for how this is used and kept in sync.
let activeSessionId = null;

// Declared up here, with the other module-level state, because the dictation
// controls are wired near the top of the file — a const declared further down
// is in the temporal dead zone at that point and throws, taking the whole
// webview script with it.
const SPEECH_AVAILABLE = typeof window !== 'undefined'
  && typeof window.speechSynthesis !== 'undefined'
  && typeof window.SpeechSynthesisUtterance !== 'undefined';

// There is deliberately no SpeechRecognition here. Chromium defines
// webkitSpeechRecognition in every build, Electron included, and it then fails
// at start() — twice over:
//
//   * Permissions Policy. VS Code builds its webview iframe with
//     allow="cross-origin-isolated; autoplay; local-network-access;
//     clipboard-read; clipboard-write;" — no `microphone`. The mic is barred at
//     the document level, so every attempt ends in 'not-allowed'. Only VS Code
//     can change that attribute (microsoft/vscode#250568, still open).
//   * The recognition backend. Chromium's engine is a thin client for a Google
//     service keyed to Chrome itself; Electron ships without that key, so even
//     a permitted microphone ends in 'network'.
//
// Neither is reachable from a webview, so dictation happens in the user's own
// browser instead — see src/dictation-bridge.js. Speech synthesis (above) is
// unaffected: it needs no permission and works here fine.

let activeAssistantMessage = null;
let activeAssistantBubble = null;
let activeAssistantContent = '';
let activeThinkingEl = null;       // the live "Thinking" <details> for native reasoning
let activeThinkingContentEl = null;
let lastAssistantMessage = null;  // persists after 'done' so 'applied' can find apply buttons
let userScrolledUp = false;
let activeFilePath = '';
let attachedFiles = [];
let cachedWorkspaceFiles = [];
let isBusy = false;
let busyWatchdog = null;
let slashDropdownVisible = false;
let pastedImages = []; // Array of { dataUrl, mimeType, name? }
let attachedTexts = []; // Array of { name, content } — text/code files picked from disk

function setStatus(text) {
  if (statusText) {
    statusText.textContent = text;
  }
}

function updateSendButton() {
  // When busy, the send button becomes a stop button and must stay enabled
  const hasText = promptInput.value.trim().length > 0;
  const shouldDisable = !hasText && !isBusy;
  sendButton.disabled = shouldDisable;
}

function updateAddButton() {
  if (addContextButton) {
    addContextButton.disabled = !activeFilePath || attachedFiles.includes(activeFilePath) || isBusy;
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  // Sending ends dictation. Leaving the microphone live would append the next
  // thing said to a box the user has just emptied, which reads as Navy typing
  // by itself.
  if (dictation.active) dictationStop();
  sendPrompt();
});

promptInput.addEventListener('input', () => {
  autoResize();
  updateSendButton();
  handleAtMention();
  handleSlashCommand();
});

// Returns the open autocomplete dropdown (slash or @-mention), or null.
function getOpenDropdown() {
  for (const id of ['slashDropdown', 'atDropdown']) {
    const d = document.getElementById(id);
    if (d && d.style.display !== 'none' && d.children.length) return d;
  }
  return null;
}

// Keeps the composer's combobox attributes matching whichever menu is open.
// Called from every place that opens, closes or moves the highlight in one, so
// the input and the listbox can never disagree about what is showing.
//
// aria-activedescendant is the only way a screen reader can follow an arrow-key
// highlight that never moves DOM focus — focus stays in the textarea the whole
// time, so without it the highlight is silent. It points at an id, which is why
// the options are given one here rather than left anonymous.
function syncComboboxState() {
  if (!promptInput) return;
  const dropdown = getOpenDropdown();
  if (!dropdown) {
    promptInput.setAttribute('aria-expanded', 'false');
    promptInput.removeAttribute('aria-controls');
    promptInput.removeAttribute('aria-activedescendant');
    return;
  }
  const items = [...dropdown.children];
  items.forEach((it, i) => { if (!it.id) it.id = dropdown.id + '-opt-' + i; });
  promptInput.setAttribute('aria-expanded', 'true');
  promptInput.setAttribute('aria-controls', dropdown.id);
  const active = items.find(i => i.classList.contains('active'));
  if (active) promptInput.setAttribute('aria-activedescendant', active.id);
  else promptInput.removeAttribute('aria-activedescendant');
}

function moveDropdownSelection(dropdown, dir) {
  const items = [...dropdown.children];
  let idx = items.findIndex(i => i.classList.contains('active'));
  if (idx !== -1) items[idx].classList.remove('active');
  idx = idx === -1 ? (dir > 0 ? 0 : items.length - 1) : (idx + dir + items.length) % items.length;
  items.forEach((it, i) => {
    it.classList.toggle('active', i === idx);
    it.setAttribute('aria-selected', i === idx ? 'true' : 'false');
  });
  // ARIA before scrolling, not after: scrollIntoView is presentation and can be
  // absent (jsdom has no layout, so it is missing there outright). Announcing
  // the highlight must not depend on a call that might not exist.
  syncComboboxState();
  items[idx].scrollIntoView?.({ block: 'nearest' });
}

promptInput.addEventListener('keydown', (event) => {
  // Keyboard navigation for the slash-command / @-mention dropdowns.
  const dropdown = getOpenDropdown();
  if (dropdown) {
    if (event.key === 'ArrowDown') { event.preventDefault(); moveDropdownSelection(dropdown, 1); return; }
    if (event.key === 'ArrowUp')   { event.preventDefault(); moveDropdownSelection(dropdown, -1); return; }
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      const target = dropdown.querySelector('.active') || dropdown.firstElementChild;
      // Items act on mousedown (to beat textarea blur) — trigger the same path.
      target?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      return;
    }
  }
  if (event.key === 'Escape') { hideAtDropdown(); hideSlashDropdown(); return; }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    sendPrompt();
  }
});

promptInput.addEventListener('blur', () => {
  // Slight delay so mousedown on a dropdown item fires first.
  setTimeout(hideAtDropdown, 150);
  setTimeout(hideSlashDropdown, 150);
});

promptInput.addEventListener('paste', (e) => {
  const items = e.clipboardData?.items || [];
  for (const item of items) {
    if (item.type.startsWith('image/')) {
      e.preventDefault();
      const blob = item.getAsFile();
      const reader = new FileReader();
      reader.onload = (ev) => {
        pastedImages.push({ dataUrl: ev.target.result, mimeType: item.type });
        renderImagePreviews();
      };
      reader.readAsDataURL(blob);
    }
  }
});

// ── File attach button ────────────────────────────────────────────────────────
attachButton?.addEventListener('click', () => fileAttachInput?.click());

fileAttachInput?.addEventListener('change', (e) => {
  const files = Array.from(e.target.files || []);
  for (const file of files) {
    const reader = new FileReader();
    if (file.type.startsWith('image/')) {
      reader.onload = (ev) => {
        pastedImages.push({ dataUrl: ev.target.result, mimeType: file.type, name: file.name });
        renderImagePreviews();
      };
      reader.readAsDataURL(file);
    } else {
      const name = file.name;
      reader.onload = (ev) => {
        attachedTexts.push({ name, content: String(ev.target.result) });
        renderAttachedTextChips();
      };
      reader.readAsText(file);
    }
  }
  e.target.value = ''; // reset so same file can be picked again
});

// ── Lightbox ─────────────────────────────────────────────────────────────────
// `file` is set for a picture that exists on disk - a screenshot Navy saved -
// and offers to hand it to the editor's image viewer, which zooms and pans.
// A pasted image passes none: it is in the composer, not in a file.
let lightboxFile = '';

function openLightbox(src, file = '') {
  if (!imageLightbox || !lightboxImg) return;
  lightboxImg.src = src;
  lightboxFile = file || '';
  lightboxOpen?.classList.toggle('hidden', !lightboxFile);
  imageLightbox.classList.remove('hidden');
}

function closeLightbox() {
  if (!imageLightbox) return;
  imageLightbox.classList.add('hidden');
  lightboxImg.src = '';
  lightboxFile = '';
  lightboxOpen?.classList.add('hidden');
}

lightboxOpen?.addEventListener('click', () => {
  if (lightboxFile) vscode.postMessage({ type: 'openImage', file: lightboxFile });
});
lightboxBackdrop?.addEventListener('click', closeLightbox);
lightboxClose?.addEventListener('click', closeLightbox);
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  // Innermost surface first: with the lightbox open over the settings panel,
  // Escape should close the image, not the panel underneath it.
  if (imageLightbox && !imageLightbox.classList.contains('hidden')) { closeLightbox(); return; }
  // Settings was the one dismissible surface that ignored Escape — the
  // dropdowns, the lightbox and the search bar all close on it, so the panel
  // not doing so was the odd one out rather than a decision.
  if (outlinePanel && outlinePanel.style.display !== 'none') {
    closeOutline();
    outlineButton?.focus();    // don't strand focus on a node that just went away
    return;
  }
  if (settingsPanel && settingsPanel.style.display !== 'none') {
    settingsPanel.style.display = 'none';
    settingsButton?.focus();
  }
});

sendButton.addEventListener('click', (event) => {
  if (isBusy) {
    event.preventDefault();
    event.stopPropagation();
    vscode.postMessage({ type: 'stop' });
    // Immediate feedback: killing a running command takes a beat, and with no
    // sign the click registered it reads as "Stop does nothing" and gets
    // jabbed again. 'done'/'aborted' clears this.
    if (statusText) statusText.textContent = 'Stopping…';
    sendButton.classList.add('stopping');
  }
});

clearButton.addEventListener('click', () => {
  vscode.postMessage({ type: 'clear' });
});

// The extension refuses a compaction mid-turn as well, but disabling the button
// keeps that refusal from being the normal path. The label changes while it
// works because the summary call can take several seconds on a slow model.
compactButton?.addEventListener('click', () => {
  if (compactButton.disabled) return;
  compacting = true;
  compactButton.disabled = true;
  compactButton.textContent = 'Compacting…';
  vscode.postMessage({ type: 'compactContext' });
});

projectSelect?.addEventListener('change', () => {
  if (projectSelect.value === '__forget_projects__') {
    // Opens VS Code's own picker; the dropdown goes straight back to the
    // project it was showing, and redraws once the list has changed.
    vscode.postMessage({ type: 'forgetProjects' });
    projectSelect.value = projectSelect.dataset.lastValue || '';
    return;
  }
  if (projectSelect.value === '__add_folder__') {
    vscode.postMessage({ type: 'openFolder' });
    setTimeout(() => {
      if (projectSelect.value === '__add_folder__') {
        projectSelect.value = projectSelect.dataset.lastValue || '';
      }
    }, 500);
    return;
  }
  if (projectSelect.value.startsWith(CATALOG_OPTION_PREFIX)) {
    const picked = projectSelect.value.slice(CATALOG_OPTION_PREFIX.length);
    vscode.postMessage({ type: 'openCatalogProject', root: picked });
    // Picking a catalog entry is never itself a direct switch — it opens a
    // dialog (open here / add to workspace) that can be dismissed, or
    // reloads the window — so revert the visible selection until a real
    // workspaceFolders update confirms what actually happened.
    setTimeout(() => {
      if (projectSelect.value.startsWith(CATALOG_OPTION_PREFIX)) {
        projectSelect.value = projectSelect.dataset.lastValue || '';
      }
    }, 500);
    return;
  }
  projectSelect.dataset.lastValue = projectSelect.value;
  vscode.postMessage({ type: 'setProjectRoot', root: projectSelect.value });
});

undoButton?.addEventListener('click', () => {
  vscode.postMessage({ type: 'undoLast' });
});

redoButton?.addEventListener('click', () => {
  vscode.postMessage({ type: 'redoLast' });
});

addContextButton.addEventListener('click', () => {
  if (activeFilePath && !attachedFiles.includes(activeFilePath)) {
    attachedFiles.push(activeFilePath);
    renderFileChips();
    updateAddButton();
  }
});

modelSelect.addEventListener('change', () => {
  vscode.postMessage({ type: 'setModel', model: modelSelect.value });
});

approvalModeSelect?.addEventListener('change', () => {
  vscode.postMessage({ type: 'setApprovalMode', scope: 'edit', mode: approvalModeSelect.value });
});

commandApprovalSelect?.addEventListener('change', () => {
  vscode.postMessage({ type: 'setApprovalMode', scope: 'command', mode: commandApprovalSelect.value });
});

// Welcome chips insert a starter prompt into the composer (prompts ending in a
// space are templates for the user to complete).
welcomeEl?.addEventListener('click', (e) => {
  const chip = e.target.closest('.welcome-chip');
  const p = chip?.dataset.prompt;
  if (!p) return;
  promptInput.value = p;
  promptInput.focus();
  promptInput.selectionStart = promptInput.selectionEnd = p.length;
  autoResize();
  updateSendButton();
});

contextSelect?.addEventListener('change', () => {
  vscode.postMessage({ type: 'setContextWindow', tokens: Number(contextSelect.value) || 0 });
});

thinkingLevelSelect?.addEventListener('change', () => {
  vscode.postMessage({ type: 'setThinkingLevel', level: thinkingLevelSelect.value });
});

memoryButton?.addEventListener('click', () => {
  if (!memoryPanel) return;
  const visible = memoryPanel.style.display !== 'none';
  memoryPanel.style.display = visible ? 'none' : 'block';
  if (!visible) vscode.postMessage({ type: 'getMemory' });
});

closeMemoryButton?.addEventListener('click', () => {
  memoryPanel.style.display = 'none';
});

// Note: window.confirm() is blocked inside VS Code webviews — the extension shows
// a native confirmation modal instead.
clearMemoryButton?.addEventListener('click', () => {
  vscode.postMessage({ type: 'clearMemory' });
});

// ── Search ───────────────────────────────────────────────────────────────────

let _searchMatches = [];
let _searchIdx = -1;

function openSearch() {
  if (!searchBar) return;
  searchBar.style.display = 'flex';
  searchInput?.focus();
}

function closeSearch() {
  if (searchBar) searchBar.style.display = 'none';
  filterMessages('');
  _searchMatches = []; _searchIdx = -1;
  // Leaving focus on a control that just went away strands the keyboard in
  // nowhere; the prompt is where you were headed anyway.
  promptInput?.focus();
}

// A search that matches nothing hides every message, which left the panel
// completely blank with the only explanation being a small "0 results" up in
// the search bar — easy to read as "the chat is gone" rather than "nothing
// matched". Created on demand rather than declared in the markup because
// renderHistory() clears #messages wholesale.
function searchEmptyEl() {
  let el = document.getElementById('searchEmpty');
  if (!el) {
    el = document.createElement('p');
    el.id = 'searchEmpty';
    el.className = 'search-empty';
    messagesEl.appendChild(el);
  } else if (el.parentElement !== messagesEl) {
    messagesEl.appendChild(el);   // survived a re-render elsewhere
  }
  return el;
}

function setSearchCount(text) {
  const countEl = document.getElementById('searchCount');
  if (countEl) countEl.textContent = text;
}

function filterMessages(query) {
  const q = query.toLowerCase().trim();
  _searchMatches = [];
  _searchIdx = -1;
  document.querySelectorAll('.message').forEach(el => {
    el.classList.remove('search-current');
    if (!q) { el.style.display = ''; return; }
    const text = el.textContent.toLowerCase();
    const hit = text.includes(q);
    el.style.display = hit ? '' : 'none';
    if (hit) _searchMatches.push(el);
  });

  const empty = searchEmptyEl();
  if (q && _searchMatches.length === 0) {
    // The term is quoted back because it is often a typo, and seeing it is what
    // makes that obvious.
    empty.textContent = 'No messages match “' + query.trim() + '”.';
    empty.hidden = false;
  } else {
    empty.hidden = true;
  }

  // "1 results" was wrong every time exactly one thing matched, which is a
  // common outcome for a search.
  const n = _searchMatches.length;
  setSearchCount(!q ? '' : n === 0 ? 'no matches' : n === 1 ? '1 result' : n + ' results');
}

// Enter walks the matches, Shift+Enter walks back — the behaviour every other
// find bar has. _searchIdx has been declared since this feature landed and was
// never read: the matches were collected and then there was no way to visit
// them, so a search on a long chat left you scrolling by hand.
function stepSearch(dir) {
  if (!_searchMatches.length) return;
  _searchMatches[_searchIdx]?.classList.remove('search-current');
  _searchIdx = (_searchIdx + dir + _searchMatches.length) % _searchMatches.length;
  const el = _searchMatches[_searchIdx];
  el.classList.add('search-current');
  userScrolledUp = true; // an explicit jump: the live chat must not pull the reader off the match
  el.scrollIntoView?.({ block: 'center' });
  updateJumpLatest();
  setSearchCount((_searchIdx + 1) + ' of ' + _searchMatches.length);
}

searchButton?.addEventListener('click', openSearch);
searchClose?.addEventListener('click', closeSearch);
searchInput?.addEventListener('input', () => filterMessages(searchInput.value));
searchInput?.addEventListener('keydown', e => {
  if (e.key === 'Escape') { closeSearch(); return; }
  if (e.key === 'Enter') { e.preventDefault(); stepSearch(e.shiftKey ? -1 : 1); }
});

document.addEventListener('keydown', ev => {
  if ((ev.ctrlKey || ev.metaKey) && ev.key === 'f') { ev.preventDefault(); openSearch(); }
  // Ctrl+O sits beside Ctrl+F deliberately: search is for when you remember the
  // words, the outline is for when you only remember roughly when you asked.
  if ((ev.ctrlKey || ev.metaKey) && ev.key === 'o') { ev.preventDefault(); toggleOutline(); }
});



// The scrollbar's real width, measured off the element rather than assumed.
// The stylesheet asks for 5px, but VS Code's webview host applies its own
// scrollbar styling on top, so the drawn width can be larger — which is why
// parking the arrows at "requested width + 1px" still left them on the track.
//
// offsetWidth - clientWidth is the space the scrollbar actually takes out of the
// box. It reports 0 for an overlay scrollbar, which draws over the content
// instead of reserving room, so the requested width is used as a floor.
const SCROLLBAR_MIN = 5;
const SCROLL_ARROW_GAP = 4;

function syncScrollArrowInset() {
  if (!messagesEl) return;
  const measured = messagesEl.offsetWidth - messagesEl.clientWidth;
  const width = Math.max(measured, SCROLLBAR_MIN);
  document.documentElement.style.setProperty(
    '--scroll-arrow-inset', (width + SCROLL_ARROW_GAP) + 'px');
}

// Re-measured on resize: a scrollbar can appear or disappear as the panel is
// dragged wider or narrower, and its width can differ between displays.
window.addEventListener('resize', syncScrollArrowInset);
syncScrollArrowInset();

// ── Step one message at a time ───────────────────────────────────────────────
// The outline is for going somewhere you already have in mind. These are for
// reading back through a conversation a turn at a time, without hunting for
// where one message ends and the next begins — which is genuinely hard in a
// long reply full of cards and code blocks.
//
// Position is set with scrollTop rather than scrollIntoView(): the message is
// meant to land at the TOP of the view, since what you want is the start of it,
// and scrollIntoView's alignment is advisory once a container is involved.
// The two arrows sit at the top and bottom ends of the scrollbar rather than in
// a cluster above the composer: that is where a reader's eye already is when
// they are moving through a long transcript, and it costs no width at all.
const msgPrevBtn = document.querySelector('#msgPrev');
const msgNextBtn = document.querySelector('#msgNext');

// Positions are measured against the scroll container, never with offsetTop.
// offsetTop is relative to the nearest POSITIONED ancestor, and .messages is not
// positioned — so it was measured from the page and silently included the height
// of everything above the transcript. That is why the jumps were wrong only
// sometimes: the error is exactly the topbar's height, which changes when it
// wraps to two rows on a narrow sidebar and when a panel opens above.
//
// A rect delta has no such origin problem, and lands the message exactly at the
// top of the view — which is what these arrows are for.
const MSG_STEP_EPSILON = 2;   // px, for float rounding only — not a visual offset

// How far the element sits below the top edge of the scroll container, right
// now. Scrolling by exactly this amount puts its top edge at the top of the view.
function messageOffsetWithin(el) {
  return el.getBoundingClientRect().top - messagesEl.getBoundingClientRect().top;
}

// The arrows step between USER messages: each one starts a turn, so this walks
// the conversation question by question, the same units the outline lists.
// Stepping over assistant replies as well would mean two presses per exchange
// and landing halfway through a reply full of cards.
// Messages hidden by an active search are skipped — they have no box to scroll to.
function userTurns() {
  return [...messagesEl.querySelectorAll('.message.user')]
    // A cancelled queued prompt is still the user's text on screen, but it was
    // never sent and so never started a turn — listing it would offer a jump to
    // a question the conversation does not actually contain.
    .filter(el => el.style.display !== 'none' && !el.classList.contains('is-cancelled'));
}

// Which turn the reader is on: the last one whose top edge has passed the top of
// the view. -1 means they are above the first turn, which is a real position
// (the transcript has padding, and assistant content can precede it) and not the
// same as being on turn 0.
function currentTurnIndex(list) {
  let idx = -1;
  for (let i = 0; i < list.length; i++) {
    if (messageOffsetWithin(list[i]) <= MSG_STEP_EPSILON) idx = i;
    else break;
  }
  return idx;
}

function stepMessage(dir) {
  const list = userTurns();
  if (!list.length) return;
  const here = currentTurnIndex(list);
  let next;
  if (here === -1) {
    // Above the first turn: there is nothing before it to go back to.
    if (dir < 0) return;
    next = 0;
  } else {
    next = Math.min(list.length - 1, Math.max(0, here + dir));
    if (next === here) return;
  }
  // Exactly the top of the message, with no slack — landing a few pixels short
  // leaves the previous message's last line on screen, which reads as having
  // arrived in the wrong place.
  // The reader's own move, like the wheel: without this the scroll it causes
  // looks like content shifting under a follower, and is "corrected" straight
  // back to the bottom (see the scroll handler).
  noteUserScroll();
  messagesEl.scrollTop += messageOffsetWithin(list[next]);
  // Stepping is deliberate movement, so autoscroll must not haul the reader back
  // down mid-reply — unless they stepped onto the last turn, which is the same
  // thing as choosing to follow along again.
  userScrolledUp = next < list.length - 1;
  updateChatNav();
}

function updateChatNav() {
  // A scrollbar appears the moment content first overflows, so its width is
  // re-checked alongside the arrows that sit beside it.
  syncScrollArrowInset();
  const list = userTurns();
  // Hidden when there is nothing to navigate: one turn, or a conversation short
  // enough to fit without scrolling. Two permanently dead arrows are worse than
  // no arrows — they read as broken rather than as "nothing to do here".
  const scrollable = messagesEl.scrollHeight > messagesEl.clientHeight + 1;
  const navigable = list.length >= 2 && scrollable;
  if (!navigable) {
    if (msgPrevBtn) msgPrevBtn.hidden = true;
    if (msgNextBtn) msgNextBtn.hidden = true;
    return;
  }

  const here = currentTurnIndex(list);
  const atBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight <= 1;
  // Both arrows stay put and go DISABLED at their ends; only "there is nothing
  // to navigate at all" hides them, and that is a state a conversation sits in
  // rather than passes through.
  //
  // They used to hide individually, which was tidier and wrong. Next hides at
  // the bottom and Prev at the top — and the bottom is where every reply leaves
  // you — so in ordinary scrolling each arrow blinked in and out independently.
  // A control that is sometimes not there cannot be aimed at, and reads as
  // broken rather than as considerate. A greyed arrow over the text is a much
  // smaller cost than a moving target.
  if (msgPrevBtn) {
    msgPrevBtn.hidden = false;
    msgPrevBtn.disabled = here <= 0;
  }
  // A short last turn near the bottom can never reach the top of the view, so
  // without the atBottom check Next would sit enabled and do nothing when pressed.
  if (msgNextBtn) {
    msgNextBtn.hidden = false;
    msgNextBtn.disabled = here >= list.length - 1 || atBottom;
  }
}

msgPrevBtn?.addEventListener('click', () => stepMessage(-1));
msgNextBtn?.addEventListener('click', () => stepMessage(1));

document.addEventListener('keydown', (e) => {
  if (!e.altKey || e.ctrlKey || e.metaKey) return;
  if (e.key === 'ArrowUp')   { e.preventDefault(); stepMessage(-1); }
  if (e.key === 'ArrowDown') { e.preventDefault(); stepMessage(1); }
});

// ── Chat outline ─────────────────────────────────────────────────────────────
// Navigation for a long conversation. Scrolling was the only way back to
// something asked twenty turns ago, and search only helps when you remember the
// words. The outline lists the turns and jumps to one.
//
// Rebuilt from the DOM every time it opens rather than maintained alongside it.
// A parallel list would have to be kept in step with restore, tab switching,
// clearing and every path that appends a turn — and the failure mode of getting
// that wrong is an outline that navigates to the wrong place, which is worse
// than no outline.
const outlineButton = document.querySelector('#outlineButton');
const outlinePanel = document.querySelector('#outlinePanel');
const outlineListEl = document.querySelector('#outlineList');

const OUTLINE_LABEL_MAX = 72;

function outlineLabelFor(article, index) {
  const raw = (article.dataset.outlineText || article.textContent || '').trim();
  // First non-empty line: a prompt often opens with context and the first line
  // is the part that identifies it. Whitespace is collapsed so a pasted block
  // does not render as one very tall row.
  const firstLine = raw.split('\n').map(l => l.trim()).find(Boolean) || '(empty prompt)';
  const flat = firstLine.replace(/\s+/g, ' ');
  return {
    n: index + 1,
    text: flat.length > OUTLINE_LABEL_MAX ? flat.slice(0, OUTLINE_LABEL_MAX - 1) + '…' : flat,
    full: raw,
  };
}

// Deliberately the same list the arrows step through. They used to be two
// separate queries and only one of them filtered out messages hidden by an
// active search — so with a search running the outline still offered the turns
// it had just hidden, and choosing one scrolled to an element with no box at
// all, landing at a nonsense position with nothing to show for it.
const outlineTurns = userTurns;

function renderOutline() {
  if (!outlineListEl) return;
  const turns = outlineTurns();
  outlineListEl.innerHTML = '';

  const empty = document.querySelector('#outlineEmpty');
  const count = document.querySelector('#outlineCount');
  if (empty) empty.hidden = turns.length > 0;
  if (count) count.textContent = turns.length ? turns.length + (turns.length === 1 ? ' turn' : ' turns') : '';

  turns.forEach((article, i) => {
    const { n, text, full } = outlineLabelFor(article, i);
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'outline-row';
    row.setAttribute('role', 'listitem');
    // The full prompt on the tooltip, because the row is one truncated line and
    // the difference between two similar prompts is often past the cut.
    row.title = full;

    const num = document.createElement('span');
    num.className = 'outline-num';
    num.textContent = n;
    const label = document.createElement('span');
    label.className = 'outline-label';
    label.textContent = text;
    row.append(num, label);

    row.addEventListener('click', () => jumpToTurn(article));
    outlineListEl.appendChild(row);
  });
}

// Scrolling alone leaves you at a wall of text with no idea which one you asked
// for, so the target is briefly marked. The class is removed on a timer rather
// than left, since a permanent highlight would accumulate one per jump.
let _outlineFlashTimer = null;
function jumpToTurn(article) {
  closeOutline();
  // Same measurement the arrows use, so a jump from the outline and a step with
  // the arrows land a message in exactly the same place. scrollIntoView would
  // also work here, but it is advisory once a scroll container is involved and
  // would leave the two paths free to disagree.
  messagesEl.scrollTop += messageOffsetWithin(article);
  // Jumping is an explicit move away from the bottom; autoscroll must not drag
  // the reader straight back down on the next chunk.
  userScrolledUp = true;
  updateJumpLatest?.();
  for (const el of messagesEl.querySelectorAll('.outline-target')) el.classList.remove('outline-target');
  article.classList.add('outline-target');
  clearTimeout(_outlineFlashTimer);
  _outlineFlashTimer = setTimeout(() => article.classList.remove('outline-target'), 1600);
}

function openOutline() {
  if (!outlinePanel) return;
  // Settings and the outline are both full-width sheets under the topbar, each
  // up to 60–75vh. Open together they leave almost nothing of the conversation
  // showing, and neither is something you read while using the other.
  if (settingsPanel) settingsPanel.style.display = 'none';
  renderOutline();
  outlinePanel.style.display = 'block';
  outlineButton?.setAttribute('aria-expanded', 'true');
  // Focus the first entry so the panel is usable from the keyboard the moment
  // it opens, rather than needing a Tab through it first.
  outlineListEl?.querySelector('.outline-row')?.focus();
}

function closeOutline() {
  if (!outlinePanel) return;
  outlinePanel.style.display = 'none';
  outlineButton?.setAttribute('aria-expanded', 'false');
}

function toggleOutline() {
  if (!outlinePanel) return;
  if (outlinePanel.style.display === 'none' || !outlinePanel.style.display) openOutline();
  else { closeOutline(); outlineButton?.focus(); }
}

outlineButton?.addEventListener('click', toggleOutline);
document.querySelector('#outlineClose')?.addEventListener('click', () => {
  closeOutline();
  outlineButton?.focus();
});

// Up/Down walk the list; Home/End reach the ends of a long conversation without
// a dozen keypresses. Enter and Space come free with <button>.
outlineListEl?.addEventListener('keydown', (e) => {
  const rows = [...outlineListEl.querySelectorAll('.outline-row')];
  const here = rows.indexOf(document.activeElement);
  if (here === -1) return;
  const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
  if (!step && e.key !== 'Home' && e.key !== 'End') return;
  e.preventDefault();
  const next = e.key === 'Home' ? 0
    : e.key === 'End' ? rows.length - 1
    : (here + step + rows.length) % rows.length;
  rows[next]?.focus();
});

// ── Export ───────────────────────────────────────────────────────────────────

// The export is built by the extension from the saved chat, not scraped from the
// panel: the panel only ever holds part of a long conversation (a restored chat
// renders its last turns; a long live one moves older turns out of the page),
// so an export built from it silently dropped the rest.
exportButton?.addEventListener('click', () => {
  vscode.postMessage({ type: 'exportConversation' });
});

// ── Shell panel ──────────────────────────────────────────────────────────────

shellPanelClose?.addEventListener('click', () => {
  if (shellPanel) shellPanel.style.display = 'none';
  if (shellOutput) shellOutput.textContent = '';
});

// Clear shell panel at start of each new turn so output is fresh.

// ── Drag-and-drop files onto chat ────────────────────────────────────────────

function handleDroppedFiles(files) {
  for (const file of files) {
    if (file.type.startsWith('image/')) {
      const reader = new FileReader();
      reader.onload = ev => {
        pastedImages.push({ dataUrl: ev.target.result, name: file.name });
        renderImagePreviews();
      };
      reader.readAsDataURL(file);
    } else {
      const reader = new FileReader();
      reader.onload = ev => {
        attachedTexts.push({ name: file.name, content: ev.target.result });
        renderAttachedTextChips();
      };
      reader.readAsText(file);
    }
  }
}

[messagesEl, document.querySelector('.input-area')].forEach(el => {
  if (!el) return;
  el.addEventListener('dragover', e => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; el.classList.add('drag-over'); });
  el.addEventListener('dragleave', () => el.classList.remove('drag-over'));
  el.addEventListener('drop', e => { e.preventDefault(); el.classList.remove('drag-over'); handleDroppedFiles([...e.dataTransfer.files]); });
});

// ── Settings panel ──────────────────────────────────────────────────────────

// Each provider's real default API base URL — auto-filled into the URL box so the
// user never has to type it (they can still edit it for a proxy / self-hosted
// gateway). These are stable infrastructure endpoints, mirrored from
// src/providers/endpoints.js (the extension's source of truth for requests).
const PROVIDER_DEFAULTS = {
  ollama:     { base: '',                                              needsKey: false, baseHint: '' },
  lmstudio:   { base: 'http://localhost:1234/v1',                      needsKey: false, baseHint: 'LM Studio local server URL. Change the port if yours differs.' },
  anthropic:  { base: 'https://api.anthropic.com',                     needsKey: true,  baseHint: 'Anthropic endpoint. Edit only for a proxy/gateway.' },
  openai:     { base: 'https://api.openai.com/v1',                     needsKey: true,  baseHint: 'OpenAI endpoint. Edit only for a proxy/gateway.' },
  deepseek:   { base: 'https://api.deepseek.com/v1',                   needsKey: true,  baseHint: 'DeepSeek endpoint. Edit only for a proxy/gateway.' },
  gemini:     { base: 'https://generativelanguage.googleapis.com/v1beta/openai', needsKey: true, baseHint: "Google's OpenAI-compatible endpoint. Edit only for a proxy/gateway." },
  xai:        { base: 'https://api.x.ai/v1',                           needsKey: true,  baseHint: 'xAI Grok endpoint. Edit only for a proxy/gateway.' },
  zai:        { base: 'https://api.z.ai/api/paas/v4',                  needsKey: true,  baseHint: 'z.ai (GLM) endpoint. Use https://api.z.ai/api/coding/paas/v4 for a GLM Coding Plan subscription, or https://open.bigmodel.cn/api/paas/v4 for a mainland-China account.' },
  groq:       { base: 'https://api.groq.com/openai/v1',                needsKey: true,  baseHint: 'Groq endpoint. Edit only for a proxy/gateway.' },
  openrouter: { base: 'https://openrouter.ai/api/v1',                  needsKey: true,  baseHint: 'OpenRouter endpoint. Edit only for a proxy/gateway.' },
  moonshot:   { base: 'https://api.moonshot.ai/v1',                    needsKey: true,  baseHint: 'Moonshot (Kimi) international endpoint. Use https://api.moonshot.cn/v1 for a mainland-China account.' },
  qwen:       { base: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', needsKey: true, baseHint: 'Alibaba DashScope international endpoint. Use https://dashscope.aliyuncs.com/compatible-mode/v1 for a mainland-China account.' },
  minimax:    { base: 'https://api.minimax.io/v1',                     needsKey: true,  baseHint: 'MiniMax international endpoint. Use https://api.minimax.chat/v1 for a mainland-China account. (api.minimaxi.com is the older host and rejects current keys.)' },
  mimo:       { base: 'https://api.xiaomimimo.com/v1',                 needsKey: true,  baseHint: 'Xiaomi MiMo endpoint. Edit only for a proxy/gateway.' },
  deepinfra:  { base: 'https://api.deepinfra.com/v1/openai',           needsKey: true,  baseHint: 'DeepInfra OpenAI-compatible endpoint. Edit only for a proxy/gateway.' },
  opencode:   { base: 'https://opencode.ai/inference/openai/v1',       needsKey: true,  baseHint: 'OpenCode Zen (pay-as-you-go) endpoint. For an OpenCode Go subscription, pick the OpenCode Go provider instead.' },
  'opencode-go': { base: 'https://opencode.ai/inference/go/openai/v1', needsKey: true,  baseHint: 'OpenCode Go (subscription) endpoint. For pay-as-you-go credits, pick the OpenCode Zen provider instead.' },
  custom:     { base: '',                                              needsKey: false, baseHint: 'Full base URL of your OpenAI-compatible API endpoint.' },
};

function updateSettingsFieldVisibility(isProviderChange) {
  const p = settingProvider?.value || 'ollama';
  const info = PROVIDER_DEFAULTS[p] || PROVIDER_DEFAULTS.custom;

  // Ollama can be a local install or Ollama Cloud. Cloud needs an API key and
  // no host at all, so the two fields swap over based on the mode rather than
  // on the provider alone.
  const isOllama = p === 'ollama';
  const ollamaCloud = isOllama && settingOllamaMode?.value === 'cloud';
  if (settingOllamaModeGroup) settingOllamaModeGroup.style.display = isOllama ? '' : 'none';
  if (settingHostGroup) settingHostGroup.style.display = (isOllama && !ollamaCloud) ? '' : 'none';
  if (settingApiBaseGroup) settingApiBaseGroup.style.display = !isOllama ? '' : 'none';
  if (settingApiKeyGroup)  settingApiKeyGroup.style.display  = (info.needsKey || ollamaCloud) ? '' : 'none';

  if (settingApiBase) settingApiBase.placeholder = info.base || 'https://your-server.example.com/v1';
  const hintEl = document.querySelector('#settingApiBaseHint');
  if (hintEl) hintEl.textContent = info.baseHint;

  // Auto-fill the URL box with the provider's endpoint:
  //  • on a provider change → always overwrite with the new provider's default
  //  • on load → only when the box is empty (never clobber a saved override)
  if (settingApiBase && info.base && (isProviderChange || !settingApiBase.value)) {
    settingApiBase.value = info.base;
  }
}

settingsButton?.addEventListener('click', () => {
  const visible = settingsPanel?.style.display !== 'none';
  if (settingsPanel) settingsPanel.style.display = visible ? 'none' : 'block';
  if (!visible) {
    closeOutline();   // the other topbar sheet — see openOutline()
    vscode.postMessage({ type: 'getSettings' });
  }
});

closeSettingsButton?.addEventListener('click', () => {
  if (settingsPanel) settingsPanel.style.display = 'none';
});

// The seventeen settings this panel does not carry are edited in VS Code's own
// UI. A button rather than an <a href="command:…"> — the webview's CSP blocks
// command links, and this keeps the one message channel the rest of the panel
// already uses.
document.querySelector('#openVsSettingsLink')?.addEventListener('click', () => {
  vscode.postMessage({ type: 'openVsSettings' });
});

// The two ways out of a "no models" state, offered at the point of failure
// rather than left for the user to find in the Command Palette.
document.querySelector('#welcomeTestBtn')?.addEventListener('click', () => {
  vscode.postMessage({ type: 'testProvider' });
});
document.querySelector('#welcomeSettingsBtn')?.addEventListener('click', () => {
  if (settingsPanel) settingsPanel.style.display = 'block';
  // Same pair as the topbar button — opening without asking for the current
  // values would show an empty form over settings that are actually set.
  vscode.postMessage({ type: 'getSettings' });
});

// The mic is always shown: dictation does not run in here, so nothing this
// renderer can or cannot do decides whether it works. Pressing it opens the
// browser page that does the listening.
{
  const mic = document.querySelector('#micButton');
  if (mic) {
    mic.hidden = false;
    mic.title = micIdleTitle();
    mic.addEventListener('click', () => toggleDictation());
  }
}

settingProvider?.addEventListener('change', () => updateSettingsFieldVisibility(true));
// Switching between local and cloud swaps which fields are relevant (Host vs
// API Key), so the panel has to re-evaluate immediately, not only on save.
settingOllamaMode?.addEventListener('change', () => updateSettingsFieldVisibility(false));

// ── Specialists (multimodal router) ───────────────────────────────────────────
// Rule-builder for navy.specialists: each row is a task category, a provider,
// and one of that provider's models (fetched live, like the main model picker).
// The main model hands a sub-task to the matching specialist via consult_specialist.
const PRESET_CATEGORY_IDS = ['vision', 'audio', 'web', 'terminal', 'reverse', 'game', 'security', 'decision', 'docs', 'data'];
const specialistModelCache = {};        // provider → [model names] from the last fetch
const specialistModelFetched = {};      // provider → true once a reply has arrived
const specialistModelErrors = {};       // provider → why the last listing failed, if it did

function fillCategoryDatalist() {
  const dl = document.getElementById('specialistCategories');
  if (!dl || dl.childElementCount) return;
  dl.innerHTML = PRESET_CATEGORY_IDS.map(id => `<option value="${id}"></option>`).join('');
}

// A provider <select> cloned from the main settings one, so the two never drift.
function specialistProviderSelect(selected) {
  const sel = document.createElement('select');
  sel.className = 'setting-select spec-provider';
  sel.innerHTML = (settingProvider?.innerHTML) || '<option value="ollama">Ollama</option>';
  sel.value = selected || settingProvider?.value || 'ollama';
  return sel;
}

// Puts the right model control in a row: a <select> of the provider's models
// when we have them, otherwise a text box so a provider without a listable key
// is never a dead end. Preserves the row's chosen model either way.
function paintModelControl(row) {
  const provider = row.querySelector('.spec-provider')?.value || '';
  const chosen = row.dataset.model || '';
  const wrap = row.querySelector('.spec-model-wrap');
  if (!wrap) return;
  const models = specialistModelCache[provider] || [];
  const fetched = specialistModelFetched[provider];
  if (models.length) {
    const opts = [...new Set([chosen, ...models].filter(Boolean))];
    wrap.innerHTML = `<select class="setting-select spec-model">${opts.map(m =>
      `<option value="${escapeHtml(m)}"${m === chosen ? ' selected' : ''}>${escapeHtml(m)}</option>`).join('')}</select>`;
  } else {
    const error = specialistModelErrors[provider];
    const hint = error ? `could not list models (${error.slice(0, 60)}) — type the name`
      : fetched ? 'no models listed — type the name' : 'loading… or type the name';
    wrap.innerHTML = `<input type="text" class="setting-input spec-model" placeholder="${hint}" value="${escapeHtml(chosen)}" />`;
  }
  wrap.querySelector('.spec-model')?.addEventListener('change', (e) => { row.dataset.model = e.target.value; });
  wrap.querySelector('.spec-model')?.addEventListener('input', (e) => { row.dataset.model = e.target.value; });
}

function requestSpecialistModels(provider) {
  // Cached only once something came back: an empty list is usually a missing
  // key or an unreachable server, and is asked for again next time - it used
  // to stick until the panel was reloaded, even after the key was added.
  if (!provider || specialistModelCache[provider]?.length) return;
  vscode.postMessage({ type: 'getSpecialistModels', provider });
}

function createSpecialistRow(spec) {
  const s = spec || {};
  const row = document.createElement('div');
  row.className = 'specialist-row';
  row.dataset.model = s.model || '';

  const cat = document.createElement('input');
  cat.type = 'text';
  cat.className = 'setting-input spec-category';
  cat.setAttribute('list', 'specialistCategories');
  cat.placeholder = 'vision, audio, web…';
  cat.value = s.category || '';

  const prov = specialistProviderSelect(s.provider);
  const modelWrap = document.createElement('div');
  modelWrap.className = 'spec-model-wrap';

  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'spec-remove';
  remove.title = 'Remove this specialist';
  remove.textContent = '×';
  remove.addEventListener('click', () => row.remove());

  row.appendChild(cat);
  row.appendChild(prov);
  row.appendChild(modelWrap);
  row.appendChild(remove);

  prov.addEventListener('change', () => {
    row.dataset.model = '';                 // provider changed → old model no longer applies
    paintModelControl(row);
    requestSpecialistModels(prov.value);
  });

  paintModelControl(row);
  requestSpecialistModels(prov.value);
  return row;
}

function renderSpecialistRows(list) {
  const host = document.getElementById('specialistRows');
  if (!host) return;
  fillCategoryDatalist();
  host.innerHTML = '';
  for (const spec of (Array.isArray(list) ? list : [])) host.appendChild(createSpecialistRow(spec));
}

function collectSpecialistRows() {
  const host = document.getElementById('specialistRows');
  if (!host) return [];
  const out = [];
  for (const row of host.querySelectorAll('.specialist-row')) {
    const category = (row.querySelector('.spec-category')?.value || '').trim();
    const provider = row.querySelector('.spec-provider')?.value || '';
    const model = (row.querySelector('.spec-model')?.value || '').trim();
    if (category && provider && model) out.push({ category, provider, model });
  }
  return out;
}

document.getElementById('addSpecialistBtn')?.addEventListener('click', () => {
  document.getElementById('specialistRows')?.appendChild(createSpecialistRow({}));
});

settingsForm?.addEventListener('submit', (e) => {
  e.preventDefault();
  // If the URL box still holds the provider's own default, save '' — an explicit
  // override would pin users to today's endpoint even if a future Navy update
  // changes the default. Only genuinely custom URLs are stored.
  const provVal = settingProvider?.value || 'ollama';
  const rawBase = settingApiBase?.value || '';
  const provDefault = (PROVIDER_DEFAULTS[provVal] || {}).base || '';
  const settings = {
    provider:     provVal,
    host:         settingHost?.value         || 'http://localhost:11434',
    ollamaMode:   settingOllamaMode?.value    || 'local',
    apiBase:      rawBase === provDefault ? '' : rawBase,
    temperature:  settingTemperature?.value  ?? 0.2,
    editFormat:   settingEditFormat?.value   || 'search-replace',
    systemPrompt: settingSystemPrompt?.value || '',
    speechVoice:  settingSpeechVoice?.value  || '',
    speechRate:   settingSpeechRate?.value   ?? 1,
  };
  // Key fields display a masked placeholder (ab12••••cd34) after load. Only send
  // them when the user actually typed a new value — sending the mask back would
  // overwrite the real stored secret with garbage.
  const apiKeyVal = settingApiKey?.value || '';
  if (!apiKeyVal.includes('••••')) settings.apiKey = apiKeyVal;
  const searchKeyVal = settingSearchApiKey?.value || '';
  if (!searchKeyVal.includes('••••')) settings.searchApiKey = searchKeyVal;
  settings.specialists = collectSpecialistRows();
  vscode.postMessage({ type: 'saveSettings', settings });
  if (settingsPanel) settingsPanel.style.display = 'none';
});

// ── Jump to latest ───────────────────────────────────────────────────────────
// Shown only while scrolled away from the bottom. It counts what arrived in the
// meantime, because "there is more below" and "there are four new replies below"
// are different things to a reader deciding whether to go back.
const jumpLatestBtn = document.querySelector('#jumpLatest');
// How many things were in the transcript at the moment the reader left the
// bottom. The count is the difference against that, NOT a tally of arrivals:
// scrollToBottom() is called several times per reply (turn start, each chunk,
// each card), so counting calls reported "3 new messages" for a single answer.
// Comparing child counts also gets streaming right for free — a reply that
// streams for a minute is still one message, because it is one bubble.
let _awayBaseline = null;

function missedWhileAway() {
  if (_awayBaseline === null) return 0;
  return Math.max(0, messagesEl.children.length - _awayBaseline);
}

function updateJumpLatest() {
  if (!jumpLatestBtn) return;
  if (!userScrolledUp) { jumpLatestBtn.hidden = true; _awayBaseline = null; return; }
  if (_awayBaseline === null) _awayBaseline = messagesEl.children.length;
  const n = missedWhileAway();
  const label = document.querySelector('#jumpLatestText');
  if (label) {
    label.textContent = n === 0 ? 'Jump to latest'
      : n === 1 ? '1 new message'
      : n + ' new messages';
  }
  jumpLatestBtn.hidden = false;
}

// Called wherever content lands, so the label keeps up during a turn rather
// than only refreshing when the reader happens to scroll.
function noteContentWhileAway() {
  if (userScrolledUp) updateJumpLatest();
}

jumpLatestBtn?.addEventListener('click', () => {
  userScrolledUp = false;
  _awayBaseline = null;
  messagesEl.scrollTop = messagesEl.scrollHeight;
  updateJumpLatest();
});

// Following the live chat. Only the reader can stop it; the panel's own
// scrolling and content changing size can only keep it going.
//
// The scroll handler used to decide "scrolled up" from position alone, and a
// scroll event is delivered a frame after the scroll that caused it. Navy
// scrolls to the bottom, a diff card or a long chunk lands before that event
// is handled, and the handler measures against the new, taller content: more
// than 40px from the bottom, so "the user scrolled up", and every later
// scrollToBottom() stood still. That is the "sometimes it stops following" -
// it needed output to arrive in exactly that gap. Now a scroll counts as the
// reader leaving only when they did something that scrolls: the wheel, a
// touch, a scrolling key, or dragging the scrollbar.
const NEAR_BOTTOM_PX = 40;
const USER_SCROLL_WINDOW_MS = 500;   // how long after a gesture its scroll events count as theirs
let _lastUserScrollAt = 0;
let _draggingScrollbar = false;
const distanceFromBottom = () => messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
const noteUserScroll = () => { _lastUserScrollAt = Date.now(); };
messagesEl.addEventListener('wheel', noteUserScroll, { passive: true });
messagesEl.addEventListener('touchstart', noteUserScroll, { passive: true });
messagesEl.addEventListener('touchmove', noteUserScroll, { passive: true });
messagesEl.addEventListener('keydown', (e) => {
  if (['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End', ' '].includes(e.key)) noteUserScroll();
});
// A press on the scrollbar itself lands on the scroller, to the right of its
// content box; a press on a message lands on the message.
messagesEl.addEventListener('pointerdown', (e) => {
  if (e.target === messagesEl && e.offsetX >= messagesEl.clientWidth) { _draggingScrollbar = true; noteUserScroll(); }
});
window.addEventListener('pointerup', () => { _draggingScrollbar = false; });

messagesEl.addEventListener('scroll', () => {
  const nearBottom = distanceFromBottom() < NEAR_BOTTOM_PX;
  const byReader = _draggingScrollbar || Date.now() - _lastUserScrollAt < USER_SCROLL_WINDOW_MS;
  if (nearBottom) userScrolledUp = false;            // back at the bottom, however it got there: follow again
  else if (byReader) userScrolledUp = true;          // they scrolled away: leave them there
  else if (!userScrolledUp) scrollToBottom();        // the content moved, not the reader: catch up
  updateJumpLatest();
  updateChatNav();
});

// Content that grows on its own - a screenshot finishing loading, a block
// re-rendering taller - adds height without anyone calling scrollToBottom, so
// a follower was left short of the end until the next chunk, and at the end
// of a turn there may be no next chunk. Every message is watched for size.
// Not right after a click or key press in the chat, though: that is the
// reader opening a Thinking block or a diff to read it, and pinning the view
// to the bottom would scroll what they just opened out of sight.
let _lastReaderInputAt = 0;
messagesEl.addEventListener('pointerdown', () => { _lastReaderInputAt = Date.now(); });
messagesEl.addEventListener('keydown', () => { _lastReaderInputAt = Date.now(); });
// Opening something to read it, while following, counts as stopping to read:
// if it pushed the end out of view, stay on it and offer the jump button.
messagesEl.addEventListener('toggle', (e) => {
  if (e.target?.tagName !== 'DETAILS' || !e.target.open || userScrolledUp) return;
  requestAnimationFrame(() => {
    if (distanceFromBottom() >= NEAR_BOTTOM_PX) { userScrolledUp = true; updateJumpLatest(); }
  });
}, true);
if (typeof ResizeObserver === 'function' && typeof MutationObserver === 'function') {
  const _growthObserver = new ResizeObserver(() => {
    if (userScrolledUp || Date.now() - _lastReaderInputAt < USER_SCROLL_WINDOW_MS) return;
    if (distanceFromBottom() >= 1) scrollToBottom();
  });
  for (const child of messagesEl.children) _growthObserver.observe(child);
  new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.addedNodes) if (n.nodeType === 1) _growthObserver.observe(n);
      for (const n of r.removedNodes) if (n.nodeType === 1) _growthObserver.unobserve(n);
    }
  }).observe(messagesEl, { childList: true });
}

// ── Webview self-watchdog ────────────────────────────────────────────────────
// The panel runs in its own renderer, so when it stalls nothing reaches the
// extension host log and the only symptom the user can report is "it froze,
// I don't know why". This heartbeat measures the renderer's OWN event loop: if
// a tick is late, the thread was blocked, and we report how long for and what
// it was doing immediately beforehand. That turns an unreproducible freeze into
// a line in the Navy Coder output channel.
let _wdLastTick = Date.now();
let _wdLastActivity = 'idle';
let _wdReports = 0;
setInterval(() => {
  const now = Date.now();
  const gap = now - _wdLastTick;
  _wdLastTick = now;
  // 250ms interval; anything past ~1s means the thread genuinely stopped.
  if (gap > 1000 && _wdReports < 25) {
    _wdReports++;
    try {
      vscode.postMessage({
        type: 'perfWarning',
        ms: gap,
        chars: (typeof activeAssistantContent === 'string' ? activeAssistantContent.length : 0),
        mode: `STALL — last activity "${_wdLastActivity}", dom=${document.querySelectorAll('*').length} nodes`,
      });
    } catch {}
  }
}, 250);

window.addEventListener('message', (event) => {
  try {
  const message = event.data;
  _wdLastActivity = message && message.type ? message.type : 'unknown';

  // Multi-session gating: every message from the extension is tagged with
  // the session (an opaque generated id, in `message.sessionId`) it belongs
  // to. 'sessionList' and 'workspaceFolders' always pass through.
  // 'workspaceFolders' is what teaches this webview the CORRECT active
  // session no matter which UI element triggered a switch — the legacy
  // dropdown and openFolder never optimistically update activeSessionId
  // themselves (only the tab strip's own click handler does, see
  // switchToSessionTab), and EVERY project-switch path sends this message,
  // so adopting `message.sessionId` here (NOT `message.current`, which is
  // just the project ROOT path for populating the dropdown, a completely
  // different value from the session id) is what keeps activeSessionId
  // correct regardless of which control was used. Without this, switching
  // via the dropdown would leave activeSessionId stale, and every resulting
  // state-sync message (chat restore, even the dropdown's own update) would
  // then be wrongly gated out below as "belongs to a different tab". The
  // very first tagged message ever seen establishes the baseline with no
  // gating — nothing has been rendered yet, so there's nothing to protect.
  // After that, anything tagged for a DIFFERENT session than the one
  // currently displayed belongs to a background tab's turn and must not
  // touch this tab's visible thread — its state still accumulates
  // server-side; switching to that tab later requests a fresh snapshot
  // instead.
  if (activeSessionId === null && message.sessionId !== undefined) activeSessionId = message.sessionId;
  if (message.type === 'workspaceFolders' && message.sessionId !== undefined && message.sessionId !== activeSessionId) {
    adoptActiveSession(message.sessionId);
  }
  // compactResult is exempt because the Compact button belongs to the panel, not
  // to a chat: a compaction that finished after a tab switch is stamped with the
  // chat it ran in, and gating it would leave the button stuck on Compacting.
  // Its handler still draws the notice only in the chat that was compacted.
  const sessionGateExempt = message.type === 'sessionList' || message.type === 'workspaceFolders'
    || message.type === 'compactResult';
  if (!sessionGateExempt && message.sessionId !== undefined && message.sessionId !== activeSessionId) {
    return;
  }

  // Any message from the extension proves it's alive — push the dead-backend
  // watchdog out. Includes the 30s 'heartbeat' sent during long turns.
  if (isBusy) armBusyWatchdog();
  if (message.type === 'heartbeat') return;

  if (message.type === 'start') {
    flushAssistantText();
    setBusy(true);
    resetPlanCard();
    activeAssistantMessage = addMessage('assistant', '');
    activeAssistantBubble = activeAssistantMessage.querySelector('.message-bubble');
    _primaryBubble = activeAssistantBubble;
    activeAssistantContent = '';
    activeThinkingEl = null;
    activeThinkingContentEl = null;
    _segmentStart = 0;
    _needNewBubble = false;
    _streamPre = null;
    _perfWarned = false;
    activeFilePath = message.activeFile || '';
    updateWelcome();
    // Clear shell output from previous turn; orphan a stale terminal card so a
    // new turn's chunks can't stream into last turn's card.
    activeTermCard = null;
    if (shellOutput) shellOutput.textContent = '';
    if (shellPanel) shellPanel.style.display = 'none';
    // Defensive: a prior turn normally clears these via collapseToolProgress,
    // but a fresh turn must never inherit leftover activity-log state either way.
    allActivityLogEls = [];
    _needNewActivityLog = false;
    currentActivityRowEl = null;
    activityRowsById.clear();
    // Show an initial "Thinking" row — replaced by real tool rows as they arrive.
    addToolCallCard('__thinking__', {});
    const thinkingRow = currentActivityRowEl;
    if (thinkingRow) thinkingRow.classList.add('thinking-row');
  }

  if (message.type === 'thinkingChunk') {
    // Native extended thinking (Claude/Gemini/Ollama). It arrives before the
    // answer; render it in a collapsible block, collapsed by default.
    appendThinking(message.text);
    return;
  }

  if (message.type === 'chunk') {
    // First chunk means the model is responding directly — discard the Thinking placeholder.
    {
      const log = currentActivityLog();
      if (log) {
        const placeholder = log.querySelector('.thinking-row');
        if (placeholder) placeholder.remove();
        // If the log is now empty, remove it entirely so it doesn't show a ghost border.
        if (!log.children.length) removeCurrentActivityLog();
      }
    }
    appendAssistantText(message.text);
  }

  if (message.type === 'done' || message.type === 'aborted') {
    flushAssistantText();
    setBusy(false);
    // Marking every step done on a successful finish is a GUESS, and only valid
    // for the inferred plan (scraped from tool activity), where progress was
    // never reported. An AUTHORITATIVE plan — one the model declared via
    // update_plan — already carries each step's real status, and the turn simply
    // ending is not the model saying they are all done: it may have stopped at
    // 0/6. Overriding that struck every step through while the header still read
    // "0/6 DONE" — a plan that looked completed without the work being done.
    if (message.type === 'done' && !planIsAuthoritative) updatePlanProgress(0, true);
    // A command still streaming when the turn ends (Stop pressed) — close its card.
    // Every card still in flight, not just the most recent one — Stop ends
    // all of them, and a keyed card left out would spin at 'running…' forever.
    for (const id of [...termCardsById.keys()]) finalizeTermCard('__stopped__', id);
    if (activeTermCard) finalizeTermCard('__stopped__');
    // Drop bubbles that render to nothing (e.g. a reply that was purely tool-call
    // JSON from a small model, or a trailing bubble opened for text that never
    // arrived). Only discard the whole message when NOTHING is left — the old
    // check deleted the entire message on an empty bubble, taking every tool card
    // with it, even though the comment claimed the cards survived.
    finalizeThinking();
    if (activeAssistantMessage) {
      for (const b of [...activeAssistantMessage.querySelectorAll('.message-bubble')]) {
        if (!b.innerHTML.trim()) b.remove();
      }
      // .earlier-steps: a long turn whose steps were folded away still has them.
      if (!activeAssistantMessage.querySelector('.message-bubble, .activity-log, .activity-log-collapsed, .think-block, .earlier-steps')) {
        activeAssistantMessage.remove();
        activeAssistantMessage = null;
      } else {
        lastAssistantMessage = activeAssistantMessage;
        activeAssistantMessage = null;
      }
    }
    activeAssistantBubble = null;
    activeAssistantContent = '';
    activeThinkingEl = null;
    activeThinkingContentEl = null;
    // Turn over — bound the transcript before the next one starts.
    trimLiveTranscript();
    if (stepBadgeEl) { stepBadgeEl.textContent = ''; stepBadgeEl.classList.remove('visible'); }
    collapseToolProgress();
    updateWelcome();
  }

  if (message.type === 'errorContinue') {
    // The turn errored after real progress — one click resumes where it stopped.
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'continue-btn';
    btn.textContent = 'Continue where it stopped';
    btn.addEventListener('click', () => {
      btn.remove();
      const p = 'Continue the task — the previous turn was interrupted by a provider error. Pick up exactly where you left off; files already changed are done, do not redo them.';
      addMessage('user', p);
      vscode.postMessage({ type: 'ask', prompt: p, continues: true });
    });
    messagesEl.appendChild(btn);
    scrollToBottom();
  }

  if (message.type === 'error') {
    flushAssistantText();
    setBusy(false);
    // Every card still in flight, not just the most recent one — Stop ends
    // all of them, and a keyed card left out would spin at 'running…' forever.
    for (const id of [...termCardsById.keys()]) finalizeTermCard('__stopped__', id);
    if (activeTermCard) finalizeTermCard('__stopped__');
    activeAssistantMessage = null;
    activeAssistantBubble = null;
    activeAssistantContent = '';
    resetPlanCard();
    collapseToolProgress();
    addMessage('error', message.message);
    updateWelcome();
  }

  if (message.type === 'focusInput') {
    promptInput.focus();
  }

  if (message.type === 'restore') {
    renderHistory(message.messages);
    // What earlier compactions condensed is gone from the transcript but not
    // from what Navy works from. Say so where those messages used to be, as the
    // Compact notice did before the chat was reopened.
    if (message.digest && Array.isArray(message.messages) && message.messages.length) {
      addCompactNotice(null, message.digest);
    }
    // The dock points at cards in the transcript, and this replaced all of
    // them — a row pointing at a detached card would scroll nowhere. A
    // process that is genuinely still alive re-registers itself on its next
    // line of output, which is also when it gets its card back.
    //
    // Recovered rows stay: they belong to the PROJECT, not to a conversation.
    // They never had a card here, and a dev server does not stop being up
    // because you opened a different chat.
    dropTasksWithCards();
    updateWelcome();
  }

  if (message.type === 'sessionList') {
    // The backend's own `active` flag is authoritative — must be checked
    // FIRST, not merely as a fallback for when the old id is missing from
    // the list entirely. Opening a new tab (or closeSessionTab falling back
    // to a sibling) leaves the OLD session right there in the list, just
    // with active:false now — matching it by id alone found it and treated
    // that as "nothing changed", so the switch was never adopted (the
    // "blue active tab doesn't move until you click away and back" bug).
    const active = message.sessions.find(s => s.active) || message.sessions.find(s => s.id === activeSessionId);
    // Only touch busy/focus state on an ACTUAL switch, not every routine
    // refresh of this list (sent on every turn start/end too) — calling
    // setBusy(false) unconditionally would steal focus into the prompt input
    // on every single one of those, not just when the user actually switches.
    if (active && active.id !== activeSessionId) {
      // The backend's active session can change without a direct tab click
      // (e.g. opening a new tab, or closing the tab you were viewing which
      // auto-switches to another) — adopt it BEFORE rendering the tab strip
      // below, or the strip highlights the OLD tab for one more render.
      // renderSessionTabs marks a tab active by comparing against
      // activeSessionId, so it has to see the corrected value, not the
      // stale one. Also soft-clear so stale content doesn't linger, and
      // sync busy state since 'start'/'done' for that tab's own turn may
      // have already fired while it was in the background and gated out.
      adoptActiveSession(active.id, { busy: active.busy });
    }
    renderSessionTabs(message.sessions);
  }

  if (message.type === 'cleared') {
    // Unlock the UI first — clearing mid-turn must not leave the input locked.
    setBusy(false);
    resetThreadDisplay();
    attachedFiles = [];
    attachedTexts = [];
    pastedImages = [];
    renderFileChips();
    renderAttachedTextChips();
    renderImagePreviews();
    updateAddButton();
    setQueuedBadge(0);
    dropTasksWithCards();
  }

  if (message.type === 'models') {
    populateModels(message.models, message.currentModel, message.error);
    // If project selector is still empty after models arrive, re-request workspace folders.
    if (projectSelect && (!projectSelect.value || projectSelect.value === '__add_folder__')) {
      vscode.postMessage({ type: 'getWorkspaceFolders' });
    }
  }

  if (message.type === 'modelUpdated') {
    // setModel on the extension side now calls loadModels which sends a full 'models' message.
    // This message is kept for backward compat; just update the selected value without rebuilding the list.
    if (modelSelect.querySelector(`option[value="${CSS.escape(message.model)}"]`)) {
      modelSelect.value = message.model;
    }
  }

  if (message.type === 'activeFile') {
    activeFilePath = message.path || '';
    updateAddButton();
  }

  if (message.type === 'applied') {
    // activeAssistantBubble may already be null (done fired before applied).
    // Fall back to lastAssistantMessage which persists after done.
    const bubble = activeAssistantBubble || lastAssistantMessage?.querySelector('.message-bubble');
    const blocks = bubble?.querySelectorAll('.apply-button') || [];
    for (const button of blocks) {
      // Only a button actually mid-apply ("...") is a candidate — a reply with
      // several code blocks must not have ALL of them flip to "Applied" just
      // because one file write succeeded.
      if (button.textContent !== '...') continue;
      const blockPath = button.closest('.code-block')?.querySelector('.code-path')?.dataset.path || '';
      const msgPath = (message.path || '').replace(/\\/g, '/');
      // Narrow by path when both sides have one; a trailing-segment match
      // handles the block storing a relative path and the host an absolute one.
      if (msgPath && blockPath && !msgPath.endsWith('/' + blockPath.replace(/\\/g, '/')) && msgPath !== blockPath) continue;
      button.textContent = 'Applied';
      button.disabled = true;
    }
  }

  if (message.type === 'toolCall') {
    // Shell commands get a dedicated IN/OUT terminal card instead of an activity row.
    if (message.tool === 'run_command' || message.tool === 'run_tests') {
      const cmdText = message.args?.command
        || ('run_tests' + (message.args?.filter ? ' — ' + message.args.filter : ' (auto-detected)'));
      createTermCard(message.tool, cmdText, message.callId);
    } else {
      addToolCallCard(message.tool, message.args, message.callId);
    }
    const verb = TOOL_VERB[message.tool] || message.tool;
    if (statusText) statusText.textContent = `${verb}…`;
  }

  if (message.type === 'toolResult') {
    if ((message.tool === 'run_command' || message.tool === 'run_tests') && termCardFor(message.callId)) {
      finalizeTermCard(message.result, message.callId);
    } else {
      addToolResultCard(message.tool, message.result, message.callId);
    }
    if (statusText) statusText.textContent = 'Working…';
  }

  if (message.type === 'pendingDiff') {
    addPendingDiffCard(message.id, message.path, message.oldText, message.newText, message.warning);
  }

  if (message.type === 'pendingCommand') {
    // Ask mode: the command hasn't started yet — don't let the card claim it's running.
    if (activeTermCard) {
      activeTermCard.statusEl.textContent = 'awaiting approval';
      activeTermCard.statusEl.className = 'term-status running';
    }
    addPendingCommandCard(message.id, message.command, { reason: message.reason, hosts: message.hosts, title: message.title });
  }

  // A seeded command the extension accepted (/playthrough), as the message the
  // chat saves for it.
  if (message.type === 'seededPrompt') {
    const article = addMessage('user', String(message.text || ''), [], 0, Date.now());
    if (article && message.queueId) article.dataset.queueId = message.queueId;
    scrollToBottom();
  }

  // Navy is asking something. The card takes the answer; the composer works
  // too, and the extension treats what is typed there as the answer.
  if (message.type === 'pendingQuestion') {
    addQuestionCard(message.id, message.question, message.options || [], undefined, message.questions);
  }

  if (message.type === 'questionResolved') {
    settleQuestionCard(message.id, message.answer);
  }

  // The answer was typed rather than clicked, so the composer's optimistic
  // bubble is not a message of its own - the card below already shows it.
  if (message.type === 'answeredByTyping') {
    const article = message.id && messagesEl.querySelector(`article[data-queue-id="${message.id}"]`);
    if (article) article.remove();
  }

  if (message.type === 'commandResolved') {
    const card = document.querySelector(`.command-card[data-command-id="${message.id}"]`);
    if (card) {
      const actions = card.querySelector('.command-actions');
      if (actions) actions.remove();
      const status = card.querySelector('.command-status');
      if (status) status.textContent = message.approved ? 'Approved — running' : 'Rejected by you';
    }
    if (activeTermCard && message.approved) {
      activeTermCard.statusEl.textContent = 'running…';
      activeTermCard.statusEl.className = 'term-status running';
    }
  }

  if (message.type === 'diffResolved') {
    const card = document.querySelector(`.diff-card[data-diff-id="${message.id}"]`);
    if (card) markDiffResolved(card, message.approved);
  }

  if (message.type === 'checkpoints') {
    if (undoButton) undoButton.disabled = !(message.count > 0);
  }

  if (message.type === 'redoState') {
    if (redoButton) redoButton.disabled = !(message.count > 0);
  }

  if (message.type === 'workspaceFolders') {
    populateProjects(message.roots, message.current, message.catalog);
    if (projectSelect && message.current) {
      projectSelect.dataset.lastValue = message.current;
      projectSelect.value = message.current;
    }
  }

  if (message.type === 'pendingApprovals') {
    renderApprovalQueue(message.approvals || []);
  }

  if (message.type === 'approvalMode') {
    if (approvalModeSelect) approvalModeSelect.value = message.mode;
    // commandMode is absent on messages from a pre-0.3.1 extension host; leave
    // the dropdown showing its safe default rather than blanking the select.
    if (commandApprovalSelect && message.commandMode) commandApprovalSelect.value = message.commandMode;
  }

  if (message.type === 'settings') {
    const s = message.settings || {};
    if (settingProvider)     settingProvider.value     = s.provider     || 'ollama';
    if (settingHost)         settingHost.value         = s.host         || 'http://localhost:11434';
    if (settingOllamaMode)   settingOllamaMode.value   = s.ollamaMode   || 'local';
    if (settingApiKey)       settingApiKey.value       = s.apiKey       || '';
    if (settingSearchApiKey) settingSearchApiKey.value = s.searchApiKey || '';
    if (settingApiBase)      settingApiBase.value      = s.apiBase      || '';
    if (settingTemperature)  settingTemperature.value  = s.temperature  ?? 0.2;
    if (settingEditFormat)   settingEditFormat.value   = s.editFormat   || 'search-replace';
    if (settingSystemPrompt) settingSystemPrompt.value = s.systemPrompt || '';
    // Clamped here as well as in the manifest: this multiplies playback speed,
    // and a value of 0 or 12 from a hand-edited settings.json is either silence
    // or noise.
    _voiceChoice = s.speechVoice || '';
    _speechRate = Math.min(2, Math.max(0.5, Number(s.speechRate) || 1));
    if (settingSpeechRate) settingSpeechRate.value = _speechRate;
    populateVoiceOptions();
    updateSettingsFieldVisibility(false);
    renderSpecialistRows(s.specialists);
  }

  if (message.type === 'specialistModels') {
    specialistModelCache[message.provider] = Array.isArray(message.models) ? message.models : [];
    specialistModelFetched[message.provider] = true;
    specialistModelErrors[message.provider] = message.error ? String(message.error) : '';
    // Repaint every row on this provider so its model dropdown fills in.
    for (const row of document.querySelectorAll('.specialist-row')) {
      if ((row.querySelector('.spec-provider')?.value || '') === message.provider) paintModelControl(row);
    }
  }

  if (message.type === 'slashCommands') {
    setCustomCommands(message.commands);
  }

  if (message.type === 'thinkingLevel') {
    if (thinkingLevelSelect) thinkingLevelSelect.value = message.level;
  }

  if (message.type === 'contextWindow') {
    renderContextWindowSelect(message);
  }

  if (message.type === 'statusText') {
    if (statusText) statusText.textContent = message.text || '';
  }

  if (message.type === 'queued') {
    setQueuedBadge(message.position);
    markArticleQueued(message.id);
  }

  if (message.type === 'queueDrained') {
    setQueuedBadge(message.remaining);
    // This prompt is now running: it left the queue, so there is nothing left
    // to cancel and its Cancel button goes rather than staying on as a control
    // that would quietly do nothing.
    clearQueuedMark(message.id);
  }

  if (message.type === 'queueDelivered') {
    // Delivered into the turn that is running, at its next step.
    setQueuedBadge(message.remaining);
    markArticleDelivered(message.id);
  }

  if (message.type === 'queueCancelled') {
    setQueuedBadge(message.remaining);
    if (message.ok) markArticleCancelled(message.id);
    else clearQueuedMark(message.id); // lost the race — it had already started
  }

  if (message.type === 'queueCleared') {
    setQueuedBadge(0);
    for (const id of message.ids || []) markArticleCancelled(id);
  }

  if (message.type === 'restrictedMode') {
    // Without this the only symptom is tools quietly refusing, which is
    // indistinguishable from Navy being broken.
    if (!document.querySelector('.restricted-notice')) {
      const el = document.createElement('div');
      el.className = 'system-notice restricted-notice';
      el.textContent = 'This folder is not trusted, so Navy will not run commands, start toolchains or MCP servers, '
        + 'or upload code for embeddings. Reading files and answering questions still work. '
        + 'Use "Workspaces: Manage Workspace Trust" to enable everything.';
      messagesEl.appendChild(el);
      updateWelcome();
      scrollToBottom();
    }
  }

  if (message.type === 'sessionLoaded') {
    updateWelcome();
    updateMemoryBadge(message.memory || '');
    if (message.count > 0) {
      addSystemMessage('Session restored — ' + message.count + ' messages from previous session.');
    }
    // Restoring a chat (or switching to a sibling tab) shows ITS accumulated
    // usage immediately, not blank until the next new message.
    renderTokenCounter(message.sessionTotal, message.sessionPrompt, message.sessionCompletion, message.estimatedCost, message.costKnown);
  }

  if (message.type === 'memoryUpdated') {
    updateMemoryPanel(message.memory || '');
    updateMemoryBadge(message.memory || '');
  }

  if (message.type === 'tokenCount') {
    // sessionTotal/etc. are only absent from an older extension host talking
    // to a newer webview — fall back to the single-turn figures rather than
    // showing nothing.
    renderTokenCounter(
      message.sessionTotal ?? message.total,
      message.sessionPrompt ?? message.prompt,
      message.sessionCompletion ?? message.completion,
      message.estimatedCost, message.costKnown);
  }

  if (message.type === 'compactResult') {
    // Always reset the button, whichever chat this was for - see the gate.
    compacting = false;
    if (compactButton) { compactButton.textContent = 'Compact'; compactButton.disabled = isBusy; }
    const here = message.forSession === undefined || message.forSession === activeSessionId;
    if (here && message.ok) {
      // restore has just redrawn the transcript from what was kept, which puts up
      // the generic "session restored" note - wrong here, so it goes.
      messagesEl.querySelector('.restore-note')?.remove();
      // ...and so does the notice it redrew from the digest: this one replaces it.
      for (const n of messagesEl.querySelectorAll('.compact-notice')) n.remove();
      addCompactNotice(message.condensed || 0, message.summary || '');
    } else if (here && message.reason) {
      addSystemMessage(message.reason);
    }
  }

  if (message.type === 'contextUsage') {
    if (contextBarFill && message.max > 0) {
      const pct = Math.min(100, (message.used / message.max) * 100);
      contextBarFill.style.width = pct + '%';
      contextBarFill.className = 'context-bar-fill ' + (pct > 85 ? 'danger' : pct > 60 ? 'warn' : 'ok');
      // An estimate (after a compaction, before the next model call reports the
      // real number) says so rather than passing itself off as a measurement.
      const label = `Context: ${message.used.toLocaleString()} / ${message.max.toLocaleString()} tokens (${Math.round(pct)}%)`
        + (message.estimated ? ' — estimated until your next message' : '');
      contextBarFill.title = label;
      // The bar is also the only place this number appears, and colour alone
      // does not carry "nearly full" to anyone who cannot see it.
      const bar = document.querySelector('#contextBar');
      if (bar) {
        bar.setAttribute('aria-valuenow', String(Math.round(pct)));
        bar.setAttribute('aria-valuetext', label);
      }
    }
  }

  if (message.type === 'rewound') {
    // renderHistory has already redrawn the transcript from the truncated
    // history; this only reports what happened and offers the prompt back, so
    // re-asking a question you are rewinding to does not mean retyping it.
    addSystemMessage(
      `Rewound — ${message.files ? message.files + ' file' + (message.files === 1 ? '' : 's') + ' restored, ' : ''}` +
      'the discarded turns are gone.');
    if (message.prompt && promptInput && !promptInput.value.trim()) {
      promptInput.value = message.prompt;
      autoResize();
      updateSendButton();
    }
  }

  if (message.type === 'planUpdate') {
    planIsAuthoritative = true;
    renderAuthoritativePlan(message.steps);
    scrollToBottom();
  }

  if (message.type === 'auditResult') {
    messagesEl.appendChild(buildAuditCard(message));
    scrollToBottom();
  }

  // A screenshot /playthrough just took, under the tool that took it.
  if (message.type === 'toolImage') {
    addImageCard(message);
    scrollToBottom();
  }

  // A one-line note from the extension that belongs in the conversation - for
  // one, that a model doesn't have the thinking level chosen, and which it used.
  if (message.type === 'systemNotice') {
    addSystemMessage(String(message.text || ''));
  }

  if (message.type === 'planIncomplete') {
    addSystemMessage(message.note.replace(/^_|_$/g, ''));
  }

  if (message.type === 'goalUpdate') {
    renderGoalBar(message.goal || null);
  }

  if (message.type === 'goalCheck') {
    appendTurnCard(buildGoalCheckCard(message));
    scrollToBottom();
  }

  // The running turn was compacted (src/auto-compact.js): said where it
  // happened, with the summary the model now works from one click away.
  if (message.type === 'autoCompacted') {
    appendTurnCard(buildAutoCompactNote(message));
    scrollToBottom();
  }

  if (message.type === 'stepProgress') {
    foldEarlierSteps(activeAssistantMessage);
    if (statusText) statusText.textContent = `Working… (step ${message.step})`;
    if (stepBadgeEl) {
      stepBadgeEl.textContent = `step ${message.step}`;
      stepBadgeEl.classList.add('visible');
    }
    // Best-effort mapping of tool-loop iteration → plan step (message.step starts
    // at 2 on the loop's second iteration; see extension.js).
    if (!planIsAuthoritative && planCardEl && planStepCount > 0) {
      const activeIdx = Math.min(Math.max(message.step - 2, 0), planStepCount - 1);
      updatePlanProgress(activeIdx, false);
    }
  }

  if (message.type === 'rulesStatus') {
    if (rulesBadgeEl) {
      rulesBadgeEl.classList.toggle('active', Boolean(message.active));
    }
  }

  if (message.type === 'diagnostics') {
    const badge = document.getElementById('diagBadge');
    if (badge) {
      const total = (message.errors || 0) + (message.warnings || 0);
      // Counts, coerced rather than interpolated raw: this line writes markup
      // now (it holds an icon), where it used to set textContent and could not
      // have rendered anything it was handed.
      const errs = Number(message.errors) || 0;
      const warns = Number(message.warnings) || 0;
      badge.innerHTML = (errs ? icon('warning') + ` ${errs}` : '') + (warns && !errs ? icon('info') + ` ${warns}` : '');
      badge.className = 'diag-badge' + (message.errors > 0 ? ' diag-error' : ' diag-warn');
      badge.style.display = total > 0 ? 'inline-flex' : 'none';
    }
  }

  if (message.type === 'workspaceFiles') {
    cachedWorkspaceFiles = message.files || [];
    handleAtMention();
  }

  if (message.type === 'workspaceSymbols') {
    renderSymbolDropdown(message.symbols || []);
  }

  if (message.type === 'shellChunk') {
    // Route into the active IN/OUT terminal card when one exists; the top shell
    // panel remains as a fallback for commands run outside the tool loop (PR review).
    if (appendTermOutput(message.chunk, message.isStderr, message.streamId)) return;
    const panel = document.getElementById('shellPanel');
    const output = document.getElementById('shellOutput');
    if (panel && output) {
      panel.style.display = '';
      // Append as a text node (O(1)) instead of textContent += (re-serializes all),
      // and keep only the last ~30k chars so chatty commands can't freeze the panel.
      output.appendChild(document.createTextNode(message.chunk));
      if (output.textContent.length > 30000) {
        output.textContent = output.textContent.slice(-30000);
      }
      output.scrollTop = output.scrollHeight;
    }
  }


  // The Export Conversation command. It used to build its own copy of the export,
  // looking for 'message-user'/'message-assistant' classes the transcript never
  // had - so every line came out with no speaker. It is the same export as the
  // toolbar button now: the extension builds it.
  if (message.type === 'requestExport') {
    vscode.postMessage({ type: 'exportConversation' });
  }

  // ── Background task updates ───────────────────────────────────────────────────
  if (message.type === 'bgTaskUpdate') {
    handleBgTaskUpdate(message);
  }

  if (message.type === 'bgProcessOutput') {
    appendBgProcessOutput(message.id, message.chunk, message.isStderr);
  }

  if (message.type === 'bgProcessDone') {
    markBgProcessDone(message.id, message.exitCode);
  }

  // Processes that outlived the window that started them. Navy records what it
  // launches under a task path — navy/<project>/<task> — so after a restart it
  // can say WHICH task is still running rather than only that some pid is.
  if (message.type === 'restoredProcesses') {
    for (const key of [...runningTasks.keys()]) {
      if (runningTasks.get(key)?.restored) runningTasks.delete(key);
    }
    for (const p of message.processes || []) {
      runningTasks.set(p.taskPath, {
        label: p.label || p.taskPath,
        detail: p.url || p.command || '',
        status: 'ready',
        restored: true,
        url: p.url || '',
        stopTitle: 'Stop',
        showLog: () => vscode.postMessage({ type: 'showRestoredLog', root: message.root, taskPath: p.taskPath }),
        stop: () => vscode.postMessage({ type: 'stopRestoredProcess', root: message.root, taskPath: p.taskPath }),
      });
    }
    renderTaskDock();
  }

  // ── Run-project card ──────────────────────────────────────────────────────────
  if (message.type === 'runProjectStart') {
    showRunProjectCard(message.projectName, message.command);
  }
  if (message.type === 'runProjectReady') {
    setRunProjectReady(message.url);
  }
  if (message.type === 'runProjectOutput') {
    appendRunProjectOutput(message.chunk);
  }
  if (message.type === 'runProjectStopped') {
    setRunProjectStopped(message.exitCode);
  }
  if (message.type === 'dictationText') {
    dictationText(message.text, message.done);
  }
  if (message.type === 'dictationState') {
    if (message.state === 'ended') dictationEnd(DICTATION_END_STATUS[message.reason] || '');
    else dictationState(message.state);
  }
  } catch (err) {
    console.error('[Navy] message handler error:', err);
    // Always unlock the UI — a handler crash must never leave Navy stuck busy.
    if (isBusy) setBusy(false);
  }
});

// ── Background task UI ────────────────────────────────────────────────────────

const bgTaskEls = new Map(); // taskId → { el, textEl, logEl, statusEl }
const bgProcessPanels = new Map(); // processId → { el, outputEl }

function getOrCreateBgTaskEl(taskId, promptText) {
  if (bgTaskEls.has(taskId)) return bgTaskEls.get(taskId);

  const el = document.createElement('div');
  el.className = 'message message-bg-task';
  el.dataset.taskId = taskId;
  el.innerHTML = `
    <div class="bg-task-header">
      <span class="bg-task-badge">${icon('background')} BG</span>
      <span class="bg-task-prompt" title="${escapeHtml(promptText)}">${escapeHtml(promptText.slice(0, 80))}${promptText.length > 80 ? '…' : ''}</span>
      <span class="bg-task-status running">${icon('running')} running</span>
      <button class="bg-task-abort" title="Abort" aria-label="Abort background task">${icon('close')}</button>
    </div>
    <details class="bg-task-details" open>
      <summary class="bg-task-summary">Activity log</summary>
      <div class="bg-task-log"></div>
    </details>
    <div class="bg-task-text message-bubble"></div>`;

  el.querySelector('.bg-task-abort').addEventListener('click', () => {
    vscode.postMessage({ type: 'killBackgroundTask', taskId });
  });

  setRunningTask('bg:' + taskId, {
    label: promptText.slice(0, 48) + (promptText.length > 48 ? '…' : ''),
    detail: 'background task', status: 'ready', cardEl: el,
    stopTitle: 'Abort task',
    stop: () => vscode.postMessage({ type: 'killBackgroundTask', taskId }),
  });

  messagesEl.appendChild(el);
  if (welcomeEl) welcomeEl.style.display = 'none';

  const refs = {
    el,
    textEl: el.querySelector('.bg-task-text'),
    logEl:  el.querySelector('.bg-task-log'),
    statusEl: el.querySelector('.bg-task-status'),
  };
  bgTaskEls.set(taskId, refs);
  scrollToBottom();
  return refs;
}

function handleBgTaskUpdate(msg) {
  // Created on demand for ANY status, not just 'start'. Switching tabs clears
  // bgTaskEls while the task keeps running, and the 'start' that would have
  // rebuilt the card is long past — so every later chunk, tool line and the
  // final answer were dropped and the task's result never appeared at all.
  // The extension also re-announces live tasks on tab switch
  // (_sendLiveCardState), which restores the real prompt label; this is the
  // belt-and-braces path for anything that arrives before it.
  const refs = bgTaskEls.get(msg.taskId)
    || (msg.status === 'done' || msg.status === 'aborted' || msg.status === 'error' || msg.status === 'start'
        || msg.status === 'chunk' || msg.status === 'tool'
      ? getOrCreateBgTaskEl(msg.taskId, msg.prompt || '(background task)')
      : null);
  if (!refs) return;

  const { textEl, logEl, statusEl } = refs;

  if (msg.status === 'chunk') {
    const rawMd = (textEl.dataset.rawMd || '') + msg.text;
    textEl.dataset.rawMd = rawMd;
    // Stream as raw text (O(1) per chunk); markdown rendered once on done
    if (!textEl._bgPre) {
      textEl._bgPre = document.createElement('pre');
      textEl._bgPre.className = 'streaming-pre';
      textEl.innerHTML = '';
      textEl.appendChild(textEl._bgPre);
    }
    textEl._bgPre.textContent = rawMd;
    if (!textEl._bgTimer) {
      textEl._bgTimer = setTimeout(() => { textEl._bgTimer = null; scrollToBottom(); }, 80);
    }
  } else if (msg.status === 'tool') {
    const line = document.createElement('div');
    line.className = 'bg-task-log-line';
    const argsStr = JSON.stringify(msg.args || {}).slice(0, 120);
    line.innerHTML = icon('tool') + ' ' + escapeHtml(`${msg.tool}(${argsStr})`);
    logEl.appendChild(line);
    scrollToBottom();
  } else if (msg.status === 'toolResult') {
    const last = logEl.lastElementChild;
    if (last) last.classList.add('bg-log-done');
  } else if (msg.status === 'done' || msg.status === 'aborted' || msg.status === 'error') {
    // Flush streaming pre → final markdown render
    if (textEl._bgTimer) { clearTimeout(textEl._bgTimer); textEl._bgTimer = null; }
    textEl._bgPre = null;
    if (textEl.dataset.rawMd) {
      textEl.innerHTML = renderMarkdown(textEl.dataset.rawMd);
      attachCodeBlockActions(textEl);
    }
    if (msg.status === 'done') {
      statusEl.className = 'bg-task-status done';
      statusEl.innerHTML = icon('check') + ' done';
      refs.el.querySelector('.bg-task-details')?.removeAttribute('open');
    } else if (msg.status === 'aborted') {
      statusEl.className = 'bg-task-status aborted';
      statusEl.innerHTML = icon('close') + ' aborted';
    } else {
      statusEl.className = 'bg-task-status error';
      statusEl.innerHTML = icon('close') + ' error';
      const line = document.createElement('div');
      line.className = 'bg-task-log-line error';
      line.textContent = msg.message || 'Unknown error';
      logEl.appendChild(line);
    }
    refs.el.querySelector('.bg-task-abort')?.remove();
    bgTaskEls.delete(msg.taskId);
    clearRunningTask('bg:' + msg.taskId);
    scrollToBottom();
  }
}

function appendBgProcessOutput(id, chunk, isStderr) {
  let refs = bgProcessPanels.get(id);
  if (!refs) {
    const el = document.createElement('div');
    el.className = 'message message-bg-process';
    // The output is collapsed by default: the same process is shown live in the
    // dock just above the composer (with its own Stop), so an always-open
    // output pane here only buried the last reply under a long-lived dev
    // server/watcher pinned at the bottom of the transcript. One line now,
    // click to read its output inline.
    el.innerHTML = `
      <div class="bg-task-header">
        <span class="bg-task-badge">${icon('process')} PROC</span>
        <span class="bg-task-prompt">${escapeHtml(String(id))}</span>
        <span class="bg-task-status running">${icon('running')} running</span>
        <button class="bg-task-abort bg-proc-stop" title="Stop process" aria-label="Stop process">${icon('close')}</button>
      </div>
      <details class="bg-task-details bg-proc-log-wrap">
        <summary class="bg-task-summary">Show output</summary>
        <pre class="bg-process-output"></pre>
      </details>`;
    // Background TASKS had an abort button; background PROCESSES did not, even
    // though kill_process exists — a stray dev server started by start_process
    // could only be stopped by asking the model to do it.
    el.querySelector('.bg-proc-stop').addEventListener('click', () => {
      vscode.postMessage({ type: 'killBgProcess', id });
    });
    messagesEl.appendChild(el);
    if (welcomeEl) welcomeEl.style.display = 'none';
    refs = { el, outputEl: el.querySelector('.bg-process-output'), statusEl: el.querySelector('.bg-task-status') };
    bgProcessPanels.set(id, refs);
    setRunningTask('proc:' + id, {
      label: String(id), detail: 'background process', status: 'ready', cardEl: el,
      stopTitle: 'Stop process',
      stop: () => vscode.postMessage({ type: 'killBgProcess', id }),
    });
  }
  const text = document.createTextNode(chunk);
  refs.outputEl.appendChild(text);
  // Cap at 10k chars visible
  if (refs.outputEl.textContent.length > 10000) {
    refs.outputEl.textContent = refs.outputEl.textContent.slice(-10000);
  }
  scrollToBottom();
}

function markBgProcessDone(id, exitCode) {
  // Built on demand if the panel isn't there (a tab switch cleared it): the
  // exit status is the one thing you most need to see, and returning early
  // meant a process that finished while you were on another tab reported
  // nothing at all — or worse, reappeared as "running" on its next output.
  const refs = bgProcessPanels.get(id) || (appendBgProcessOutput(id, ''), bgProcessPanels.get(id));
  if (!refs) return;
  refs.statusEl.className = exitCode === 0 ? 'bg-task-status done' : 'bg-task-status error';
  refs.statusEl.innerHTML = exitCode === 0 ? icon('check') + ' exited (0)' : icon('close') + ` exited (${escapeHtml(String(exitCode))})`;
  refs.el.querySelector('.bg-proc-stop')?.remove();
  bgProcessPanels.delete(id);
  clearRunningTask('proc:' + id);
}

// ── Run-project persistent card ───────────────────────────────────────────────

// ── Running-task dock ───────────────────────────────────────────────────────
// A dev server, a background process and a /bg task all announce themselves as
// a card in the transcript, and the transcript scrolls. Twenty replies later
// the thing is still running and both its status and its Stop button are
// somewhere far above — so the only way to stop a server you had forgotten was
// to scroll for it, or to ask the model to do it.
//
// The dock mirrors what is running RIGHT NOW, immediately above the composer.
// It deliberately mirrors rather than moves: the card stays where it happened,
// because that is what says WHEN it started, and a card that relocated itself
// would leave a hole in the record. Each row carries the same stop action as
// the card, and clicking the row scrolls to the card itself.
const taskDockEl = document.querySelector('#taskDock');
const runningTasks = new Map(); // key → { label, detail, status, stop, cardEl }

// ── /goal ──────────────────────────────────────────────────────────────────
// The goal bar shows the chat's goal for as long as it has one (src/goal.js):
// what it is, whether it is being worked on, checked, met or paused, and why
// the last check said what it said. Its buttons resume and clear it - the same
// as typing /goal resume or /goal clear.
const goalBarEl = document.querySelector('#goalBar');

function renderGoalBar(goal) {
  if (!goalBarEl) return;
  goalBarEl.innerHTML = '';
  if (!goal) { goalBarEl.hidden = true; delete goalBarEl.dataset.status; return; }
  goalBarEl.hidden = false;
  goalBarEl.dataset.status = goal.status;

  const row = document.createElement('div');
  row.className = 'goal-bar-row';
  const mark = document.createElement('span');
  mark.className = 'goal-bar-icon';
  mark.innerHTML = icon('goal');
  const text = document.createElement('span');
  text.className = 'goal-bar-text';
  text.textContent = goal.text;
  text.title = goal.text + (goal.check ? `\nVerified by: ${goal.check}` : '');
  const status = document.createElement('span');
  status.className = 'goal-bar-status';
  const checks = Number(goal.attempts) || 0;
  status.textContent = goal.label + (checks ? ` · ${checks} check${checks === 1 ? '' : 's'}` : '')
    + (goal.spend ? ` · ${goal.spend}` : '');
  // Spend against a budget is worth a warning before it pauses the goal.
  status.classList.toggle('near-budget', Boolean(goal.budget) && Number(goal.runSpent) >= goal.budget * 0.8);
  row.append(mark, text, status);

  // The goal works in its own tab; this bar follows it from here. Open goes
  // there - to watch it, or to answer what it is waiting on.
  if (goal.elsewhere && goal.sessionId) {
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'goal-bar-btn goal-bar-open';
    open.textContent = 'Open';
    open.title = 'Go to the tab this goal is working in';
    open.addEventListener('click', () => switchToSessionTab(goal.sessionId));
    row.appendChild(open);
  }

  if (goal.status === 'paused') {
    const resume = document.createElement('button');
    resume.type = 'button';
    resume.className = 'goal-bar-btn goal-bar-resume';
    resume.textContent = 'Resume';
    resume.title = 'Keep working toward this goal';
    resume.addEventListener('click', () => vscode.postMessage({
      type: 'goalAction', action: 'resume', includeContext: includeContext ? includeContext.checked : true,
    }));
    row.appendChild(resume);
  }
  // Met is the verifier's word, and it can be wrong. Reopen starts the command
  // in the composer, for you to say what is still wrong.
  if (goal.status === 'met') {
    const reopen = document.createElement('button');
    reopen.type = 'button';
    reopen.className = 'goal-bar-btn goal-bar-reopen';
    reopen.textContent = 'Reopen';
    reopen.title = 'Not actually met? Say what is still wrong and Navy keeps working';
    reopen.addEventListener('click', () => {
      if (!promptInput) return;
      promptInput.value = '/goal reopen ';
      promptInput.dispatchEvent(new Event('input'));
      promptInput.focus();
      promptInput.selectionStart = promptInput.selectionEnd = promptInput.value.length;
    });
    row.appendChild(reopen);
  }
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.className = 'goal-bar-btn goal-bar-clear';
  clear.innerHTML = icon('close');
  clear.title = goal.status === 'met' ? 'Dismiss' : 'Clear this goal';
  clear.setAttribute('aria-label', clear.title);
  clear.addEventListener('click', () => vscode.postMessage({ type: 'goalAction', action: 'clear' }));
  row.appendChild(clear);
  goalBarEl.appendChild(row);

  if (goal.lastReason) {
    const reason = document.createElement('div');
    reason.className = 'goal-bar-reason';
    const first = String(goal.lastReason).split('\n').map(l => l.trim()).find(Boolean) || '';
    reason.textContent = first;
    reason.title = goal.lastReason;
    goalBarEl.appendChild(reason);
  }
}

// One goal check, inside the turn where it happened: the model tried to
// finish, and this is what Navy found. Below it, the model's next attempt.
function buildGoalCheckCard(m) {
  const el = document.createElement('div');
  el.className = 'goal-check ' + (m.met ? 'met' : m.paused ? 'paused' : 'not-met');
  const head = document.createElement('div');
  head.className = 'goal-check-head';
  const verdict = m.met ? 'met' : m.paused ? 'could not be verified - goal paused' : 'not met yet - sent back to keep working';
  const how = m.via === 'check' ? 'by the check command' : 'by the verifier';
  const mark = document.createElement('span');
  mark.className = 'goal-check-mark';
  mark.innerHTML = icon('goal');
  head.appendChild(mark);
  const label = document.createElement('span');
  label.textContent = `Goal check ${Number(m.attempt) || 1}: ${verdict}`;
  const via = document.createElement('span');
  via.className = 'goal-check-via';
  via.textContent = how;
  head.append(label, via);
  el.appendChild(head);
  if (m.reason) {
    const body = document.createElement('div');
    body.className = 'goal-check-reason';
    body.textContent = String(m.reason);
    el.appendChild(body);
  }
  return el;
}

function setRunningTask(key, task) {
  runningTasks.set(key, { ...(runningTasks.get(key) || {}), ...task });
  renderTaskDock();
}

// Drops the rows tied to a card in THIS transcript, keeping the ones recovered
// from a previous session, which have no card and outlive any one conversation.
function dropTasksWithCards() {
  for (const [key, t] of [...runningTasks]) if (!t.restored) runningTasks.delete(key);
  renderTaskDock();
}

function clearRunningTask(key) {
  if (runningTasks.delete(key)) renderTaskDock();
}

function renderTaskDock() {
  if (!taskDockEl) return;
  taskDockEl.innerHTML = '';
  if (runningTasks.size === 0) {
    taskDockEl.hidden = true;
    return;
  }
  taskDockEl.hidden = false;

  for (const [key, t] of runningTasks) {
    const row = document.createElement('div');
    row.className = 'task-dock-row';
    row.dataset.key = key;

    const dot = document.createElement('span');
    dot.className = 'task-dock-dot' + (t.status === 'ready' ? ' ready' : '');
    row.appendChild(dot);

    const label = document.createElement('button');
    label.type = 'button';
    label.className = 'task-dock-label';
    label.title = 'Show this in the conversation';
    const name = document.createElement('span');
    name.className = 'task-dock-name';
    name.textContent = t.label || key;
    label.appendChild(name);
    if (t.detail) {
      const detail = document.createElement('span');
      detail.className = 'task-dock-detail';
      detail.textContent = t.detail;
      label.appendChild(detail);
    }
    // The dock says something is running; the card says what it has been doing.
    // Clicking here is how you get from one to the other.
    label.addEventListener('click', () => {
      const card = runningTasks.get(key)?.cardEl;
      if (!card || !card.isConnected) return;   // a recovered row has no card
      userScrolledUp = true; // an explicit jump, not a follow-the-stream scroll
      card.scrollIntoView({ block: 'center' });
      updateJumpLatest();
      card.classList.add('outline-target');
      setTimeout(() => card.classList.remove('outline-target'), 1600);
    });
    row.appendChild(label);

    // A process recovered from a previous session has no card in this
    // transcript to point at — the conversation it belonged to is gone. It says
    // where it came from instead, and offers its log, which is the only record
    // of it that survived.
    if (t.restored) {
      row.classList.add('restored');
      const tag = document.createElement('span');
      tag.className = 'task-dock-tag';
      tag.textContent = 'from a previous session';
      tag.title = 'Started before this window was opened · ' + key;
      row.appendChild(tag);
    }
    if (t.url) {
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'task-dock-open';
      open.title = 'Open ' + t.url;
      open.innerHTML = icon('external') + ' Open';
      open.addEventListener('click', () => vscode.postMessage({ type: 'openUrl', url: t.url }));
      row.appendChild(open);
    }
    if (t.showLog) {
      const log = document.createElement('button');
      log.type = 'button';
      log.className = 'task-dock-log';
      log.title = 'Open the log this process has been writing';
      log.textContent = 'Log';
      log.addEventListener('click', t.showLog);
      row.appendChild(log);
    }

    if (t.stop) {
      const stop = document.createElement('button');
      stop.type = 'button';
      stop.className = 'task-dock-stop';
      stop.title = t.stopTitle || 'Stop';
      stop.setAttribute('aria-label', (t.stopTitle || 'Stop') + ': ' + (t.label || key));
      stop.innerHTML = icon('stopped') + ' Stop';
      stop.addEventListener('click', () => {
        stop.disabled = true;
        t.stop();
      });
      row.appendChild(stop);
    }
    taskDockEl.appendChild(row);
  }
}

let runProjectCardEl = null;

function showRunProjectCard(projectName, command) {
  // Supersede ANY previous run-project card, live or already stopped. Only the
  // tracked (live) one used to be removed, and setRunProjectStopped had already
  // dropped that reference — so every stopped server left its card behind and
  // they piled up, one per run, for the life of the conversation.
  for (const old of messagesEl.querySelectorAll('.run-project-card')) old.remove();
  runProjectCardEl?.remove();

  const card = document.createElement('div');
  card.className = 'run-project-card';
  card.innerHTML = `
    <div class="rp-left">
      <div class="rp-wheel-wrap">${WHEEL_SVG}</div>
    </div>
    <div class="rp-body">
      <div class="rp-title">
        <span class="rp-name">${escapeHtml(projectName)}</span>
        <span class="rp-status">Starting…</span>
      </div>
      <div class="rp-command">${escapeHtml(command)}</div>
      <div class="rp-url" style="display:none"></div>
      <details class="rp-log-wrap">
        <summary class="rp-log-toggle">Show output</summary>
        <pre class="rp-log"></pre>
      </details>
    </div>
    <div class="rp-actions">
      <button class="rp-stop-btn" title="Stop server">
        <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><rect x="4" y="4" width="16" height="16" rx="2"/></svg>
        Stop
      </button>
    </div>`;

  card.querySelector('.rp-stop-btn').addEventListener('click', () => {
    vscode.postMessage({ type: 'stopRunProject' });
  });

  appendTurnCard(card);
  runProjectCardEl = card;
  setRunningTask('run-project', {
    label: projectName, detail: command, status: 'starting', cardEl: card,
    stopTitle: 'Stop server',
    stop: () => vscode.postMessage({ type: 'stopRunProject' }),
  });
  if (welcomeEl) welcomeEl.style.display = 'none';
  scrollToBottom();
}

function setRunProjectReady(url) {
  if (!runProjectCardEl) return;
  const statusEl = runProjectCardEl.querySelector('.rp-status');
  const urlEl    = runProjectCardEl.querySelector('.rp-url');
  const wheelEl  = runProjectCardEl.querySelector('.rp-wheel-wrap');

  if (statusEl) { statusEl.textContent = 'Live'; statusEl.classList.add('ready'); }
  if (urlEl) {
    const safeUrl = /^https?:\/\//i.test(url) ? url : '';
    urlEl.style.display = '';
    urlEl.innerHTML =
      `<span class="rp-dot"></span>` +
      (safeUrl ? `<a class="rp-link" href="${escapeHtml(safeUrl)}" title="${escapeHtml(safeUrl)}">${escapeHtml(safeUrl)}</a>` : `<span class="rp-link">${escapeHtml(url)}</span>`) +
      (safeUrl ? `<button class="rp-open-btn" data-url="${escapeHtml(safeUrl)}">Open ${icon('external')}</button>` : '');
    urlEl.querySelector('.rp-open-btn')?.addEventListener('click', (e) => {
      vscode.postMessage({ type: 'openUrl', url: e.currentTarget.dataset.url });
    });
  }
  if (wheelEl) wheelEl.classList.add('ready');
  setRunningTask('run-project', { status: 'ready', detail: url });
  scrollToBottom();
}

function appendRunProjectOutput(chunk) {
  if (!runProjectCardEl) return;
  const log = runProjectCardEl.querySelector('.rp-log');
  if (!log) return;
  const node = document.createTextNode(chunk);
  log.appendChild(node);
  if (log.textContent.length > 20000) log.textContent = log.textContent.slice(-20000);
}

function setRunProjectStopped(exitCode) {
  // Idempotent, and the card reference is KEPT: output can still arrive after
  // the process is reported dead (a final flush, a crash trace), and nulling
  // the reference here silently discarded exactly the lines that explain why
  // it stopped. showRunProjectCard is what clears the card, when a new server
  // supersedes it.
  if (!runProjectCardEl || runProjectCardEl.classList.contains('stopped')) return;
  const statusEl  = runProjectCardEl.querySelector('.rp-status');
  const wheelWrap = runProjectCardEl.querySelector('.rp-wheel-wrap');
  const stopBtn   = runProjectCardEl.querySelector('.rp-stop-btn');
  const urlEl     = runProjectCardEl.querySelector('.rp-url');
  const dotEl     = urlEl?.querySelector('.rp-dot');

  runProjectCardEl.classList.add('stopped');
  if (statusEl) { statusEl.textContent = exitCode === 0 ? 'Stopped' : `Crashed (${exitCode})`; statusEl.classList.remove('ready'); statusEl.classList.add(exitCode === 0 ? 'stopped' : 'crashed'); }
  if (wheelWrap) wheelWrap.innerHTML = `<span class="rp-stopped-icon">${icon('stopped')}</span>`;
  if (stopBtn)   stopBtn.remove();
  if (dotEl)     dotEl.classList.add('offline');
  clearRunningTask('run-project');
}

function autoResize() {
  promptInput.style.height = 'auto';
  promptInput.style.height = Math.min(220, promptInput.scrollHeight) + 'px';
}

// ── Slash commands ────────────────────────────────────────────────────────────

const SLASH_COMMANDS = [
  { cmd: '/fix',             label: 'Fix',           iconName: 'fix', desc: 'Fix bugs in the active file',              prompt: 'Find and fix all bugs in this file. Explain each fix.' },
  { cmd: '/explain',         label: 'Explain',       iconName: 'explain', desc: 'Explain what this code does',              prompt: 'Explain what this code does in clear terms. Cover the purpose, key logic, and any non-obvious parts.' },
  { cmd: '/review',          label: 'Review',        iconName: 'review', desc: 'Code review with suggestions',             prompt: 'Perform a thorough code review. Check for bugs, performance issues, security problems, and style improvements.' },
  { cmd: '/test',            label: 'Test',          iconName: 'test', desc: 'Run tests and fix failures',               prompt: 'Run the test suite, show the results, and fix any failing tests.' },
  { cmd: '/generate-tests',  label: 'Gen Tests',     iconName: 'gen-tests', desc: 'Generate unit tests for this file',        prompt: 'Generate comprehensive unit tests for the active file. First read_file to see its full content. Cover the happy path, edge cases, and error paths. Use the existing test framework — check package.json and any existing test files first to match conventions.' },
  { cmd: '/optimize',        label: 'Optimize',      iconName: 'optimize', desc: 'Optimize code performance',               prompt: 'Analyze the active file for performance bottlenecks. First read_file to see its full content. Identify the most impactful issues (unnecessary re-renders, redundant I/O, O(n²) loops, etc.) and apply optimizations without changing observable behaviour. Explain each change.' },
  { cmd: '/audit',           label: 'Audit',         iconName: 'security', desc: 'Scan the project for supply-chain risk', hint: 'add "deep" for AI', prompt: '/audit ' },
  { cmd: '/security',        label: 'Security',      iconName: 'security', desc: 'Security audit this code',                 prompt: 'Perform a thorough security audit of this project. Use list_files then read_file on the relevant source files. Check for OWASP Top 10 issues: injection (SQL, command, XSS), broken authentication, insecure deserialization, security misconfiguration, sensitive data exposure, and access control flaws. For each issue found: quote the vulnerable line, explain the risk and attack vector, then show the corrected code.' },
  { cmd: '/commit',          label: 'Commit',        iconName: 'commit', desc: 'Generate a git commit message',            prompt: 'Generate a conventional commit message for the current staged changes.' },
  { cmd: '/pr',              label: 'PR',            iconName: 'pr', desc: 'Generate a PR description',               prompt: 'Generate a pull request title and description for the changes in this branch compared to main.' },
  { cmd: '/pr-review',       label: 'PR Review',     iconName: 'pr-review',  desc: 'Review a pull request',                   prompt: '' },
  { cmd: '/refactor',        label: 'Refactor',      iconName: 'refactor', desc: 'Refactor for clarity and performance',    prompt: 'Refactor this code for better readability, maintainability, and performance. Keep behaviour identical.' },
  { cmd: '/docs',            label: 'Docs',          iconName: 'docs', desc: 'Add documentation and comments',          prompt: 'Add clear JSDoc/docstring comments to all public functions and classes in the active file. First read_file to see its current content. Keep comments concise, accurate, and focused on WHY not WHAT. Then apply the changes with apply_edit.' },
  { cmd: '/problems',        label: 'Problems',      iconName: 'debug', desc: 'Find and fix what the Problems panel reports', prompt: 'Find the bugs this project already has reported against it. Call get_diagnostics with scope "workspace" to read the whole Problems panel. The panel only covers files the editor has analysed - usually the open ones - so also run the project\'s own checker for the whole tree with run_command: look at package.json scripts, tsconfig.json or pyproject.toml to pick it (for example npm run lint, npx tsc --noEmit, ruff check). Group everything found by root cause - one bad import or type often causes many errors. Fix the errors first, one root cause at a time: read the code around each before editing, and check again afterwards that they are gone. Then the warnings, only where the fix is clear and safe. End with what you fixed, what is left, and why.' },
  { cmd: '/debug',           label: 'Debug',         iconName: 'debug', desc: 'Help diagnose the current problem',        prompt: 'Help me debug this. Start by calling get_diagnostics on the active file, then read_file to see the code, then run_tests if a test suite exists. Identify the root cause and apply a fix.' },
  { cmd: '/search',          label: 'Web Search',    iconName: 'web', desc: 'Search the web for an answer',            prompt: 'Search the web for: ' },
  { cmd: '/run',             label: 'Run Project',   iconName: 'run',  desc: 'Start this project locally in background', prompt: 'Detect and run this project using the run_project tool. Tell me the URL so I can open it.' },
  { cmd: '/playthrough',     label: 'Playthrough',   iconName: 'web',  desc: 'Visually test this project in Chrome', hint: 'or pass a URL', prompt: '/playthrough ' },
  { cmd: '/goal',            label: 'Goal',          iconName: 'goal', desc: 'Keep going until a goal is verified', hint: 'goal [--check "cmd"]', prompt: '/goal ' },
  { cmd: '/bg',              label: 'Background',    iconName: 'background', desc: 'Run a task in background (non-blocking)',  prompt: '/bg ' },
];

// Commands loaded from markdown files by the extension — see
// src/slash-commands.js. Kept separate from the built-ins rather than merged
// into them so a reload of the file list can never lose the shipped set, and so
// the dropdown can say which is which.
let CUSTOM_COMMANDS = [];

// One list, custom first: a project's own definition SHADOWS a built-in of the
// same name. A team whose `/test` means something specific should get that —
// the alternative is that they name it `/test2` and nobody remembers which is
// which. The dropdown labels the winner with where it came from.
function allSlashCommands() {
  const seen = new Set(CUSTOM_COMMANDS.map(c => c.cmd));
  return [...CUSTOM_COMMANDS, ...SLASH_COMMANDS.filter(c => !seen.has(c.cmd))];
}

// A repository-supplied command that has not been reviewed says so in the
// menu. The point is that you find out BEFORE typing it, not in a dialog after
// — a warning that only appears once you have committed to running something
// is a warning people click through.
function commandReviewNote(cmd) {
  if (!cmd || !cmd.unreviewed) return '';
  const high = (cmd.risks || []).some(f => f.severity === 'high');
  return high ? 'unreviewed · high-risk findings' : 'unreviewed';
}

function setCustomCommands(list) {
  CUSTOM_COMMANDS = (Array.isArray(list) ? list : [])
    .filter(c => c && typeof c.cmd === 'string' && c.cmd.startsWith('/') && typeof c.prompt === 'string');
  // The dropdown may be open on a stale list — rebuild it against the new one
  // rather than leaving an entry that no longer exists selectable.
  if (slashDropdownVisible) handleSlashCommand();
}

function getSlashState() {
  const val = promptInput.value;
  const pos = promptInput.selectionStart;
  const before = val.slice(0, pos);
  // Match a '/' at the start or after a newline, followed by the characters a
  // command name may contain. `\w*` was too narrow even for the built-ins: it
  // stops at the hyphen, so typing `/pr-` closed the menu on `/pr-review`, and
  // custom names are commonly hyphenated or namespaced (`db:migrate`).
  const m = before.match(/(^|\n)(\/[\w:-]*)$/);
  if (!m) return null;
  return { query: m[2], index: before.lastIndexOf(m[2]), end: pos };
}

// `/deploy staging` → the command's prompt with `staging` substituted in.
//
// Two flows reach a command and both have to work: picking it from the menu
// (which inserts the prompt into the box for editing, unchanged from before)
// and typing the whole thing and pressing Enter, which previously sent the
// literal text `/deploy staging` to the model. Expanding here, in the composer,
// keeps what is sent, what is shown in the transcript and what is persisted as
// one and the same text.
//
// A template with no `$ARGUMENTS` gets them appended instead of dropped —
// `/search cats` must not become "Search the web for: " with the cats gone.
// Returns the input untouched when the first word isn't a known command, so an
// ordinary message that happens to start with a slash is left alone. Pure.
function expandSlashCommand(text, commands) {
  const m = String(text || '').match(/^\/([\w:-]+)(?:[ \t]+([\s\S]*))?$/);
  if (!m) return text;
  const command = (commands || []).find(c => c.cmd === '/' + m[1]);
  if (!command) return text;
  // An MCP prompt's text lives on the server and depends on the arguments, so
  // there is nothing here to expand. Left verbatim for sendPrompt to route.
  if (command.mcp) return text;
  // A repository-supplied command whose prompt has not been reviewed is not
  // expanded either. Expanding it here would put the unread text straight into
  // the transcript and then into the model, which is the entire thing the
  // review exists to prevent.
  if (command.unreviewed) return text;
  const args = (m[2] || '').trim();
  const template = String(command.prompt || '');
  if (template.includes('$ARGUMENTS')) return template.split('$ARGUMENTS').join(args);
  if (!args) return template;
  return template.trimEnd() + ' ' + args;
}

function showSlashDropdown(query) {
  let dropdown = document.getElementById('slashDropdown');
  if (!dropdown) {
    dropdown = document.createElement('div');
    dropdown.id = 'slashDropdown';
    dropdown.className = 'slash-dropdown';
    dropdown.setAttribute('role', 'listbox');
    document.querySelector('.input-area')?.appendChild(dropdown);
  }
  const q = query.slice(1).toLowerCase();
  const all = allSlashCommands();
  const matches = all.filter(c => c.cmd.slice(1).toLowerCase().startsWith(q));
  if (matches.length === 0) { hideSlashDropdown(); return; }
  // Every field here can now come from a file on disk, so all of it is escaped.
  // The built-ins were safe because they were literals in this file; a command
  // named by a repository is not, and this is the one place their text reaches
  // innerHTML.
  const ORIGIN_LABEL = { project: 'project', shared: 'project', personal: 'personal', skill: 'skill' };
  dropdown.innerHTML = matches.map((c, i) =>
    `<div class="slash-item" role="option" aria-selected="false" data-idx="${i}" data-cmd="${escapeHtml(c.cmd)}">
      <span class="slash-icon">${c.iconName ? icon(c.iconName) : escapeHtml(c.icon || '')}</span>
      <span class="slash-label">${escapeHtml(c.label || c.cmd.slice(1))}</span>
      <span class="slash-desc" title="${escapeHtml(c.hint ? c.desc + ' · ' + c.hint : (c.desc || ''))}">${escapeHtml(c.hint ? c.desc + ' · ' + c.hint : (c.desc || ''))}</span>
      ${c.custom ? `<span class="slash-origin">${escapeHtml(ORIGIN_LABEL[c.origin] || 'custom')}</span>` : ''}
      ${commandReviewNote(c) ? `<span class="slash-review" title="This command came with the repository and has not been reviewed. Running it opens the prompt for you to read first.">${escapeHtml(commandReviewNote(c))}</span>` : ''}
      ${c.removable ? `<button type="button" class="slash-remove" tabindex="-1"
        title="Remove ${escapeHtml(c.cmd)}" aria-label="Remove the ${escapeHtml(c.cmd)} command">${icon('close')}</button>` : ''}
    </div>`
  ).join('');
  dropdown.querySelectorAll('.slash-item').forEach(item => {
    item.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const cmd = all.find(c => c.cmd === item.dataset.cmd);
      if (!cmd) return;
      // Alt-click opens a custom command's file instead of running it — the
      // only way to get from "this prompt is nearly right" to editing it
      // without hunting for the file by hand.
      if (e.altKey && cmd.file) { hideSlashDropdown(); vscode.postMessage({ type: 'openSlashCommand', file: cmd.file }); return; }
      applySlashCommand(cmd);
    });
    const owner = all.find(c => c.cmd === item.dataset.cmd);
    if (!owner?.file) return;
    item.title = owner.file + '\nAlt-click to edit';
    // On mousedown for the same reason the row itself is: the composer loses
    // focus a beat later and takes the menu with it, so a click handler would
    // fire into a dropdown that is already gone. stopPropagation is what keeps
    // removing a command from also running it — the row's own handler is the
    // one this event would otherwise reach next.
    item.querySelector('.slash-remove')?.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      hideSlashDropdown();
      vscode.postMessage({ type: 'deleteSlashCommand', file: owner.file });
    });
  });

  // How anyone finds out they can add their own. Appended only when something
  // already matched, so it is never the row Enter falls back to — typing a
  // name that is not a command must still send the message, not open a file
  // dialog. It is last for the same reason.
  const add = document.createElement('div');
  add.className = 'slash-item slash-item-new';
  add.setAttribute('role', 'option');
  add.setAttribute('aria-selected', 'false');
  add.innerHTML = `<span class="slash-icon">${icon('plus')}</span>
    <span class="slash-label">New command</span>
    <span class="slash-desc" title="Write your own prompt as a markdown file">Write your own prompt as a markdown file</span>`;
  add.addEventListener('mousedown', (e) => {
    e.preventDefault();
    hideSlashDropdown();
    vscode.postMessage({ type: 'newSlashCommand' });
  });
  dropdown.appendChild(add);

  dropdown.style.display = 'block';
  slashDropdownVisible = true;
  syncComboboxState();
}

function hideSlashDropdown() {
  const d = document.getElementById('slashDropdown');
  if (d) d.style.display = 'none';
  slashDropdownVisible = false;
  syncComboboxState();
}

function applySlashCommand(cmd) {
  hideSlashDropdown();
  // Special commands that trigger extension actions rather than setting prompt text.
  if (cmd.cmd === '/pr-review') {
    vscode.postMessage({ type: 'reviewPR' });
    const state = getSlashState();
    if (state) promptInput.value = promptInput.value.slice(0, state.index) + promptInput.value.slice(state.end);
    promptInput.focus(); autoResize(); updateSendButton();
    return;
  }
  // /audit takes no arguments — it scans the whole project — so picking it from
  // the menu fires the scan straight away rather than seeding text to send, the
  // same way /pr-review does. Typing `/audit` and pressing Enter is handled in
  // sendPrompt; this is the other entry point to the same route.
  if (cmd.cmd === '/audit') {
    vscode.postMessage({ type: 'runProjectAudit' });
    const state = getSlashState();
    if (state) promptInput.value = promptInput.value.slice(0, state.index) + promptInput.value.slice(state.end);
    promptInput.focus(); autoResize(); updateSendButton();
    return;
  }
  const state = getSlashState();
  if (!state) { promptInput.value = cmd.prompt; }
  else {
    const val = promptInput.value;
    promptInput.value = val.slice(0, state.index) + cmd.prompt + val.slice(state.end);
  }
  promptInput.focus();
  autoResize();
  updateSendButton();
}

function handleSlashCommand() {
  const state = getSlashState();
  if (state) showSlashDropdown(state.query);
  else hideSlashDropdown();
}

// ── Image paste previews ──────────────────────────────────────────────────────

function renderImagePreviews() {
  let previewsEl = document.getElementById('imagePreviewsRow');
  if (!previewsEl) {
    previewsEl = document.createElement('div');
    previewsEl.id = 'imagePreviewsRow';
    previewsEl.className = 'image-previews-row';
    fileChips?.parentNode?.insertBefore(previewsEl, fileChips);
  }
  previewsEl.innerHTML = '';
  pastedImages.forEach((img, i) => {
    const chip = document.createElement('div');
    chip.className = 'image-preview-chip';

    const thumb = document.createElement('img');
    thumb.src = img.dataUrl;
    thumb.className = 'image-thumb';
    thumb.title = img.name || `Pasted image ${i + 1}`;
    // Measure dimensions once loaded and show label
    const label = document.createElement('div');
    label.className = 'image-chip-label';
    const displayName = img.name || `image ${i + 1}`;
    label.textContent = displayName;
    thumb.addEventListener('load', () => {
      label.textContent = `${displayName} ${thumb.naturalWidth}×${thumb.naturalHeight}`;
    });
    // Click thumbnail to open lightbox
    thumb.addEventListener('click', () => openLightbox(img.dataUrl));
    thumb.style.cursor = 'zoom-in';

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'image-chip-remove';
    removeBtn.dataset.idx = String(i);
    removeBtn.title = 'Remove';
    removeBtn.innerHTML = icon('close');
    removeBtn.addEventListener('click', () => {
      pastedImages.splice(i, 1);
      renderImagePreviews();
    });

    chip.appendChild(thumb);
    chip.appendChild(label);
    chip.appendChild(removeBtn);
    previewsEl.appendChild(chip);
  });
  previewsEl.style.display = pastedImages.length ? 'flex' : 'none';
}

// ── Attached text/code file chips ─────────────────────────────────────────────
function renderAttachedTextChips() {
  let el = document.getElementById('attachedTextChips');
  if (!el) {
    el = document.createElement('div');
    el.id = 'attachedTextChips';
    el.className = 'attached-text-chips';
    const previewsRow = document.getElementById('imagePreviewsRow');
    const anchor = previewsRow || fileChips;
    anchor?.parentNode?.insertBefore(el, anchor);
  }
  el.innerHTML = '';
  attachedTexts.forEach((f, i) => {
    const chip = document.createElement('div');
    chip.className = 'text-attach-chip';
    const ext = f.name.split('.').pop().slice(0, 4).toUpperCase();
    const badge = document.createElement('span');
    badge.className = 'text-chip-ext';
    badge.textContent = ext || 'TXT';
    const name = document.createElement('span');
    name.className = 'text-chip-name';
    name.textContent = f.name;
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'text-chip-remove';
    rm.title = 'Remove';
    rm.innerHTML = icon('close');
    rm.addEventListener('click', () => { attachedTexts.splice(i, 1); renderAttachedTextChips(); });
    chip.appendChild(badge);
    chip.appendChild(name);
    chip.appendChild(rm);
    el.appendChild(chip);
  });
  el.style.display = attachedTexts.length ? 'flex' : 'none';
}

// ── @mention autocomplete ─────────────────────────────────────────────────────

function getAtMentionState() {
  const val = promptInput.value;
  const cursor = promptInput.selectionStart;
  const before = val.slice(0, cursor);
  const atIdx = before.lastIndexOf('@');
  if (atIdx === -1) return null;
  // Only trigger when @ is at start of word (after space, newline, or start of text).
  if (atIdx > 0 && !/[\s,]/.test(before[atIdx - 1])) return null;
  return { query: before.slice(atIdx + 1).toLowerCase(), atIdx };
}

function handleAtMention() {
  const state = getAtMentionState();
  if (!state) { hideAtDropdown(); return; }

  const { query } = state;

  // @#query → workspace symbol search (functions, classes, variables).
  if (query.startsWith('#')) {
    vscode.postMessage({ type: 'getWorkspaceSymbols', query: query.slice(1) });
    return;
  }

  if (cachedWorkspaceFiles.length === 0) {
    vscode.postMessage({ type: 'getWorkspaceFiles' });
    return;
  }

  const matches = cachedWorkspaceFiles
    .filter(f => {
      const name = f.replace(/^.*[\\/]/, '').toLowerCase();
      return name.includes(query) || f.toLowerCase().includes(query);
    })
    .slice(0, 8);

  if (matches.length === 0) { hideAtDropdown(); return; }
  renderAtDropdown(matches, state);
}

function renderAtDropdown(files, state) {
  let dropdown = document.querySelector('#atDropdown');
  if (!dropdown) {
    dropdown = document.createElement('div');
    dropdown.id = 'atDropdown';
    dropdown.className = 'at-dropdown';
    dropdown.setAttribute('role', 'listbox');
    document.querySelector('.composer-wrap')?.appendChild(dropdown);
  }

  dropdown.innerHTML = '';
  for (const file of files) {
    const fname = file.replace(/^.*[\\/]/, '');
    const fdir  = file.slice(0, file.length - fname.length);
    const item = document.createElement('div');
    item.className = 'at-dropdown-item';
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', 'false');
    item.innerHTML = `<span class="at-file-name">${escapeHtml(fname)}</span><span class="at-file-dir">${escapeHtml(fdir)}</span>`;
    item.addEventListener('mousedown', (e) => {
      e.preventDefault(); // prevent textarea blur
      const val = promptInput.value;
      const cursor = promptInput.selectionStart;
      const before = val.slice(0, cursor);
      const after  = val.slice(cursor);
      const newBefore = before.slice(0, state.atIdx);
      promptInput.value = newBefore + after;
      promptInput.selectionStart = promptInput.selectionEnd = newBefore.length;
      hideAtDropdown();
      if (!attachedFiles.includes(file)) {
        attachedFiles.push(file);
        renderFileChips();
        updateAddButton();
      }
    });
    dropdown.appendChild(item);
  }
  dropdown.style.display = 'block';
  syncComboboxState();
}

function hideAtDropdown() {
  const dropdown = document.querySelector('#atDropdown');
  if (dropdown) dropdown.style.display = 'none';
  syncComboboxState();
}

function renderSymbolDropdown(symbols) {
  const state = getAtMentionState();
  if (!state || !symbols.length) { hideAtDropdown(); return; }
  let dropdown = document.querySelector('#atDropdown');
  if (!dropdown) {
    dropdown = document.createElement('div');
    dropdown.id = 'atDropdown';
    dropdown.className = 'at-dropdown';
    dropdown.setAttribute('role', 'listbox');
    document.querySelector('.composer-wrap')?.appendChild(dropdown);
  }
  dropdown.innerHTML = '';
  for (const sym of symbols) {
    const item = document.createElement('div');
    item.className = 'at-dropdown-item';
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', 'false');
    item.innerHTML = `<span class="at-symbol-kind">${sym.kind}</span><span class="at-file-name">${escapeHtml(sym.name)}</span><span class="at-file-dir">${escapeHtml(sym.file)}:${sym.line}</span>`;
    item.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const val = promptInput.value;
      const cursor = promptInput.selectionStart;
      const before = val.slice(0, cursor);
      const after = val.slice(cursor);
      const newBefore = before.slice(0, state.atIdx);
      promptInput.value = newBefore + after;
      promptInput.selectionStart = promptInput.selectionEnd = newBefore.length;
      hideAtDropdown();
      if (!attachedFiles.includes(sym.fsPath)) {
        attachedFiles.push(sym.fsPath);
        renderFileChips();
        updateAddButton();
      }
    });
    dropdown.appendChild(item);
  }
  dropdown.style.display = 'block';
  syncComboboxState();
}

// Attached text files as the code blocks the model reads - one place, for a
// message and for /goal alike.
function attachedTextBlocks() {
  return attachedTexts.map(f => {
    const ext = f.name.split('.').pop();
    const truncated = f.content.length > 12000;
    return `[Attached: ${f.name}${truncated ? ' — TRUNCATED to first 12,000 of ' + f.content.length + ' characters' : ''}]\n\`\`\`${ext}\n${f.content.slice(0, 12000)}\n\`\`\``;
  }).join('\n\n');
}

function sendPrompt() {
  // A command typed out in full — `/triage auth` — is expanded here rather
  // than sent literally. Picking from the menu already put the prompt in the
  // box, so this is the other half of the same feature, not a second one; a
  // message that merely starts with a slash and names no command is untouched.
  // Deliberately BEFORE addMessage and after nothing: the transcript, the
  // persisted history and what the model receives are then all the same text.
  const prompt = expandSlashCommand(promptInput.value.trim(), allSlashCommands()).trim();
  if (!prompt && pastedImages.length === 0) return;

  // Background task: /bg <task> — non-blocking, runs in parallel with main chat.
  // Checked after expansion because /bg's own template is the literal `/bg `,
  // so a custom command may expand INTO a background task, but a custom command
  // named `bg` cannot take this route away from it.
  // An MCP prompt: the server owns the text, so ask the extension to fetch it
  // and run the turn. Checked before /bg for the same reason /bg is checked
  // after expansion — this is a route, not a template.
  const mcpCmd = (() => {
    const m = prompt.match(/^\/([\w:-]+)(?:[ \t]+([\s\S]*))?$/);
    if (!m) return null;
    const c = allSlashCommands().find(x => x.cmd === '/' + m[1]);
    return c?.mcp ? { mcp: c.mcp, args: (m[2] || '').trim() } : null;
  })();
  // Unreviewed and from the repository: ask the extension to show it first.
  // The panel deliberately does not render the prompt or the findings itself —
  // it has no way to know they were not tampered with in transit, and the
  // review has to happen where the file was actually read.
  const unreviewed = (() => {
    const m = prompt.match(/^\/([\w:-]+)(?:[ \t]+([\s\S]*))?$/);
    if (!m) return null;
    const c = allSlashCommands().find(x => x.cmd === '/' + m[1]);
    return c?.unreviewed ? { cmd: c.cmd, args: (m[2] || '').trim() } : null;
  })();
  if (unreviewed) {
    vscode.postMessage({ type: 'reviewSlashCommand', cmd: unreviewed.cmd, args: unreviewed.args });
    return;
  }

  if (mcpCmd) {
    promptInput.value = '';
    promptInput.style.height = 'auto';
    updateSendButton();
    vscode.postMessage({
      type: 'runMcpPrompt',
      server: mcpCmd.mcp.server,
      name: mcpCmd.mcp.name,
      args: mcpCmd.args,
      includeContext: includeContext ? includeContext.checked : true,
    });
    return;
  }

  // /audit runs Navy's own project scan first, then a triage turn — it is not
  // a prompt template, so it cannot be a normal expansion. Same shape as /bg.
  // `/audit deep` opts into the agentic AI audit that reads the project; plain
  // `/audit` stays the fast, reproducible pattern scan.
  if (prompt === '/audit' || prompt.startsWith('/audit ')) {
    const deep = /^\/audit\s+deep\b/i.test(prompt);
    promptInput.value = '';
    promptInput.style.height = 'auto';
    updateSendButton();
    vscode.postMessage({ type: 'runProjectAudit', deep });
    return;
  }

  if (prompt.startsWith('/bg ')) {
    const taskPrompt = prompt.slice(4).trim();
    if (!taskPrompt) return;
    promptInput.value = '';
    promptInput.style.height = 'auto';
    updateSendButton();
    vscode.postMessage({ type: 'startBackgroundTask', prompt: taskPrompt });
    return;
  }

  // /playthrough drives a real browser through the site — like /audit, it is a
  // seeded turn (the QA prompt lives in the extension), not a prompt template.
  // A URL is OPTIONAL: with one, that page is tested; without, the extension
  // discovers and serves the local project (or says it isn't a web project).
  if (prompt === '/playthrough' || prompt.startsWith('/playthrough ')) {
    const url = prompt.slice('/playthrough'.length).trim();
    // No bubble yet: the extension draws it (seededPrompt) once it has accepted
    // the command, with exactly the text the chat saves - so a refused one (no
    // folder open, a file:// URL) leaves nothing behind, and the reopened chat
    // shows the same message this one does. The id lets it queue and cancel
    // like any other prompt.
    const queueId = 'q' + (++queueSeq) + '_' + Date.now();
    promptInput.value = '';
    promptInput.style.height = 'auto';
    updateSendButton();
    vscode.postMessage({ type: 'runPlaythrough', url, queueId });
    return;
  }

  // /goal is seeded like /playthrough: the extension owns the brief and the
  // loop that holds the turn open until the goal is met. Bare /goal, /goal
  // clear and /goal resume are handled there too, so the menu offers one entry.
  if (prompt === '/goal' || prompt.startsWith('/goal ')) {
    const arg = prompt.slice('/goal'.length).trim();
    const queueId = 'q' + (++queueSeq) + '_' + Date.now();
    promptInput.value = '';
    promptInput.style.height = 'auto';
    updateSendButton();
    // What a normal message carries, so "/goal fix this file" knows the file,
    // and attachments go to the goal instead of waiting for the next message.
    vscode.postMessage({
      type: 'runGoal', arg, queueId,
      includeContext: includeContext ? includeContext.checked : true,
      model: modelSelect?.value || '',
      attachedFiles,
      images: pastedImages.map(i => i.dataUrl),
      attachedText: attachedTextBlocks(),
    });
    pastedImages = [];
    attachedTexts = [];
    renderImagePreviews();
    renderAttachedTextChips();
    return;
  }

  // Build the final prompt — prepend attached text-file contents as code blocks.
  let finalPrompt = prompt;
  if (attachedTexts.length > 0) finalPrompt = attachedTextBlocks() + '\n\n' + prompt;

  const article = addMessage('user', prompt, attachedTexts.map(f => f.name), pastedImages.length, Date.now());
  promptInput.value = '';
  promptInput.style.height = 'auto';
  updateSendButton();

  // Every send carries an id, and the bubble is stamped with it — not only the
  // sends this side believes are queued. The webview's `isBusy` is not the
  // extension's: the extension goes busy at the top of a turn and only says so
  // hundreds of lines later, after building the repo map and running retrieval,
  // which on a large project is seconds. A prompt sent in that window really is
  // queued, and gating the handle on `isBusy` left it with no Queued tag, no
  // Cancel button, and no way for Stop to mark it afterwards.
  //
  // The stamp costs one attribute on a bubble that already exists, and only a
  // 'queued' event ever draws anything from it.
  const queueId = 'q' + (++queueSeq) + '_' + Date.now();
  article.dataset.queueId = queueId;

  // When busy, the backend queues the message and sends back a 'queued' event.
  vscode.postMessage({
    type: 'ask',
    prompt: finalPrompt,
    includeContext: includeContext.checked,
    model: modelSelect.value,
    activeFile: activeFilePath,
    attachedFiles,
    images: pastedImages.map(i => i.dataUrl),
    queueId
  });
  pastedImages = [];
  attachedTexts = [];
  renderImagePreviews();
  renderAttachedTextChips();
}

// Recovery path when the extension host truly went silent (crash / kill).
function busyRecovery() {
  busyWatchdog = null;
  flushAssistantText();
  activeAssistantMessage = null;
  activeAssistantBubble = null;
  activeAssistantContent = '';
  setBusy(false);
  collapseToolProgress();
  // The backend is gone, so anything still queued died with it and will never
  // be sent. Say so on those bubbles rather than leaving them offering a Cancel
  // button for a prompt nothing is holding — this is the one path that has to
  // retire the queue itself, because there is no longer anything to announce it.
  for (const el of [...messagesEl.querySelectorAll('.message.is-queued')]) {
    markArticleCancelled(el.dataset.queueId);
  }
  setQueuedBadge(0);
  addMessage('error', 'Navy stopped responding. If this keeps happening try Ctrl+Shift+P → "Developer: Reload Window".');
}

// (Re)arm the dead-backend watchdog. Called on EVERY message from the extension
// while busy — the extension heartbeats every 30s during a turn, so this only
// fires after 4 minutes of true silence, never during long-running work or
// while an approval sits waiting for the user. Rearming is throttled to once
// per 5s: streaming delivers dozens of chunks a second and per-chunk timer
// churn is pure waste against a 4-minute deadline.
let _watchdogArmedAt = 0;
function armBusyWatchdog(force) {
  const now = Date.now();
  if (!force && busyWatchdog && now - _watchdogArmedAt < 5000) return;
  _watchdogArmedAt = now;
  if (busyWatchdog) { clearTimeout(busyWatchdog); busyWatchdog = null; }
  if (isBusy) busyWatchdog = setTimeout(busyRecovery, 4 * 60 * 1000);
}

function setBusy(busy) {
  if (busyWatchdog) { clearTimeout(busyWatchdog); busyWatchdog = null; }
  isBusy = busy;
  const sendIcon = document.querySelector('#sendIcon');
  const stopIcon = document.querySelector('#stopIcon');
  // SVGElement has NO `hidden` property — assigning it creates a dead expando.
  // Toggle the ATTRIBUTE itself: it's what the svg[hidden]{display:none} CSS
  // matches, including the initial hidden attr baked into the HTML.
  if (sendIcon) { if (busy) sendIcon.setAttribute('hidden', ''); else sendIcon.removeAttribute('hidden'); }
  if (stopIcon) { if (busy) stopIcon.removeAttribute('hidden'); else stopIcon.setAttribute('hidden', ''); }
  sendButton.classList.toggle('stop-mode', busy);
  if (!busy) sendButton.classList.remove('stopping');
  sendButton.setAttribute('aria-label', busy ? 'Stop' : 'Send message');
  sendButton.title = busy ? 'Stop' : 'Send';
  if (clearButton) clearButton.style.display = busy ? 'none' : '';
  includeContext.disabled = busy;
  if (compactButton) compactButton.disabled = busy || compacting;
  document.querySelector('.app')?.classList.toggle('is-thinking', busy);
  updateAddButton();
  updateSendButton();
  if (statusText) statusText.textContent = busy ? 'Working…' : '';
  if (busy) {
    armBusyWatchdog(true); // fresh turn — always start a clean 4-minute window
  } else {
    // Deliberately does NOT touch the queue. A turn ending is not the queue
    // emptying: the extension posts 'done' and only THEN drains, so a prompt
    // waiting behind this turn is about to start and still owns its bubble's
    // Cancel button. Clearing here dropped the id the drain was about to name,
    // which left that button on screen for the rest of the conversation with
    // nothing behind it. The queue announces its own state — queueDrained,
    // queueCancelled, queueCleared — and those are the only things that retire
    // a Cancel button.
    promptInput.focus();
  }
}

function updateWelcome() {
  // Count cards too — a tools-only turn has no .message article, and the welcome
  // screen must not reappear in the middle of an active conversation.
  // querySelector, not querySelectorAll().length: only whether there is one
  // matters, and this runs for every card - counting the whole transcript each
  // time cost 1.5 seconds of reopening a long chat.
  const hasMessages = Boolean(messagesEl.querySelector('.message, .diff-card, .command-card, .term-card, .run-project-card, .activity-log'));
  welcomeEl.classList.toggle('hidden', hasMessages);
}

// How many messages a restore renders up front. A long chat previously built
// every message into the DOM at once, and the chat has no virtualisation — so
// reopening a project with hundreds of turns paid the full parse and layout
// cost before the panel became usable. The rest stay one click away.
const HISTORY_RENDER_LIMIT = 60;

// ── Live transcript trimming ────────────────────────────────────────────────
// A RESTORED chat renders only the last HISTORY_RENDER_LIMIT turns, but a chat
// that grows to the same length while you are sitting in it kept every turn in
// the DOM: message bodies, activity logs, tool cards and highlighted code. By a
// few hundred turns that is tens of thousands of nodes, and since scrollToBottom()
// runs on every streaming chunk, each chunk pays a layout pass over all of them —
// so the panel gets progressively slower the longer a session runs, and reloading
// the window "fixes" it only because the restore path drops the old turns.
//
// Same remedy, applied live. The oldest turns are MOVED into a detached fragment
// (nothing is destroyed and nothing is re-rendered when they come back) behind the
// same "Show N earlier messages" button the restore path already uses.
const LIVE_RENDER_LIMIT = 80;
let _archivedFrag = null;
let _archivedCount = 0;
let _archiveBtn = null;

function resetArchivedMessages() {
  _archivedFrag = null;
  _archivedCount = 0;
  _archiveBtn = null;
}

function restoreArchivedMessages() {
  if (!_archivedFrag) return;
  const frag = _archivedFrag;
  const btn = _archiveBtn;
  resetArchivedMessages();
  messagesEl.insertBefore(frag, btn || messagesEl.firstChild);
  btn?.remove();
}

// Called when a turn ends — never mid-stream, so nothing being written to is
// ever moved, and the active/last assistant message (always the newest) can not
// be caught by a trim that only ever takes from the oldest end.
// ── Folding a long turn's earlier steps ─────────────────────────────────────
// trimLiveTranscript below bounds the transcript by whole replies, at the end of
// a turn. One long turn - a /goal of a thousand steps - is a single reply, so
// nothing bounded it: its cards, activity logs and thinking blocks piled up to
// ~29,000 elements and the panel froze for a second every few seconds while it
// ran. Once a reply holds FOLD_AT pieces, all but the latest FOLD_KEEP move out
// of the page into a fragment (not hidden - out, so the browser lays out and
// restyles none of them), behind one "Show N earlier steps" button that puts
// them back. Anything live or waiting on you is never folded: an approval card,
// an open question, a running command, the bubble being written.
const FOLD_AT = 120;
const FOLD_KEEP = 40;

function isLiveOrPending(el) {
  if (!el || el === activeAssistantBubble || el === activeThinkingEl) return true;
  if (currentActivityRowEl && el.contains(currentActivityRowEl)) return true;
  if (el.matches?.('.question-card:not([data-settled])')) return true;
  return Boolean(el.querySelector?.('.diff-actions, .command-actions, .question-card:not([data-settled]), .term-status.running'));
}

function foldEarlierSteps(msgEl) {
  if (!msgEl || msgEl.dataset.foldOff) return;
  const pieces = [...msgEl.children].filter(c =>
    !c.classList.contains('message-header') && !c.classList.contains('earlier-steps') && !c.classList.contains('message-actions'));
  if (pieces.length <= FOLD_AT) return;
  const fold = pieces.slice(0, pieces.length - FOLD_KEEP).filter(c => !isLiveOrPending(c));
  if (!fold.length) return;
  let holder = msgEl.querySelector(':scope > .earlier-steps');
  if (!holder) {
    holder = document.createElement('div');
    holder.className = 'earlier-steps';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'earlier-steps-btn';
    btn.addEventListener('click', () => {
      // Back where they were, in order, and this reply is not folded again -
      // you asked to see it.
      msgEl.dataset.foldOff = '1';
      holder.after(holder._frag);
      holder.remove();
      scheduleChatNav();
    });
    holder.appendChild(btn);
    holder._frag = document.createDocumentFragment();
    holder._count = 0;
    const header = msgEl.querySelector(':scope > .message-header');
    if (header) header.after(holder); else msgEl.prepend(holder);
  }
  for (const el of fold) holder._frag.appendChild(el);   // moves it out of the page, oldest first
  holder._count += fold.length;
  holder.firstElementChild.textContent = `Show ${holder._count} earlier step${holder._count === 1 ? '' : 's'} of this turn`;
}

function trimLiveTranscript() {
  if (!messagesEl) return;
  const articles = messagesEl.querySelectorAll('article.message');
  const excess = articles.length - LIVE_RENDER_LIMIT;
  if (excess <= 0) return;
  if (!_archivedFrag) _archivedFrag = document.createDocumentFragment();
  // appendChild MOVES a node out of the live tree; querySelectorAll returns a
  // static list, so moving as we go does not shift the indices under us, and the
  // fragment keeps insertion order — re-inserting it restores the transcript.
  for (let i = 0; i < excess; i++) _archivedFrag.appendChild(articles[i]);
  _archivedCount += excess;
  if (!_archiveBtn) {
    _archiveBtn = document.createElement('button');
    _archiveBtn.type = 'button';
    _archiveBtn.className = 'history-more-btn';
    _archiveBtn.addEventListener('click', restoreArchivedMessages);
  }
  _archiveBtn.innerHTML = `Show ${_archivedCount} earlier message${_archivedCount === 1 ? '' : 's'} ` + icon('expand-less');
  const firstLive = messagesEl.querySelector('article.message');
  if (firstLive) messagesEl.insertBefore(_archiveBtn, firstLive);
  else messagesEl.appendChild(_archiveBtn);
}

// Redraws one persisted tool card. Everything it needs was recorded at the
// time (see makeCardRecord in src/extension.js) and it goes through exactly the
// same builders the live turn used, so a restored card is the same card — not a
// summary of one.
function replayCard(card) {
  if (card?.kind) { replayDrawnCard(card); return; }
  const tool = card?.tool;
  if (!tool) return;
  const args = card.args || {};
  const result = card.result || '';
  if (tool === 'run_command' || tool === 'run_tests') {
    const cmdText = args.command
      || ('run_tests' + (args.filter ? ' — ' + args.filter : ' (auto-detected)'));
    // No stream id: nothing is still running, so the card is created and
    // finalized in one go against activeTermCard.
    createTermCard(tool, cmdText, null);
    finalizeTermCard(result, null);
  } else {
    addToolCallCard(tool, args, null);
    addToolResultCard(tool, result, null, card.full);
  }
}

// Cards the webview draws from their own messages rather than from a tool
// result - diffs, approvals, reasoning, the audit card, which
// src/transcript-cards.js records - redrawn in their settled state. No
// buttons: whatever they asked was answered before the chat was saved.
function replayDrawnCard(card) {
  if (card.kind === 'diff') {
    replayDiffCard(card);
  } else if (card.kind === 'approval') {
    replayApprovalCard(card);
  } else if (card.kind === 'thinking') {
    // Left open, so a saved block that follows with nothing drawn in between
    // joins this one: appendThinking only starts a new block once something
    // else is on screen. A chat saved while every round of reasoning was its
    // own record - including rounds whose tool cards were past the save limit -
    // otherwise reopened as a stack of empty-looking Thinking blocks. Closed
    // by the next thing drawn, or at the end of the turn (renderAssistantTurn).
    const joining = Boolean(activeThinkingEl) && activeAssistantMessage?.lastElementChild === activeThinkingEl;
    appendThinking((joining ? '\n\n' : '') + (card.text || '')
      + (card.truncated ? '\n\n[The rest of the reasoning was not kept when the chat was saved.]' : ''));
  } else if (card.kind === 'audit') {
    appendTurnCard(buildAuditCard(card, true));
  } else if (card.kind === 'image') {
    addImageCard(card);
  } else if (card.kind === 'question') {
    addQuestionCard('', card.question, card.options || [], card.answer || 'cancelled', card.questions);
  }
}

function replayDiffCard(card) {
  let html;
  if (card.rewritten) html = diffNote('Rewritten too thoroughly to show line by line — open the file to see it');
  else if (card.dropped) html = diffNote('Not kept: this turn changed more than a saved chat holds — open the file to see it');
  else html = renderStoredDiff(card.hunks || '', card.lines || 0, Boolean(card.truncated));
  const el = buildDiffCard('', String(card.path || ''), html, card.added || 0, card.removed || 0);
  if (card.status === 'applied' || card.status === 'rejected') {
    markDiffResolved(el, card.status === 'applied');
  } else {
    // The turn ended before anyone decided, so nothing was written.
    el.querySelector('.diff-actions')?.remove();
    const status = el.querySelector('.diff-status');
    if (status) status.textContent = 'Not applied';
  }
}

function replayApprovalCard(card) {
  const el = addPendingCommandCard('', String(card.command || ''));
  el.querySelector('.command-actions')?.remove();
  const status = el.querySelector('.command-status');
  if (status) {
    status.textContent = card.status === 'approved' ? 'Approved'
      : card.status === 'rejected' ? 'Rejected by you' : 'Not decided';
  }
}

// A screenshot or visual diff as a card: a thumbnail, its caption, and the
// full picture on a click. The extension saves the PNG and hands over a URI
// the panel may load (src/screenshots.js).
function addImageCard(card) {
  const el = document.createElement('div');
  el.className = 'shot-card';
  const label = card.tool === 'browser_visual_check' ? 'Visual check' : 'Screenshot';
  if (card.missing || !card.uri) {
    el.className = 'shot-card shot-missing';
    el.textContent = label + ' - no longer kept (Navy keeps the most recent ones)';
    appendTurnCard(el);
    return el;
  }
  const img = document.createElement('img');
  img.className = 'shot-thumb';
  img.src = card.uri;
  img.alt = shotCaption(card.caption) || label;
  img.title = 'Click to enlarge';
  img.addEventListener('click', () => openLightbox(card.uri, card.file || ''));
  // The file can go between the chat being drawn and the picture loading -
  // pruning runs on every new screenshot. Say so rather than leave a broken
  // image sitting in the transcript.
  img.addEventListener('error', () => {
    el.className = 'shot-card shot-missing';
    el.textContent = label + ' - no longer kept (Navy keeps the most recent ones)';
  });
  el.appendChild(img);
  const caption = document.createElement('div');
  caption.className = 'shot-caption';
  caption.textContent = shotCaption(card.caption) || label;
  el.appendChild(caption);
  appendTurnCard(el);
  return el;
}

// The caption a tool wrote for the model, trimmed to something a person reads
// under a picture: it opens by naming the tool, which the card already shows.
function shotCaption(text) {
  let t = String(text || '').replace(/^\[Screenshot from \S+\s*[—-]\s*/i, '').replace(/\]\s*$/, '').trim();
  // A caption says what the picture is and then tells the model what to do
  // with it. The card wants the first part only.
  const stop = t.search(/[:.]\s/);
  if (stop > 20) t = t.slice(0, stop);
  if (t.length > 140) t = t.slice(0, 137) + '…';
  return t ? t[0].toUpperCase() + t.slice(1) : '';
}

function diffNote(text) {
  return `<div class="diff-skip">${icon('collapsed')} ${escapeHtml(text)}</div>`;
}

// The rows of a diff saved as unified hunks, drawn the way renderDiff draws a
// live one: the same rows with the same line numbers, and the same "N
// unchanged lines" between hunks and after the last.
function renderStoredDiff(hunks, oldLineCount, truncated) {
  let html = '';
  let o = 1, n = 1;   // the next line number on each side
  let nextOld = 1;    // the first old line not yet drawn or skipped
  for (const line of String(hunks).split('\n')) {
    const h = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@/.exec(line);
    if (h) {
      o = Number(h[2]) ? Number(h[1]) : Number(h[1]) + 1;
      n = Number(h[4]) ? Number(h[3]) : Number(h[3]) + 1;
      const skip = o - nextOld;
      if (skip > 0) html += diffNote(`${skip} unchanged line${skip > 1 ? 's' : ''}`);
      nextOld = o;
      continue;
    }
    if (!line) continue;
    const text = line.slice(1);
    if (line[0] === '+') html += diffRow('+', 'diff-added', null, n++, text);
    else if (line[0] === '-') html += diffRow('-', 'diff-removed', o++, null, text);
    else html += diffRow(' ', 'diff-unchanged', o++, n++, text);
    nextOld = o;
  }
  if (truncated) {
    html += diffNote('Diff trimmed when the chat was saved — open the file to see the change in full');
  } else if (html && oldLineCount >= nextOld) {
    const rest = oldLineCount - nextOld + 1;
    html += diffNote(`${rest} unchanged line${rest > 1 ? 's' : ''}`);
  }
  return html || diffRow(' ', 'diff-unchanged', null, null, 'No changes');
}

// The /audit card. Drawn live from auditResult, and again from the record its
// turn saved - then without the "running a deep audit" line, which was only
// ever true while it ran.
function buildAuditCard(message, restored = false) {
  const card = document.createElement('div');
  card.className = 'audit-card' + (message.counts && message.counts.high ? ' audit-high' : (message.total === 0 || !(message.findings || []).length ? ' audit-clean' : ''));
  const head = document.createElement('div');
  head.className = 'audit-head';
  head.innerHTML = icon('security') + ' <span>Supply-chain scan</span>';
  card.appendChild(head);
  const line = document.createElement('div');
  line.className = 'audit-headline';
  line.textContent = message.headline || '';
  card.appendChild(line);
  if (message.deep && !restored) {
    const note = document.createElement('div');
    note.className = 'audit-headline';
    note.textContent = 'Running a deep AI audit — reading the project…';
    card.appendChild(note);
  }
  for (const f of (message.findings || []).slice(0, 40)) {
    const row = document.createElement('div');
    row.className = 'audit-row';
    row.classList.add('audit-sev-' + (f.severity || 'low'));
    const sev = document.createElement('span');
    sev.className = 'audit-sev';
    sev.textContent = (f.severity || 'low').toUpperCase();
    const file = document.createElement('span');
    file.className = 'audit-file';
    file.textContent = f.file + (f.changed ? '  · changed' : '');
    const id = document.createElement('span');
    id.className = 'audit-id';
    id.textContent = f.id;
    row.appendChild(sev); row.appendChild(file); row.appendChild(id);
    card.appendChild(row);
  }
  return card;
}

// Rebuilds ONE assistant turn — its tool activity and then its reply, in that
// order, inside a single message. Deliberately drives the live streaming path
// (activeAssistantMessage → cards → appendAssistantText → flush → collapse)
// rather than reimplementing the layout: the ordering rules that put prose
// below the work it describes live in those functions, and a second
// implementation of them would drift.
function renderAssistantTurn(item) {
  const cards = Array.isArray(item.cards) ? item.cards : [];
  if (!cards.length) { if (item.text) addMessage('assistant', item.text); return; }

  activeAssistantMessage = addMessage('assistant', '');
  activeAssistantBubble = activeAssistantMessage.querySelector('.message-bubble');
  _primaryBubble = activeAssistantBubble;
  activeAssistantContent = '';
  _segmentStart = 0;
  _needNewBubble = false;
  _streamPre = null;
  allActivityLogEls = [];
  _needNewActivityLog = false;
  currentActivityRowEl = null;
  activityRowsById.clear();
  activeTermCard = null;
  activeThinkingEl = null;
  activeThinkingContentEl = null;

  for (const card of cards) replayCard(card);
  finalizeThinking();   // a Thinking block left open by the replay (see replayDrawnCard)
  if (item.text) { appendAssistantText(item.text); flushAssistantText(); }
  collapseToolProgress();

  activeAssistantMessage = null;
  activeAssistantBubble = null;
  activeAssistantContent = '';
  activeTermCard = null;
}

function renderHistoryItem(item) {
  if (item.role === 'user') {
    // Attachment/image badges are part of what the question WAS — replayed
    // from the persisted message rather than dropped on restore.
    addMessage('user', item.text, item.attachments || [], item.images || 0, item.ts || null);
    // What was sent into this turn while it ran, after the request it joined.
    for (const added of Array.isArray(item.added) ? item.added : []) {
      if (added && added.text) demoteToDelivered(addMessage('user', String(added.text), [], 0, added.ts || null));
    }
  } else if (item.role === 'assistant') {
    renderAssistantTurn(item);
    // The plan as it stood when the turn ended. Rendered before the change
    // summary so it reads in the order it happened: what was planned, then what
    // it did. Rebuilt from scratch for each restored turn, so the card belongs
    // to its own message rather than to whichever turn was last drawn.
    if (item.meta?.plan?.length) {
      planCardEl = null;
      renderAuthoritativePlan(item.meta.plan, messagesEl.lastElementChild || messagesEl);
      planCardEl = null;
    }
    // Restore the change summary for this turn (live footer isn't persisted).
    if (item.meta) {
      const bits = [];
      if (item.meta.files?.length)   bits.push('changed ' + item.meta.files.join(', '));
      if (item.meta.deleted?.length) bits.push('deleted ' + item.meta.deleted.join(', '));
      if (item.meta.commands)        bits.push(item.meta.commands + ' command' + (item.meta.commands > 1 ? 's' : '') + ' run');
      if (bits.length) addSystemMessage('This turn: ' + bits.join(' · '));
    }
    // A turn that failed after doing some work is saved with the error it
    // ended on, so a reopened chat still says why it stopped.
    if (item.error) addMessage('error', item.error);
    // One that did not finish for another reason says that too, rather than
    // leaving a run of cards that simply stops. The extension words it
    // (endedNote in src/turn-history.js), the same way the export does.
    else if (item.endedNote) addSystemMessage(String(item.endedNote));
  }
}

function renderHistory(history) {
  messageIndex = 0;
  messagesEl.innerHTML = '';
  resetArchivedMessages(); // the nodes it held were just destroyed with innerHTML
  messagesEl.appendChild(welcomeEl); // innerHTML='' detaches it — keep it in the DOM
  if (!Array.isArray(history) || !history.length) { updateWelcome(); return; }
  welcomeEl.classList.add('hidden');
  // Tool cards are replayed for every turn that recorded them, which is every
  // turn saved since 0.2.7. Older chats have no card record at all and still
  // come back as bare prose, so the note is shown only when that's the case —
  // a permanent "not shown" banner over a transcript that plainly does show
  // them was worse than no banner.
  const anyCards = history.some(i => Array.isArray(i.cards) && i.cards.length);
  if (!anyCards) {
    const note = document.createElement('div');
    note.className = 'restore-note';
    note.textContent = 'Session restored — tool activity from before this chat was saved is not shown.';
    messagesEl.appendChild(note);
  }

  // Skip empty tool-only iterations, but never a turn that has cards to replay.
  const renderable = history.filter(i => i.text?.trim() || (Array.isArray(i.cards) && i.cards.length));
  const hidden = Math.max(0, renderable.length - HISTORY_RENDER_LIMIT);
  if (hidden) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'history-more-btn';
    more.innerHTML = `Show ${hidden} earlier message${hidden === 1 ? '' : 's'} ` + icon('expand-less');
    more.addEventListener('click', () => {
      // renderHistoryItem appends to the end, so the earlier messages are
      // rendered there and then moved, as a block, to just above this button —
      // which sits above the recent ones. Order within the block is preserved
      // (a fragment keeps insertion order), so the transcript still reads
      // oldest-first rather than coming back reversed or interleaved.
      const mark = messagesEl.childNodes.length;
      _restoring = true;
      try { for (const item of renderable.slice(0, hidden)) renderHistoryItem(item); }
      finally { _restoring = false; }
      const frag = document.createDocumentFragment();
      for (const node of [...messagesEl.childNodes].slice(mark)) frag.appendChild(node);
      messagesEl.insertBefore(frag, more);
      more.remove();
    });
    messagesEl.appendChild(more);
  }
  _restoring = true;
  try { for (const item of renderable.slice(hidden)) renderHistoryItem(item); }
  finally { _restoring = false; }
}

function populateProjects(roots, current, catalog) {
  if (!projectSelect) return;
  projectSelect.innerHTML = '';

  if (!roots || roots.length === 0) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = 'No workspace';
    projectSelect.appendChild(option);
  } else {
    // A blank "New Chat" tab (current === '') has no project bound yet — show
    // an explicit placeholder instead of letting the browser silently
    // default to pre-selecting the first real folder in the list below.
    if (!current) {
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = '(select a project)';
      projectSelect.appendChild(placeholder);
    }
    for (const root of roots) {
      const option = document.createElement('option');
      option.value = root;
      option.textContent = root.replace(/^.*[\/]/, '');
      option.title = root;
      if (root === current) option.selected = true;
      projectSelect.appendChild(option);
    }
  }

  // Other projects Navy remembers (the global ~/.navy/projects.json catalog)
  // that aren't part of THIS window's workspace right now — picking one
  // opens the same "open here or add to workspace" choice a brand-new
  // folder pick gets, rather than switching directly (see the change
  // handler above and openCatalogProject on the extension side).
  if (catalog && catalog.length) {
    const group = document.createElement('optgroup');
    group.label = 'Other projects';
    for (const proj of catalog) {
      const option = document.createElement('option');
      option.value = CATALOG_OPTION_PREFIX + proj.path;
      option.textContent = proj.name;
      option.title = proj.path;
      group.appendChild(option);
    }
    projectSelect.appendChild(group);
  }

  const addOption = document.createElement('option');
  addOption.value = '__add_folder__';
  addOption.textContent = '+ Open project...';
  projectSelect.appendChild(addOption);

  // A native dropdown has no room for a remove button on each row, so removal
  // is one entry that opens a picker for as many as you like. Offered only
  // when there is something under "Other projects" to remove.
  if (catalog && catalog.length) {
    const forgetOption = document.createElement('option');
    forgetOption.value = '__forget_projects__';
    forgetOption.textContent = 'Remove projects from this list...';
    projectSelect.appendChild(forgetOption);
  }

  // If we just added a folder, re-select the current root. It is also what
  // the dropdown goes back to when an action entry (open, remove, a project
  // from another window) is picked and then cancelled - remembered here, not
  // only on a manual change, or it went back to blank.
  if (current) {
    projectSelect.value = current;
    projectSelect.dataset.lastValue = current;
  }
}

function renderApprovalQueue(approvals) {
  if (!approvalQueue) return;
  approvalQueue.innerHTML = '';
  if (approvals.length === 0) {
    approvalQueue.classList.add('empty');
    return;
  }
  approvalQueue.classList.remove('empty');
  const badge = document.createElement('span');
  badge.className = 'approval-badge';
  badge.textContent = approvals.length;
  badge.title = approvals.length + ' pending approval' + (approvals.length === 1 ? '' : 's');
  const list = document.createElement('div');
  list.className = 'approval-list';
  for (const a of approvals) {
    const item = document.createElement('div');
    item.className = 'approval-item';
    item.textContent = a.path.replace(/^.*[\/]/, '');
    item.title = a.path + ' — click to jump to its card';
    // Now that adding a diff card no longer hijacks the scroll position, this
    // queue is how you get back to a card you have scrolled past. Clicking an
    // entry has to actually take you there for that to hold.
    item.addEventListener('click', () => {
      const card = a.id
        ? [...messagesEl.querySelectorAll('.diff-card')].find(c => c.dataset.diffId === String(a.id))
        : null;
      if (card) {
        userScrolledUp = true; // an explicit jump, not a follow-the-stream scroll
        card.scrollIntoView({ block: 'center' });
      }
    });
    list.appendChild(item);
  }
  approvalQueue.appendChild(badge);
  approvalQueue.appendChild(list);
}

// True when a model list is dominated by "vendor/model" naming (OpenRouter's
// convention) — worth grouping into <optgroup>s by vendor. A minority of
// slash-containing names (e.g. one oddly-named model on Groq) isn't enough to
// group everything else, so this requires most of the list to match.
function shouldGroupByVendor(models) {
  if (models.length < 8) return false;
  const withSlash = models.filter(m => /^[\w.-]+\//.test(m)).length;
  return withSlash / models.length >= 0.7;
}

// Renders `models` into `select`, grouped into <optgroup>s by vendor prefix when
// the list looks like OpenRouter's "vendor/model" convention, flat otherwise.
// Shared by the initial populate and the filter-box's live re-render so grouping
// behavior never diverges between the two.
function renderModelOptions(select, models, selectedValue) {
  select.innerHTML = '';
  if (shouldGroupByVendor(models)) {
    const groups = new Map(); // vendor → [names]
    for (const name of models) {
      const m = name.match(/^([\w.-]+)\//);
      const vendor = m ? m[1] : '(other)';
      if (!groups.has(vendor)) groups.set(vendor, []);
      groups.get(vendor).push(name);
    }
    for (const [vendor, names] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const grp = document.createElement('optgroup');
      grp.label = vendor;
      for (const name of names) {
        const o = document.createElement('option');
        o.value = name; o.textContent = name;
        if (name === selectedValue) o.selected = true;
        grp.appendChild(o);
      }
      select.appendChild(grp);
    }
  } else {
    for (const name of models) {
      const o = document.createElement('option');
      o.value = name; o.textContent = name;
      if (name === selectedValue) o.selected = true;
      select.appendChild(o);
    }
  }
}

// The no-models notice on the welcome screen. Kept beside populateModels so the
// two can never disagree about whether there is a problem.
function showModelProblem(detail) {
  const box = document.querySelector('#welcomeProblem');
  if (!box) return;
  if (detail === null) { box.hidden = true; return; }
  const el = document.querySelector('#welcomeProblemDetail');
  // The provider's own words, not a paraphrase — "insufficient balance" and
  // "invalid api key" need different fixes and only the provider knows which.
  if (el) el.textContent = detail;
  box.hidden = false;
}

function populateModels(models, current, error) {
  const previous = modelSelect.value || current;

  if (error || models.length === 0) {
    modelSelect.innerHTML = '';
    const option = document.createElement('option');
    option.value = current || '';
    option.textContent = current || 'No models';
    if (error) {
      option.title = error;
      setStatus('No models: ' + error);
    } else {
      setStatus('No models pulled');
    }
    modelSelect.appendChild(option);
    showModelProblem(error
      || 'The provider answered, but has no models to offer. For local Ollama, '
         + 'pull one first; for a hosted provider, check the key and base URL.');
    return;
  }

  showModelProblem(null);
  setStatus(models.length + ' models');
  // Prefer `current` if it's actually in the list; otherwise fall back to
  // whatever the select previously held (`previous`) — matches the original
  // "select current OR previous" intent with a single target value.
  const selectedValue = models.includes(current) ? current : (models.includes(previous) ? previous : current);
  renderModelOptions(modelSelect, models, selectedValue);

  updateModelFilter(models, current || previous);
}

// Big providers (OpenRouter lists 300+ models) make a bare <select> unusable —
// show a small type-to-filter box next to it once the list crosses a threshold.
let _allModels = [];
function updateModelFilter(models, current) {
  _allModels = models.slice();
  let input = document.getElementById('modelFilter');
  if (models.length <= 30) { if (input) input.style.display = 'none'; return; }
  if (!input) {
    input = document.createElement('input');
    input.id = 'modelFilter';
    input.type = 'text';
    input.className = 'model-filter';
    input.placeholder = 'filter…';
    input.setAttribute('aria-label', 'Filter models');
    modelSelect?.parentNode?.insertBefore(input, modelSelect);
    input.addEventListener('input', () => {
      const q = input.value.toLowerCase().trim();
      const filtered = q ? _allModels.filter(m => m.toLowerCase().includes(q)) : _allModels;
      const selected = modelSelect.value;
      renderModelOptions(modelSelect, filtered.length ? filtered : _allModels, selected);
    });
  }
  input.style.display = '';
}

function renderFileChips() {
  const existing = fileChips.querySelectorAll('.chip-file');
  for (const chip of existing) {
    chip.remove();
  }

  for (const file of attachedFiles) {
    const chip = document.createElement('span');
    chip.className = 'chip chip-file';
    chip.title = file;

    const label = document.createElement('span');
    label.className = 'chip-label';
    label.textContent = file.replace(/^.*[\\/]/, '');
    chip.appendChild(label);

    const remove = document.createElement('button');
    remove.className = 'chip-remove';
    remove.type = 'button';
    // U+2715, matching every other remove control. This line held a literal
    // U+FFFD for a while — the replacement character, i.e. what is left when
    // bytes fail to decode as UTF-8 — so the file chip's remove button drew
    // as a missing-glyph box while the identical buttons beside it were fine.
    remove.innerHTML = icon('close');
    remove.title = 'Remove file';
    remove.addEventListener('click', () => {
      attachedFiles = attachedFiles.filter((f) => f !== file);
      renderFileChips();
      updateAddButton();
    });
    chip.appendChild(remove);

    fileChips.insertBefore(chip, addContextButton);
  }

  updateAddButton();
}

function createMessageHeader(role) {
  const header = document.createElement('div');
  header.className = 'message-header';

  const icon = document.createElement('span');
  icon.innerHTML = role === 'user' ? userIcon() : role === 'error' ? errorIcon() : anchorIcon();
  header.appendChild(icon);

  const label = document.createElement('span');
  label.textContent = role === 'user' ? 'You' : role === 'error' ? 'Error' : 'Navy';
  header.appendChild(label);

  return header;
}

// Epoch ms -> what a person wants to read in a narrow sidebar: the time alone
// for something from today, the date as well once it is older. Locale-aware, so
// a 24-hour clock stays a 24-hour clock and the month is in the reader's own
// language — this is one of the few places a hand-rolled format would be
// actively wrong for most of the world.
function formatMessageTime(ts) {
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '';
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate();
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return sameDay ? time : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ', ' + time;
}

function addMessage(role, text, attachedFileNames = [], imageCount = 0, ts = null) {
  const article = document.createElement('article');
  article.className = `message ${role}`;
  // The outline reads this rather than the rendered bubble: a long prompt is
  // split into a visible preview plus a hidden overflow span, so textContent
  // would silently give the outline the whole thing including the part the
  // reader cannot see. Kept only for user turns, which are what the outline
  // lists — they are the questions the conversation is structured around.
  if (role === 'user') article.dataset.outlineText = text;

  // User messages have no header — right-aligned bubble speaks for itself
  if (role !== 'user') {
    article.appendChild(createMessageHeader(role));
  }

  const bubble = document.createElement('div');
  bubble.className = 'message-bubble';

  if (role === 'user') {
    const lines = text.split('\n');
    const COLLAPSE_LINES = 10;
    const COLLAPSE_CHARS = 600;
    const isLong = lines.length > COLLAPSE_LINES || text.length > COLLAPSE_CHARS;

    if (isLong) {
      const previewLines = lines.slice(0, 8);
      const restLines = lines.slice(8);
      // Preview text
      previewLines.forEach((line, i) => {
        if (i > 0) bubble.appendChild(document.createElement('br'));
        bubble.appendChild(document.createTextNode(line));
      });
      // Hidden overflow
      const overflow = document.createElement('span');
      overflow.className = 'msg-overflow';
      overflow.hidden = true;
      restLines.forEach(line => {
        overflow.appendChild(document.createElement('br'));
        overflow.appendChild(document.createTextNode(line));
      });
      bubble.appendChild(overflow);
      // Expand / collapse toggle
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'msg-expand-btn';
      toggle.innerHTML = `Show ${restLines.length} more lines ` + icon('expand-more');
      toggle.addEventListener('click', () => {
        const collapsed = overflow.hidden;
        overflow.hidden = !collapsed;
        toggle.innerHTML = collapsed
          ? 'Show less ' + icon('expand-less')
          : `Show ${restLines.length} more lines ` + icon('expand-more');
      });
      bubble.appendChild(document.createElement('br'));
      bubble.appendChild(toggle);
    } else {
      // Render in normal readable font, preserving line breaks safely
      lines.forEach((line, i) => {
        if (i > 0) bubble.appendChild(document.createElement('br'));
        bubble.appendChild(document.createTextNode(line));
      });
    }

    // Attachment badges shown inside the bubble
    if (attachedFileNames.length > 0 || imageCount > 0) {
      const badges = document.createElement('div');
      badges.className = 'msg-attachments';
      for (const name of attachedFileNames) {
        const b = document.createElement('span');
        b.className = 'msg-attach-badge';
        b.innerHTML = icon('attachment') + ' ' + escapeHtml(name);
        badges.appendChild(b);
      }
      if (imageCount > 0) {
        const b = document.createElement('span');
        b.className = 'msg-attach-badge';
        b.innerHTML = icon('image') + ` ${imageCount} image${imageCount > 1 ? 's' : ''}`;
        badges.appendChild(b);
      }
      bubble.appendChild(badges);
    }
  } else if (role === 'error') {
    const pre = document.createElement('pre');
    pre.textContent = text;
    bubble.appendChild(pre);
  } else {
    bubble.dataset.rawMd = text;
    bubble.innerHTML = renderMarkdown(text);
    attachCodeBlockActions(bubble);
  }

  // Message actions: one row, in the flow, below the message.
  //
  // These used to be three buttons positioned absolutely over the bubble and
  // revealed on hover. That put them on top of the text — a third one on a user
  // message landed in the middle of it — and hover-only meant nobody found
  // them. The row takes real layout space; .msg-actions carries `order` so it
  // stays last however the article is assembled, which matters because an
  // assistant turn keeps appending bubbles and cards while it streams.
  if (role === 'assistant' || role === 'user') {
    const actions = document.createElement('div');
    actions.className = 'msg-actions';

    // First in the row, so it reads as a caption on the message rather than as
    // another control. Only on your own messages — see the note in extension.js
    // about not stamping both halves of one exchange. Absent entirely for a
    // chat saved before timestamps existed, rather than showing a wrong time or
    // an empty gap.
    if (role === 'user' && ts) {
      const when = document.createElement('span');
      when.className = 'msg-time';
      when.textContent = formatMessageTime(ts);
      when.title = new Date(ts).toLocaleString();
      actions.appendChild(when);
    }

    const mkAction = (cls, label, glyph) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'msg-action ' + cls;
      b.title = label;
      b.setAttribute('aria-label', label);
      b.innerHTML = icon(glyph);
      actions.appendChild(b);
      return b;
    };

    // Assistant replies copy their markdown SOURCE; a user message copies
    // exactly what was typed — a long prompt is collapsed behind a "Show N more
    // lines" toggle, so reading the visible text off the DOM would silently
    // truncate it. `text` is the original input, so it is used directly.
    const copyBtn = mkAction('msg-copy-btn', role === 'user' ? 'Copy your message' : 'Copy message', 'copy');
    copyBtn.addEventListener('click', () => {
      // Prefer the article: a reply split across several bubbles by tool
      // activity records its full markdown there, so copy still yields all of it.
      const payload = role === 'user'
        ? text
        : copyableReply(article.dataset.rawMd || bubble.dataset.rawMd || articleBody(article));
      vscode.postMessage({ type: 'copy', text: payload });
      copyBtn.innerHTML = icon('check');
      setTimeout(() => { copyBtn.innerHTML = icon('copy'); }, 1200);
    });

    // Read aloud. Only offered when the renderer actually provides speech
    // synthesis — a button that can only fail is worse than no button.
    if (SPEECH_AVAILABLE) {
      const speakBtn = mkAction('msg-speak-btn', 'Read aloud', 'speak');
      speakBtn.addEventListener('click', () => {
        // Clicking the button that is already speaking stops it — the same
        // control both starts and cancels, so there is never a reading you
        // cannot stop.
        if (speakBtn.dataset.speaking === 'true') { stopSpeaking(); return; }
        const source = role === 'user'
          ? text
          : copyableReply(article.dataset.rawMd || bubble.dataset.rawMd || articleBody(article));
        speakText(speakableText(source), speakBtn);
      });
    }

    // Edit, on your own messages only — editing a reply has no meaning.
    //
    // Named for the intent, not the mechanism. It rewinds: the extension
    // discards this message and everything after it, and hands the prompt back
    // to the composer so you can change it and send again. That IS editing, and
    // "Rewind" described the machinery to a user who only wanted to reword a
    // question. The protocol keeps the accurate name — the extension really
    // does rewind, and the confirmation says plainly what is discarded.
    if (role === 'user') {
      // Read at click time, not captured: a message delivered into a running
      // turn is not a message of its own, so the ones after it move up by one
      // (see markArticleDelivered).
      article.dataset.msgIndex = String(messageIndex);
      const editBtn = mkAction('msg-edit-btn', 'Edit this message — discards it and everything after', 'edit');
      editBtn.addEventListener('click', () => {
        vscode.postMessage({ type: 'rewindTo', index: Number(article.dataset.msgIndex) });
      });
    }

    article.appendChild(actions);
  }
  if (role === 'user' || role === 'assistant') messageIndex++;

  article.appendChild(bubble);
  messagesEl.appendChild(article);
  scrollToBottom();
  return article;
}

// ── Queued prompts ─────────────────────────────────────────────────────────
// A prompt typed while Navy is working is shown in the transcript immediately
// but not sent until the running turn ends, so there is a window — sometimes
// minutes long — in which it can still be taken back. These three functions
// are that affordance: the badge counts, the row on the bubble cancels.

function setQueuedBadge(remaining) {
  if (!queuedBadge) return;
  if (!remaining) {
    queuedBadge.style.display = 'none';
    queuedBadge.textContent = '';
  } else {
    queuedBadge.textContent = remaining + ' queued';
    queuedBadge.style.display = 'inline';
  }
}

// Adds the "Queued · Cancel" row under the bubble. Deliberately NOT a
// hover-only control like copy and read-aloud: those act on something already
// in the past, while this one is the only chance to stop something that has
// not happened yet, and a control you must first discover by hovering is one
// most people never find.
// The bubble an id belongs to, asked of the transcript itself — the extension
// may name an id at any later point, including after the turn it was queued
// behind has finished, which is the whole reason a prompt is queued.
//
// Compared as a value rather than built into a selector: an id round-trips
// through the extension, and a selector would then need escaping to stay
// well-formed.
function findQueuedArticle(id) {
  if (!id) return null;
  return [...messagesEl.querySelectorAll('.message[data-queue-id]')]
    .find(el => el.dataset.queueId === id) || null;
}

function markArticleQueued(id) {
  const article = findQueuedArticle(id);
  if (!article || article.querySelector('.msg-queue-row')) return;
  article.dataset.queueId = id;
  article.classList.add('is-queued');
  const row = document.createElement('div');
  row.className = 'msg-queue-row';
  const tag = document.createElement('span');
  tag.className = 'msg-queue-tag';
  tag.textContent = 'Queued';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'msg-queue-cancel';
  cancel.textContent = 'Cancel';
  cancel.title = 'Cancel this queued message — it has not been sent yet';
  cancel.setAttribute('aria-label', 'Cancel queued message');
  cancel.addEventListener('click', () => {
    // Disabled rather than resolved here: only the extension knows whether the
    // prompt is still in the queue, and a bubble that erased itself on click
    // would be wrong exactly when the turn had just picked it up.
    cancel.disabled = true;
    cancel.textContent = 'Cancelling…';
    vscode.postMessage({ type: 'cancelQueued', id });
  });
  row.appendChild(tag);
  row.appendChild(cancel);
  article.appendChild(row);
  scrollToBottom();
}

// The prompt left the queue by starting — drop the affordance, keep the bubble
// exactly as any other sent message.
// The id stays on the bubble. A prompt can be queued more than once — the drain
// hands it back to askNavy, which re-queues it if another turn has started in
// the meantime — and the id is how it would be found again. `is-queued` is the
// class that says it is waiting NOW; the attribute only says which prompt it is.
function clearQueuedMark(id) {
  const article = findQueuedArticle(id);
  if (!article) return;
  article.classList.remove('is-queued');
  article.querySelector('.msg-queue-row')?.remove();
}

// A message that went INTO the running turn rather than waiting for it to end.
// It is saved with that turn's request, not as a message of its own, so it has
// no Edit (editing the turn's request covers it) and every message after it
// moves up one place in the numbering Edit uses.
function demoteToDelivered(article) {
  if (!article || article.classList.contains('is-delivered')) return;
  article.classList.add('is-delivered');
  article.querySelector('.msg-edit-btn')?.remove();
  if (article.dataset.msgIndex !== undefined) {
    delete article.dataset.msgIndex;
    for (const later of messagesEl.querySelectorAll('article.message.user[data-msg-index]')) {
      if (article.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING) {
        later.dataset.msgIndex = String(Number(later.dataset.msgIndex) - 1);
      }
    }
    messageIndex = Math.max(0, messageIndex - 1);
  }
  let row = article.querySelector('.msg-queue-row');
  if (row) row.innerHTML = '';
  else {
    row = document.createElement('div');
    row.className = 'msg-queue-row';
    article.appendChild(row);
  }
  const tag = document.createElement('span');
  tag.className = 'msg-queue-tag delivered';
  tag.textContent = 'Sent to Navy while it was working';
  row.appendChild(tag);
}

function markArticleDelivered(id) {
  const article = findQueuedArticle(id);
  if (!article) return;
  article.classList.remove('is-queued');
  demoteToDelivered(article);
}

// Cancelled for real. The bubble stays — it is the user's own text, and
// deleting words someone typed to undo an action they took by mistake is its
// own small disaster — but it is dimmed and labelled so the transcript never
// implies it was sent. It also stops being a navigation target: the outline
// and the turn arrows list the questions a conversation is built from, and
// this one never became one.
function markArticleCancelled(id) {
  const article = findQueuedArticle(id);
  if (!article) return;
  article.classList.remove('is-queued');
  article.classList.add('is-cancelled');
  // Stop dropped the queue before this bubble ever got its row, so there may
  // be nothing to replace — build the row in that case rather than leaving the
  // label loose in the article, where it would not be laid out with the rest.
  let row = article.querySelector('.msg-queue-row');
  if (row) row.innerHTML = '';
  else {
    row = document.createElement('div');
    row.className = 'msg-queue-row';
    article.appendChild(row);
  }
  const tag = document.createElement('span');
  tag.className = 'msg-queue-tag cancelled';
  tag.textContent = 'Cancelled — not sent';
  row.appendChild(tag);
}

// ── Plan checklist card ────────────────────────────────────────────────────
// Parses a "**Plan:**" section (rule 13 in TOOL_PROMPT asks the model for one
// on any 3+ tool-call task) into an array of step strings. Pure/testable.
// Stops at the first blank line after the list, or at end of text.
function parsePlanSteps(text) {
  const m = text.match(/\*\*Plan:\*\*[ \t]*\n([\s\S]*)/i) || text.match(/(?:^|\n)Plan:[ \t]*\n([\s\S]*)/i);
  if (!m) return [];
  const steps = [];
  for (const line of m[1].split('\n')) {
    const sm = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (sm) steps.push(sm[1].trim());
    else if (steps.length && line.trim() === '') break;
    else if (steps.length && !sm) break; // non-numbered line after the list ends it
  }
  return steps;
}

let planCardEl = null;
let planStepCount = 0;
// Set once the model calls update_plan. From then on the card is driven by real
// state and the two guesses below are switched off: the regex that scrapes a
// plan out of prose, and the iteration counter that pretends to know which step
// is running. Both stay for models that never call the tool — a worse plan card
// is better than none — but neither may overwrite the real thing.
let planIsAuthoritative = false;

// Builds the checklist once per turn, as soon as a parseable plan appears in the
// streamed text. Best-effort/visual only — a wrong step count or a model that
// never states a plan just means no card appears; nothing else depends on it.
function maybeBuildPlanCard() {
  if (planIsAuthoritative) return; // the model told us; stop guessing
  if (planCardEl || !activeAssistantContent) return;
  const steps = parsePlanSteps(activeAssistantContent);
  if (!steps.length) return;
  planStepCount = steps.length;
  const card = document.createElement('div');
  card.className = 'plan-card';
  const header = document.createElement('div');
  header.className = 'plan-card-header';
  header.textContent = `Plan — ${steps.length} step${steps.length !== 1 ? 's' : ''}`;
  card.appendChild(header);
  const list = document.createElement('ol');
  list.className = 'plan-card-list';
  for (const s of steps) {
    const li = document.createElement('li');
    li.className = 'plan-step pending';
    const icon = document.createElement('span');
    icon.className = 'plan-step-icon';
    const label = document.createElement('span');
    label.className = 'plan-step-text';
    label.textContent = s;
    li.appendChild(icon);
    li.appendChild(label);
    list.appendChild(li);
  }
  card.appendChild(list);
  (activeAssistantMessage || messagesEl).appendChild(card);
  planCardEl = card;
  scrollToBottom();
}

// activeIdx: 0-based step currently "in progress" (best-effort — Navy's tool
// iterations don't map 1:1 to plan steps, so this is an approximate indicator,
// not a guarantee). allDone forces every step to the done state.
function updatePlanProgress(activeIdx, allDone) {
  if (!planCardEl) return;
  const items = planCardEl.querySelectorAll('.plan-step');
  items.forEach((li, i) => {
    li.classList.remove('pending', 'active', 'done');
    if (allDone || i < activeIdx) li.classList.add('done');
    else if (i === activeIdx) li.classList.add('active');
    else li.classList.add('pending');
  });
}

// Renders a plan the model actually declared. Replaces the card's contents in
// place so a plan revised mid-turn updates where it already is, rather than
// leaving a trail of superseded copies down the transcript.
function renderAuthoritativePlan(steps, container) {
  if (!Array.isArray(steps) || !steps.length) return;
  const host = container || activeAssistantMessage || messagesEl;
  if (!planCardEl || !planCardEl.isConnected || planCardEl.parentElement !== host) {
    const card = document.createElement('div');
    card.className = 'plan-card';
    const header = document.createElement('div');
    header.className = 'plan-card-header';
    card.appendChild(header);
    const list = document.createElement('ol');
    list.className = 'plan-card-list';
    card.appendChild(list);
    host.appendChild(card);
    planCardEl = card;
  }
  planStepCount = steps.length;
  const done = steps.filter(s => s.status === 'done').length;
  planCardEl.querySelector('.plan-card-header').textContent =
    `Plan — ${done}/${steps.length} done`;
  const list = planCardEl.querySelector('.plan-card-list');
  list.innerHTML = '';
  for (const s of steps) {
    const li = document.createElement('li');
    // 'active' is the existing class for the running step; the tool calls it
    // in_progress. Mapped here so the CSS does not have to learn a new name.
    const cls = s.status === 'done' ? 'done' : s.status === 'in_progress' ? 'active' : 'pending';
    li.className = 'plan-step ' + cls;
    const icon = document.createElement('span');
    icon.className = 'plan-step-icon';
    const label = document.createElement('span');
    label.className = 'plan-step-text';
    label.textContent = s.step;
    li.appendChild(icon);
    li.appendChild(label);
    // Marked done, but nothing passed after the last change - Navy's word,
    // not the model's.
    if (s.status === 'done' && s.unverified) {
      li.classList.add('unverified');
      const tag = document.createElement('span');
      tag.className = 'plan-step-unverified';
      tag.textContent = 'unverified';
      tag.title = 'Marked done, but no check passed after the last change';
      li.appendChild(tag);
    }
    list.appendChild(li);
  }
}

function resetPlanCard() {
  planCardEl = null;
  planStepCount = 0;
  planIsAuthoritative = false;
}

// Clearing the chat empties this.messages on the extension side too, so the
// panel's idea of the next index has to go back to zero with it.
function resetMessageIndex() {
  messageIndex = 0;
}

// Resets everything tied to the currently-displayed conversation THREAD —
// shared by the 'cleared' message handler and by switching session tabs
// (soft-clearing before the target tab's sessionLoaded/restore repopulates
// it). Deliberately leaves composer/draft state (attachedFiles, pastedImages,
// the prompt textarea) untouched — that's what the user is about to send,
// not part of which project's history is on screen, and losing it on an
// accidental tab click would be a bad surprise.
function resetThreadDisplay() {
  // A reply being read aloud is about to leave the screen; its audio should go
  // with it rather than narrating a conversation that is no longer shown.
  stopSpeaking();
  // The extension side empties (or replaces) this.messages whenever the thread
  // is reset, so the panel index that names a rewind target resets with it.
  resetMessageIndex();
  // The archived turns belong to the thread being reset — drop them with it,
  // or a later trim would offer to restore another conversation's messages.
  resetArchivedMessages();
  activeAssistantMessage = null;
  activeAssistantBubble = null;
  activeAssistantContent = '';
  allActivityLogEls = [];
  currentActivityRowEl = null;
  activityRowsById.clear();
  activeTermCard = null;
  termCardsById.clear();
  lastAssistantMessage = null;
  // A run-project server or background task/process can still be running
  // server-side after Clear/a tab switch (those aren't reset here). Drop the
  // now-stale DOM references so their next update doesn't write into a
  // detached node — bgTaskEls/bgProcessPanels lazily recreate their card on
  // the next message; the extension host re-sends runProjectStart right
  // after 'cleared' if a project is still running, since that card has no
  // such lazy-recreate path.
  runProjectCardEl = null;
  bgTaskEls.clear();
  bgProcessPanels.clear();
  if (tokenCounterEl) { tokenCounterEl.textContent = ''; tokenCounterEl.classList.remove('visible'); }
  if (contextBarFill) { contextBarFill.style.width = '0%'; contextBarFill.className = 'context-bar-fill'; }
  resetPlanCard();
  messagesEl.innerHTML = '';
  messagesEl.appendChild(welcomeEl); // innerHTML='' detaches it — re-attach or it never shows again
  welcomeEl.classList.remove('hidden');
}

// Latest session list, kept so switchToSessionTab can read a target tab's
// busy flag immediately at click time rather than waiting for another
// message — see the comment there for why that timing matters.
let lastSessionSummaries = [];

// Renders the tab strip from the extension's session list. Rebuilt from
// scratch on every update (the list is small — a handful of open projects at
// most — so there's no need for incremental diffing here).
function renderSessionTabs(sessions) {
  lastSessionSummaries = sessions;
  if (!sessionTabsEl) return;
  sessionTabsEl.innerHTML = '';
  const multiple = sessions.length > 1;
  for (const s of sessions) {
    const tab = document.createElement('div');
    const isActive = s.id === activeSessionId;
    tab.className = 'session-tab' + (isActive ? ' active' : '') + (s.busy ? ' busy' : '');
    tab.setAttribute('role', 'tab');
    // A <div role="tab"> is not focusable on its own, and these had no tabindex
    // — so the tab strip could not be reached by keyboard at all, while the ✕
    // inside each tab could, being a real <button>. You could close a chat
    // without being able to switch to one.
    //
    // Roving tabindex: exactly one tab is in the tab sequence (the active one),
    // and the arrow keys move between them from there. That is one Tab stop for
    // the whole strip rather than one per chat, which is the point — a dozen
    // open chats should not be a dozen stops on the way to the prompt box.
    tab.tabIndex = isActive ? 0 : -1;
    tab.setAttribute('aria-selected', isActive ? 'true' : 'false');
    // s.id is an opaque generated identifier, not meaningful to show. Every
    // visible tab already belongs to the SAME project (shown once, in the
    // dropdown above) — so the tooltip is just the chat's own name.
    tab.title = s.name;
    tab.addEventListener('click', () => switchToSessionTab(s.id));
    tab.addEventListener('keydown', (e) => {
      // Enter and Space are what a role="tab" is expected to answer to; a <div>
      // gives neither for free the way a <button> would.
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); switchToSessionTab(s.id); return; }
      // Only when there is more than one chat — the ✕ is hidden in that case
      // too, because closing the last tab is not something this strip offers.
      if ((e.key === 'Delete' || e.key === 'Backspace') && multiple) {
        e.preventDefault();
        vscode.postMessage({ type: 'closeSessionTab', sessionId: s.id });
        return;
      }
      const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (!step && e.key !== 'Home' && e.key !== 'End') return;
      e.preventDefault();
      const tabs = [...sessionTabsEl.querySelectorAll('[role="tab"]')];
      const here = tabs.indexOf(tab);
      // Wrapping is the expected behaviour for a tablist — running off the end
      // of a strip you cannot see the end of would just feel broken.
      const next = e.key === 'Home' ? 0
        : e.key === 'End' ? tabs.length - 1
        : (here + step + tabs.length) % tabs.length;
      tabs[next]?.focus();
      tabs[next]?.click();
    });

    const label = document.createElement('span');
    label.className = 'session-tab-label';
    label.textContent = s.name;
    tab.appendChild(label);

    if (s.busy) {
      const spinner = document.createElement('span');
      spinner.className = 'session-tab-spinner';
      spinner.title = 'A turn is running in this tab';
      tab.appendChild(spinner);
    }

    if (multiple) {
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'session-tab-close';
      closeBtn.innerHTML = icon('close');
      closeBtn.title = 'Close tab';
      // "✕" alone reads as an unlabelled glyph; naming the chat says which one
      // is about to close, which matters when several are open.
      closeBtn.setAttribute('aria-label', 'Close chat ' + s.name);
      // Deliberately left in the tab sequence. Taking it out would cut the strip
      // to a single stop, which is tidier, but closing a chat by keyboard would
      // then depend on knowing that Delete does it — and anyone who did not know
      // would simply lose the ability. Delete is added below as the faster path,
      // not as a replacement for a control you can find by pressing Tab.
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation(); // must not also trigger the tab's own switch-click
        vscode.postMessage({ type: 'closeSessionTab', sessionId: s.id });
      });
      tab.appendChild(closeBtn);
    }
    sessionTabsEl.appendChild(tab);
  }

  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'session-tab-add';
  addBtn.title = 'Start a new chat in this project';
  // "+" is not a name. The title carries it visually; aria-label carries it to
  // anything that does not surface a tooltip.
  addBtn.setAttribute('aria-label', 'Start a new chat in this project');
  addBtn.textContent = '+';
  addBtn.addEventListener('click', () => vscode.postMessage({ type: 'newSessionTab' }));
  sessionTabsEl.appendChild(addBtn);
}

// Single funnel for "the active tab changed" — every site that mutates
// activeSessionId calls this instead of setting the variable directly, so
// the accompanying side effects (soft-clearing the old tab's display,
// syncing busy state) can't be applied inconsistently between call sites
// the way three independent copies of "set it, then remember to also do X
// and Y" otherwise drift. `busy` is deliberately optional, not defaulted —
// whether a caller has a real busy value to sync (and whether it should)
// genuinely differs per site (see switchToSessionTab's own comment on why
// double-firing setBusy from two different paths is itself a bug to avoid),
// so omitting it is a real, intentional per-caller choice, not an oversight.
function adoptActiveSession(id, { busy } = {}) {
  activeSessionId = id;
  resetThreadDisplay();
  if (busy !== undefined) setBusy(busy);
}

// Switches the displayed tab. Adopts the target session id IMMEDIATELY, before
// the extension even responds — any message still in flight tagged with the
// OLD session is then correctly treated as background from this instant on
// (see the multi-session gate at the top of the message listener). Soft-clears
// the visible thread since the incoming sessionLoaded/restore for the new tab
// is about to fully repopulate it — this just avoids a flash of the old tab's
// content in between. Busy state is synced from the tab strip's OWN data
// (already known, from the last sessionList) right here, rather than waiting
// for a fresh sessionList to arrive — the sessionList handler only re-syncs
// busy state when the active id changes WITHOUT this function having run
// (e.g. the tab you were viewing got closed out from under you), so relying
// on it here too would double-fire setBusy on every ordinary click.
function switchToSessionTab(sessionId) {
  if (!sessionId || sessionId === activeSessionId) return;
  const target = lastSessionSummaries.find(s => s.id === sessionId);
  adoptActiveSession(sessionId, { busy: Boolean(target?.busy) });
  vscode.postMessage({ type: 'switchSessionTab', sessionId });
}

// Streaming render state. Formatted markdown is rendered live, but the parse +
// DOM write is throttled to at most once per MD_RENDER_THROTTLE_MS regardless
// of how many chunks arrive in between — a growing response otherwise means
// the plan-card check and full markdown re-parse both re-run on EVERY token,
// which gets slower as the response grows (O(n) work times up to hundreds of
// chunks). A 150ms cap bounds the total work to a small, constant number of
// re-parses per second no matter how fast the provider streams, while still
// looking live to a human reader.
let _mdRenderTimer = null;
let _lastMdRenderAt = 0;
let _mdRenderCost = 0;      // ms the last live render actually took
let _streamPre = null;      // cheap plain-text element used past the size ceiling
let _perfWarned = false;    // slow-render reported once per turn, not per tick
let _segmentStart = 0;      // index in activeAssistantContent where this bubble starts
let _needNewBubble = false; // tool activity happened — next text opens a new bubble
let _primaryBubble = null;  // first bubble of the turn; carries rawMd for the copy button
const MD_RENDER_THROTTLE_MS = 150;
const MD_RENDER_MAX_MS = 2000;
// Past this much accumulated text, a full re-parse costs more than live
// formatting is worth: rendering ~60 KB of reply produces ~130 KB of HTML, and
// re-parsing/re-laying-out that several times a second is what locked the panel
// up. Beyond the ceiling we stream plain text (cheap, no HTML parse, no layout
// thrash) and the complete markdown render still happens once at the end.
const LIVE_MD_MAX_CHARS = 20000;

// The throttle adapts to what rendering actually costs on THIS machine and at
// THIS reply length, so the render loop can never occupy more than ~25% of the
// time. A fixed 150ms interval was fine early in a reply and hopeless later,
// when a single render exceeded the interval and renders queued back-to-back.
function nextRenderDelay() {
  return Math.min(MD_RENDER_MAX_MS, Math.max(MD_RENDER_THROTTLE_MS, _mdRenderCost * 4));
}

// An assistant turn interleaves prose and tool activity, but every bubble and
// every activity log is appended to the same message — so all text collected in
// ONE bubble that sits above ALL the tool cards. A turn that said "I'll read the
// file", ran twenty tools, then wrote its summary rendered as: intro, summary,
// then the work that happened between them. Read top-to-bottom the summary looked
// missing entirely, because nothing follows the tool activity.
//
// Fix: when tool activity begins after the model has already written something,
// seal that bubble. The next text starts a fresh bubble, which lands after the
// activity log — so the transcript reads in the order things actually happened.
// True when `text` ends inside an unterminated ``` block. Fence markers only
// count at the start of a line, matching the parser in renderMarkdown, so a
// stray triple-backtick mid-line can't throw the count off.
function hasOpenCodeFence(text) {
  const fences = String(text).match(/(?:^|\n)`{3,8}/g);
  return fences ? fences.length % 2 === 1 : false;
}

function sealCurrentBubble() {
  if (!activeAssistantBubble || _needNewBubble) return;
  // Never split a bubble in the middle of a code block. Sealing here starts a
  // new bubble for whatever comes next, which cuts the fence in half: the
  // sealed half holds an opening ``` with no close, the next half a closing
  // ``` with no open, and NEITHER parses — so both render as paragraphs, with
  // the fences shown literally, indentation collapsed, and inline markdown
  // chewing through the code (re_match_alternation coming out as
  // re<em>match</em>alternation). A tool call mid-block is enough to trigger it.
  //
  // The cost of waiting is that a card raised while the block is still open
  // lands after the bubble rather than inside the flow, so text that follows
  // sits above it. That is a far smaller problem than unreadable code, and it
  // resolves itself as soon as the block closes.
  if (hasOpenCodeFence(activeAssistantContent.slice(_segmentStart))) return;
  const segment = activeAssistantContent.slice(_segmentStart);
  if (segment.trim()) {
    const html = renderMarkdown(segment);
    activeAssistantBubble.innerHTML = html;
    if (html) attachCodeBlockActions(activeAssistantBubble);
  }
  // Marked even when this bubble is still EMPTY. Whatever the caller is about
  // to append lands after it, so text arriving later has to start a new bubble
  // BELOW that — otherwise it flows back into this one, which sits above, and
  // a turn whose very first action was a tool call renders its explanation
  // above the work it is explaining. Returning early on an empty segment (the
  // previous behaviour) is exactly how that happened. A leftover empty bubble
  // is invisible: see `.message-bubble:empty` in styles.css.
  _needNewBubble = true;
  _streamPre = null;
}

// Native extended thinking — the model's reasoning, streamed from the provider
// (Claude/Gemini/Ollama). It lives in its OWN element, a sibling of the answer
// bubble, because the bubble's innerHTML is rebuilt on every streaming tick and
// would wipe anything kept inside it. Collapsed by default — it is there to open
// when you want it, not to bury the answer under a wall of reasoning.
function appendThinking(text) {
  if (!text) return;
  if (!activeAssistantMessage) {
    activeAssistantMessage = addMessage('assistant', '');
    activeAssistantBubble = activeAssistantMessage.querySelector('.message-bubble');
    _primaryBubble = activeAssistantBubble;
  }
  // One block per stretch of reasoning. If anything has been drawn since this
  // block — a tool row, a diff, prose — the model has moved on, and this is a
  // new round of thinking: close the old block where it stands and start
  // another below what came between. It used to be one block for the whole
  // turn, pinned at the top, so the reasoning behind the last edit of a long
  // turn sat with the first, a long scroll above the work it explained.
  //
  // "Drawn" means something you can see. Text that renders to nothing - a
  // tool call the model printed as JSON, which is hidden - still opens an
  // answer bubble, empty and invisible, after this block; counting that as
  // activity started a new Thinking block on every round, and a long turn
  // became a column of Thinking blocks with nothing between them. With only
  // blanks after it, the block continues: moved below them so it stays last,
  // with the next answer text opening its own bubble below it.
  if (activeThinkingEl && activeAssistantMessage.lastElementChild !== activeThinkingEl) {
    if (onlyBlankAfter(activeThinkingEl)) {
      activeAssistantMessage.appendChild(activeThinkingEl);
      _needNewBubble = true;
      _streamPre = null;
      if (activeThinkingContentEl?.textContent) activeThinkingContentEl.textContent += '\n\n';
    } else {
      finalizeThinking();
    }
  }
  if (!activeThinkingEl) {
    // The activity log already shows a spinning "Thinking" placeholder for every
    // turn. Once real reasoning arrives, THIS card owns that indicator — so drop
    // the placeholder rather than showing two "thinking"s at once.
    const log = currentActivityLog();
    if (log) {
      log.querySelector('.thinking-row')?.remove();
      if (!log.children.length) removeCurrentActivityLog();
    }
    const details = document.createElement('details');
    details.className = 'think-block think-live';
    const summary = document.createElement('summary');
    summary.className = 'think-summary';
    // The same spinning ship's wheel the activity log uses — one thinking
    // indicator, not a second mind/brain glyph beside it. It stops spinning
    // when the turn ends (see .think-live in styles.css).
    summary.innerHTML = WHEEL_SVG + '<span class="think-label">Thinking…</span><span class="think-toggle-hint">(click to expand)</span>';
    const content = document.createElement('pre');
    content.className = 'think-content';
    // Click anywhere in the reasoning to fold the card back up — no hunting for a
    // button or scrolling back to the header. Skipped when the click finished a
    // text selection, so you can still highlight and copy the reasoning out.
    content.addEventListener('click', () => {
      const sel = typeof window.getSelection === 'function' ? window.getSelection() : null;
      if (sel && !sel.isCollapsed) return; // a drag-select, not a fold
      details.open = false;
    });
    // The hint says what a click does AND which way — expand when closed, fold
    // when open — so the whole-card fold is discoverable, not a secret.
    details.addEventListener('toggle', () => {
      const hint = summary.querySelector('.think-toggle-hint');
      if (hint) hint.textContent = details.open ? '(click the text to fold)' : '(click to expand)';
    });
    details.appendChild(summary);
    details.appendChild(content);
    // Where it happened: after everything drawn so far, with the bubble before
    // it sealed so the answer that follows opens below it, and the next tool
    // activity starting a fresh log below it too — the same placement every
    // other card in a turn gets (appendTurnCard).
    appendTurnCard(details);
    activeThinkingEl = details;
    activeThinkingContentEl = content;
  }
  activeThinkingContentEl.textContent += text;
  scrollToBottom();
}

// True when nothing visible follows `el` in its message: only answer bubbles
// that rendered to nothing and activity logs holding no tool rows. See
// appendThinking for why invisible elements must not split a Thinking block.
function onlyBlankAfter(el) {
  for (let n = el.nextElementSibling; n; n = n.nextElementSibling) {
    if (n.classList.contains('message-bubble')) {
      if (n.textContent.trim() || n.querySelector('img, pre, table, .code-block')) return false;
    } else if (n.classList.contains('activity-log')) {
      if (n.querySelector('.activity-row:not(.thinking-row)')) return false;
    } else {
      return false;
    }
  }
  return true;
}

// This stretch of reasoning is done: stop the live pulse and settle the label.
// Called when a new stretch begins after other activity (see appendThinking)
// and when the turn ends. A block that never got content is dropped.
function finalizeThinking() {
  if (!activeThinkingEl) return;
  if (!activeThinkingContentEl || !activeThinkingContentEl.textContent.trim()) {
    activeThinkingEl.remove();
  } else {
    activeThinkingEl.classList.remove('think-live');
    const label = activeThinkingEl.querySelector('.think-label');
    if (label) label.textContent = 'Thinking';
  }
  activeThinkingEl = null;
  activeThinkingContentEl = null;
}

function appendAssistantText(text) {
  if (!activeAssistantMessage) {
    activeAssistantMessage = addMessage('assistant', '');
    activeAssistantBubble = activeAssistantMessage.querySelector('.message-bubble');
    _primaryBubble = activeAssistantBubble;
    activeAssistantContent = '';
    _segmentStart = 0;
    _needNewBubble = false;
    _lastMdRenderAt = 0;
    _mdRenderCost = 0;
    _streamPre = null;
    _perfWarned = false;
  }

  // First text after tool activity — open a new bubble below it.
  if (_needNewBubble && text.trim()) {
    const b = document.createElement('div');
    b.className = 'message-bubble';
    activeAssistantMessage.appendChild(b);
    activeAssistantBubble = b;
    _segmentStart = activeAssistantContent.length;   // before this text is added
    _needNewBubble = false;
    _streamPre = null;
    // If MORE tool activity starts after this, it needs a fresh log of its
    // own (positioned after THIS bubble) rather than resuming the old one —
    // see getOrCreateActivityLog/allActivityLogEls.
    _needNewActivityLog = true;
  }

  activeAssistantContent += text;

  const now = Date.now();
  const wait = nextRenderDelay();
  if (now - _lastMdRenderAt >= wait) {
    if (_mdRenderTimer) { clearTimeout(_mdRenderTimer); _mdRenderTimer = null; }
    renderStreamingContent();
  } else if (!_mdRenderTimer) {
    _mdRenderTimer = setTimeout(() => { _mdRenderTimer = null; renderStreamingContent(); }, wait - (now - _lastMdRenderAt));
  }
}

// True only while renderHistory is rebuilding a saved chat. A restore drives
// the streaming path on purpose (see renderAssistantTurn) but nothing is
// actually streaming: the intermediate render is wasted work, the plan card
// belongs to the turn that was live when it was parsed, and the slow-render
// warning would fire once per restored turn on a chat that is merely long.
let _restoring = false;

function renderStreamingContent() {
  const _renderStart = Date.now();
  _lastMdRenderAt = _renderStart;
  if (!activeAssistantBubble || _restoring) return;
  maybeBuildPlanCard();

  // NEVER show raw <think> reasoning while streaming: drop closed blocks and,
  // if a block is still open, hide its contents behind a live indicator.
  // The final render collapses finished reasoning into the 💭 dropdown.
  // Only this bubble's slice — text written before the last tool run already
  // lives in its own sealed bubble above the activity log.
  let display = activeAssistantContent.slice(_segmentStart)
    .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '');
  let thinkingLive = false;
  const openIdx = display.search(/<think(?:ing)?>/i);
  if (openIdx !== -1) {
    display = display.slice(0, openIdx);
    thinkingLive = true;
    if (statusText) statusText.textContent = 'Reasoning…';
  } else if (statusText && statusText.textContent === 'Reasoning…') {
    // Thinking closed and the answer is streaming — don't leave the stale label up.
    statusText.textContent = 'Working…';
  }
  display = display.trim();

  // A response that's a raw tool-call JSON (small models that print the call as
  // text) is executed by the agent, not shown — suppress it while streaming too so
  // it doesn't flash as a JSON block before the tool card replaces it.
  if (/^\{\s*"(?:name|tool|function)"\s*:/.test(display)) {
    if (statusText) statusText.textContent = 'Working…';
    return;
  }

  // Models emit stray newline-only chunks between tool calls — don't render
  // anything for pure whitespace or it grows into a tall blank block in the chat.
  if (!display && !thinkingLive) return;

  if (display.length > LIVE_MD_MAX_CHARS) {
    // Long reply: stream as plain text. One text-node write, no HTML parse and
    // no layout of a large tree, so cost stays flat however long the reply gets.
    // flushAssistantText still renders the full markdown when the turn ends.
    if (!_streamPre || _streamPre.parentNode !== activeAssistantBubble) {
      activeAssistantBubble.innerHTML = '';
      _streamPre = document.createElement('pre');
      _streamPre.className = 'streaming-pre';
      activeAssistantBubble.appendChild(_streamPre);
    }
    // Plain text by design — this is the raw-stream view, so the reasoning note
    // is the word alone rather than an icon it has no way to render.
    _streamPre.textContent = display + (thinkingLive ? '\n\nReasoning…' : '');
  } else {
    // Formatted markdown, live — an in-progress fenced code block simply falls
    // back to plain text until its closing fence arrives, then reformats.
    _streamPre = null;
    activeAssistantBubble.innerHTML = renderMarkdown(display) + (thinkingLive ? `<div class="think-streaming">${icon('reasoning')} Reasoning…</div>` : '');
    // renderMarkdown emits Copy/Apply buttons on every completed code block. This
    // used to run only on the final flush, so mid-stream those buttons rendered
    // with no listeners attached — clicking Apply did nothing at all. The DOM is
    // rebuilt each tick, so the dataset.bound guard inside is re-evaluated fresh.
    attachCodeBlockActions(activeAssistantBubble);
  }

  // Feeds the adaptive throttle: if this render was expensive, the next one is
  // scheduled proportionally further out instead of piling up behind it.
  _mdRenderCost = Date.now() - _renderStart;

  // A stalled webview logs nothing to the extension host, so report slow renders
  // upward — they show up in the Navy Coder output channel, where they can
  // actually be found. Reported once per turn so a slow machine can't spam it.
  if (_mdRenderCost > 250 && !_perfWarned) {
    _perfWarned = true;
    vscode.postMessage({
      type: 'perfWarning',
      ms: _mdRenderCost,
      chars: activeAssistantContent.length,
      mode: display.length > LIVE_MD_MAX_CHARS ? 'plain-text' : 'markdown',
    });
  }

  // rAF-batched — at most one scroll write per painted frame.
  scrollToBottom();
}

function flushAssistantText() {
  if (_mdRenderTimer) { clearTimeout(_mdRenderTimer); _mdRenderTimer = null; }
  // Reset the throttle window here, not just when appendAssistantText lazily
  // creates a new message — the 'start' handler pre-creates activeAssistantMessage
  // directly (and calls flushAssistantText first), so without this the first
  // chunk of a brand-new response could inherit a very recent timestamp from the
  // PREVIOUS response and get needlessly delayed instead of painting immediately.
  _lastMdRenderAt = 0;
  _mdRenderCost = 0;
  _streamPre = null;   // the bubble is about to be replaced by the final render

  if (!activeAssistantBubble || !activeAssistantContent) return;
  // The copy button lives on the FIRST bubble and must yield the whole reply,
  // even when it was split across several bubbles by tool activity.
  (_primaryBubble || activeAssistantBubble).dataset.rawMd = activeAssistantContent;
  if (activeAssistantMessage) activeAssistantMessage.dataset.rawMd = activeAssistantContent;
  // Final render of THIS bubble's slice — earlier segments were already given
  // their final render when they were sealed. Always assign, even when empty, so
  // a stale streaming <pre> never lingers as a tall blank block in the chat.
  const rendered = renderMarkdown(activeAssistantContent.slice(_segmentStart));
  activeAssistantBubble.innerHTML = rendered;
  if (rendered) attachCodeBlockActions(activeAssistantBubble);
  scrollToBottom();
}

function addSystemMessage(text) {
  const el = document.createElement('div');
  el.className = 'system-notice';
  el.textContent = text;
  messagesEl.appendChild(el);
  scrollToBottom();
}

// The marker left where the condensed turns used to be. The summary is what Navy
// carries forward from here, so it is shown - collapsed, but there to check -
// instead of asking anyone to trust a digest they cannot see.
// "128k", "9.4k", "812": an estimate, so no false precision.
function shortTokens(n) {
  const v = Number(n) || 0;
  if (v >= 100000) return Math.round(v / 1000) + 'k';
  if (v >= 1000) return (Math.round(v / 100) / 10) + 'k';
  return String(Math.round(v));
}

function buildAutoCompactNote(m) {
  const el = document.createElement('details');
  el.className = 'compact-notice compact-auto';
  const head = document.createElement('summary');
  const steps = Number(m.steps) || 0;
  head.textContent = `Context auto-compacted — ${steps} earlier step${steps === 1 ? '' : 's'} summarised`
    + ` (~${shortTokens(m.before)} → ~${shortTokens(m.after)} tokens)`;
  el.appendChild(head);
  const body = document.createElement('div');
  body.className = 'compact-notice-body';
  body.textContent = (m.mechanical ? 'The summary could not be written, so Navy kept one line per step:\n\n' : '') + String(m.summary || '');
  el.appendChild(body);
  return el;
}

function addCompactNotice(count, summary) {
  const el = document.createElement('details');
  el.className = 'compact-notice';
  const head = document.createElement('summary');
  // count is null for the notice redrawn when a chat is reopened: the digest
  // is kept, but how many messages went into it is not.
  head.textContent = count == null
    ? 'Earlier messages were condensed into a summary'
    : `Context compacted — ${count} earlier message${count === 1 ? '' : 's'} condensed into a summary`;
  el.appendChild(head);
  if (summary) {
    const body = document.createElement('div');
    body.className = 'compact-notice-body';
    body.textContent = summary;
    el.appendChild(body);
  }
  // Above the first kept message - where the condensed ones were - or at the end
  // if nothing was kept at all.
  messagesEl.insertBefore(el, messagesEl.querySelector('article.message'));
}

// Renders the running session-cumulative token count (and $ cost estimate,
// when the model/provider is recognized) into the token counter — shared by
// the 'tokenCount' (live, during a turn) and 'sessionLoaded' (restoring a
// chat or switching tabs) handlers so both paths render identically.
// estimatedCost is null when the model isn't in Navy's pricing table (never
// shown as $0 — that would misreport an unknown cost as a known free one);
// costKnown is false when SOME but not all of the session's turns priced
// successfully, so the total is a floor, not the full picture.
// Context windows are quoted in two different conventions: binary for local
// models (131,072 is universally written "128k") and decimal for hosted APIs
// (Claude's 200,000 is written "200k", not "195k"). A round DECIMAL value is
// the reliable signal, so it's tested first — testing divisibility by 1024
// first gets 128,000 wrong, since that is exactly 125 × 1024 and would print
// as "125k" despite being quoted everywhere as 128K.
function formatContextWindow(n) {
  if (n >= 1000000) {
    return (n % 1000000 === 0 ? n / 1000000 : +(n / 1048576).toFixed(1)) + 'M ctx';
  }
  return (n % 1000 === 0 ? n / 1000 : Math.round(n / 1024)) + 'k ctx';
}

// Rebuilds the context-window picker for whichever model is now active. The
// options come from the extension (derived from what that model actually
// reports), never from a list hardcoded here — an 8k model must not be offered
// 128k, and a 1M model must not be capped at whatever a frontend constant
// happened to stop at.
//
// The first entry is "Max", value 0, which is deliberately NOT the same as
// picking the maximum explicitly: 0 means "track the model", so switching
// models moves with it, whereas an explicit size stays put until changed.
function renderContextWindowSelect(info) {
  if (!contextSelect) return;
  if (!info.max) {
    // Unknown for this model — hide rather than offer sizes that may not exist.
    contextSelect.innerHTML = '';
    contextSelect.style.display = 'none';
    return;
  }
  contextSelect.style.display = '';
  contextSelect.innerHTML = '';

  const maxOption = document.createElement('option');
  maxOption.value = '0';
  maxOption.textContent = 'Max · ' + formatContextWindow(info.max);
  contextSelect.appendChild(maxOption);

  for (const size of info.options || []) {
    if (size >= info.max) continue; // already covered by "Max" above
    const option = document.createElement('option');
    option.value = String(size);
    option.textContent = formatContextWindow(size);
    contextSelect.appendChild(option);
  }

  // `current` equals max both when "Max" is selected and when the largest size
  // was picked explicitly — so the stored preference decides which is shown,
  // not the resolved number.
  contextSelect.value = (info.current && info.current < info.max) ? String(info.current) : '0';

  contextSelect.title = 'Context window: ' + info.current.toLocaleString() + ' tokens'
    + (info.live
      ? '\nMaximum reported by the provider for this model.'
      : '\nMaximum is approximate — this provider does not report it, so it comes from Navy\'s known-model list.')
    + (info.adjustable
      ? '\nSent to Ollama as num_ctx — a smaller window reserves less memory.'
      : '\nFixed by the provider; a smaller value here only makes Navy treat the chat as full sooner.');
}

function renderTokenCounter(sessionTotal, sessionPrompt, sessionCompletion, estimatedCost, costKnown) {
  if (!tokenCounterEl) return;
  if (!sessionTotal) {
    tokenCounterEl.textContent = '';
    tokenCounterEl.classList.remove('visible');
    return;
  }
  let text = sessionTotal.toLocaleString() + ' tok';
  let title = `Session total: ${(sessionPrompt || 0).toLocaleString()} prompt + ${(sessionCompletion || 0).toLocaleString()} completion tokens`;
  if (typeof estimatedCost === 'number') {
    const shown = estimatedCost > 0 && estimatedCost < 0.01 ? estimatedCost.toFixed(4) : estimatedCost.toFixed(2);
    text += ' · ≈$' + shown + (costKnown ? '' : '+');
    title += `\nEstimated cost: ≈$${estimatedCost.toFixed(4)}`
      + (costKnown ? '' : ' or more — part of this session used a model with no known pricing')
      + '\nBased on published list pricing, not a live rate — verify against your provider for exact billing.';
  } else {
    title += '\nCost estimate unavailable for this model.';
  }
  tokenCounterEl.textContent = text;
  tokenCounterEl.title = title;
  tokenCounterEl.classList.add('visible');
}

function updateMemoryBadge(memoryContent) {
  if (!memoryCount || !memoryButton) return;
  // Count non-header, non-empty bullet lines.
  const count = memoryContent
    .split('\n')
    .filter(l => l.trim().startsWith('-')).length;
  if (count > 0) {
    memoryCount.textContent = count;
    memoryCount.style.display = 'inline';
    memoryButton.classList.add('has-memory');
  } else {
    memoryCount.style.display = 'none';
    memoryButton.classList.remove('has-memory');
  }
}

function updateMemoryPanel(mem) {
  if (!memoryContent) return;
  if (!mem || !mem.trim() || mem.trim() === '# Navy Project Memory') {
    memoryContent.innerHTML = '<span class="memory-empty">No memories yet. Navy will remember facts about this project as you work.</span>';
    return;
  }
  // Render memory as markdown inside the panel.
  memoryContent.innerHTML = renderBlockMarkdown(mem);
}

// rAF-batched scroll pinning: at most one scroll write per frame, synced to paint,
// so streaming chunks and card insertions never cause competing scroll jumps.
let _scrollPending = false;
// The arrows are refreshed at most once a frame. updateChatNav measures the
// scrollbar and the messages, which makes the browser lay out the whole chat,
// and scrollToBottom runs for every card drawn - so reopening a long chat laid
// it out again for each of its hundreds of cards: measured at 9.5 of the 11.8
// seconds a 30-turn chat took to reopen. Batched, it is laid out once.
let _chatNavPending = false;
function scheduleChatNav() {
  if (_chatNavPending) return;
  _chatNavPending = true;
  requestAnimationFrame(() => { _chatNavPending = false; updateChatNav(); });
}

function scrollToBottom() {
  // Every site that appends content calls this, so it is also the one place
  // that reliably knows something arrived — including while the reader is away.
  // A new message can turn a one-message chat into a navigable one, and can
  // re-enable Next for someone sitting on what used to be the last message, so
  // the arrows are refreshed here rather than inside the scrolled-away branch.
  scheduleChatNav();
  if (userScrolledUp) { noteContentWhileAway(); return; }
  if (_scrollPending) return;
  _scrollPending = true;
  requestAnimationFrame(() => {
    _scrollPending = false;
    if (!userScrolledUp) messagesEl.scrollTop = messagesEl.scrollHeight;
  });
}

function attachCodeBlockActions(container) {
  const blocks = container.querySelectorAll('.code-block');
  for (const block of blocks) {
    if (block.dataset.bound) {
      continue;
    }
    block.dataset.bound = 'true';

    const copyButton = block.querySelector('.copy-button');
    const applyButton = block.querySelector('.apply-button');
    const code = block.querySelector('pre code');
    const pathEl = block.querySelector('.code-path');
    const text = code ? code.textContent : '';
    const path = pathEl ? pathEl.dataset.path : '';

    copyButton?.addEventListener('click', () => {
      if (!text) return;
      vscode.postMessage({ type: 'copy', text });
      copyButton.textContent = 'Copied';
      setTimeout(() => {
        copyButton.textContent = 'Copy';
      }, 1500);
    });

    applyButton?.addEventListener('click', () => {
      if (!text) return;
      applyButton.textContent = '...';
      applyButton.disabled = true;
      vscode.postMessage({ type: 'applyCode', text, path });
    });
  }
}

// ─── Markdown renderer ────────────────────────────────────────────────────────

// True when a string is a tool call the model printed as raw JSON instead of
// using the tool API (common with small local models). Such text is executed by
// the agent, never meant for the user — so it must not render as a chat bubble.
function isToolCallJson(s) {
  const t = (s || '').trim();
  if (t[0] !== '{' || t[t.length - 1] !== '}') return false;
  try {
    const o = JSON.parse(t);
    const name = o.name || o.tool || o.function;
    const args = o.arguments ?? o.parameters ?? o.args ?? o.input;
    return typeof name === 'string' && args !== undefined && typeof args === 'object';
  } catch { return false; }
}

// Remove every top-level tool-call JSON object from text, including several
// concatenated back-to-back ({...}{...}{...}) — small models emit tool calls
// this way and they must never render (the agent executes them). Brace-matched
// so strings containing braces don't confuse it.
function stripToolCallJson(text) {
  let out = '', i = 0;
  const n = text.length;
  while (i < n) {
    if (text[i] === '{') {
      let depth = 0, inStr = false, esc = false, end = -1;
      for (let j = i; j < n; j++) {
        const c = text[j];
        if (esc) { esc = false; continue; }
        if (c === '\\') { esc = true; continue; }
        if (c === '"') { inStr = !inStr; continue; }
        if (inStr) continue;
        if (c === '{') depth++;
        else if (c === '}') { depth--; if (depth === 0) { end = j + 1; break; } }
      }
      if (end !== -1) {
        const obj = text.slice(i, end);
        if (isToolCallJson(obj)) { i = end; continue; } // drop this tool call
        out += obj; i = end; continue;
      }
    }
    out += text[i++];
  }
  return out;
}

function renderMarkdown(text) {
  // Normalize line endings first — models on some backends emit \r\n.
  let cleaned = text
    .replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    .replace(/<tool\s+name="[^"]*"[^>]*>[\s\S]*?(?:<\/tool\s*>|<\|tool_call_end\|>)/g, '')
    .replace(/<\|tool_calls_section_(?:start|end)\|>/g, '')
    .trim();

  // Strip tool-call JSON small models print as text — one object, or several
  // concatenated ({...}{...}{...}). If nothing but tool calls remains, render
  // nothing (the tool activity card is the real feedback).
  cleaned = stripToolCallJson(cleaned).trim();
  if (!cleaned) return '';
  // Fenced tool-call JSON inside other text → drop just that block.
  cleaned = cleaned.replace(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/g, (m, body) => isToolCallJson(body) ? '' : m).trim();

  // Extract <think>…</think> blocks (DeepSeek-R1, Qwen3, etc.) and render as collapsible.
  let thinkingHtml = '';
  cleaned = cleaned.replace(/<think(?:ing)?>([\s\S]*?)<\/think(?:ing)?>/gi, (_, inner) => {
    const safe = inner.trim().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    thinkingHtml += `<details class="think-block"><summary class="think-summary">${icon('reasoning')} Reasoning <span class="think-toggle-hint">(click to expand)</span></summary><pre class="think-content">${safe}</pre></details>`;
    return '';
  });
  // Handle an unclosed <think> tag still streaming — show a live indicator.
  if (/^<think(?:ing)?>/i.test(cleaned.trim())) {
    return `<div class="think-streaming">${icon('reasoning')} Reasoning…</div>`;
  }
  // Strip orphan think tags (closing tag with no opening, or vice versa) — some
  // models emit malformed tags that would otherwise leak into the chat as literal text.
  cleaned = cleaned.replace(/<\/?think(?:ing)?>/gi, '');
  cleaned = cleaned.trim();

  // Split on fenced code blocks first so block-markdown never touches code content.
  // Relaxed: handles [\w.+-] language names, optional trailing text on fence line,
  // optional trailing whitespace before closing fence.
  const segments = [];
  // The fence length is bounded on purpose. `{3,}` combined with the \1
  // backreference backtracks quadratically over a long run of backticks —
  // measured at 14.5 SECONDS of frozen renderer for a 160k-backtick run, and
  // this regex runs on every render of every reply. Real fences are 3 or 4
  // backticks; capping at 8 keeps every legitimate form parsing identically
  // while making the pathological case constant-time.
  //
  // The opening fence may be indented, and that indentation is captured so it
  // can be stripped back off the content. This used to demand the fence sit hard
  // against the left margin, so a single leading space stopped it being a code
  // block at all — and a block written inside a list item is ALWAYS indented, to
  // the list's content column. The most ordinary shape there is,
  //
  //     2. Run:
  //
  //        ```cmd
  //        call build.bat
  //        ```
  //
  // therefore rendered as a paragraph with the fences shown literally. It looked
  // flush-left in the panel only because HTML collapses leading whitespace, which
  // is what made it read as "code fences are broken" rather than "indented ones
  // are". The closing fence gets its own [ \t]* because it need not match the
  // opening indent.
  const codeRe = /(?:^|\n)([ \t]*)(`{3,8})([\w.+\-]*)(?::([^\s\n]+))?[^\n]*\n([\s\S]*?)\n[ \t]*\2[ \t]*(?=$|\n)/g;
  let pos = 0;
  let m;
  while ((m = codeRe.exec(cleaned)) !== null) {
    const textBefore = cleaned.slice(pos, m.index);
    if (textBefore) segments.push({ type: 'text', content: textBefore });
    segments.push({
      type: 'code',
      language: m[3] || '',
      path: m[4] || '',
      code: stripIndent(m[5], m[1]),
    });
    pos = codeRe.lastIndex;
  }
  if (pos < cleaned.length) segments.push({ type: 'text', content: cleaned.slice(pos) });

  const body = segments.map(seg =>
    seg.type === 'code'
      ? renderCodeBlock(seg.language, seg.path, seg.code)
      : renderBlockMarkdown(seg.content)
  ).join('');
  return thinkingHtml + body;
}

// Removes the opening fence's indentation from each line of its content, so a
// block written inside a list item does not arrive with the list's indentation
// baked into the code. A line indented less than the fence loses only what it
// has; a line indented MORE keeps the remainder, which is what preserves the
// shape of already-indented code inside the block.
function stripIndent(code, indent) {
  if (!indent) return code;
  const width = indent.length;
  return code.split('\n').map((line) => {
    let i = 0;
    while (i < width && (line[i] === ' ' || line[i] === '\t')) i++;
    return line.slice(i);
  }).join('\n');
}

// Render block-level constructs (headings, lists, blockquotes, tables, paragraphs).
function renderBlockMarkdown(text) {
  const lines = text.split('\n');
  const out = [];
  let i = 0;
  let seenAt = -1;

  while (i < lines.length) {
    // Unconditional progress guard. Every branch below is *supposed* to advance
    // `i`, but this loop runs on partial, model-generated text on every render,
    // so a branch that declines a line it was expected to claim costs the user
    // the whole panel — permanently. Rather than trusting each branch to be
    // exhaustive, notice when a line has already been offered around once and
    // force it out as a paragraph. Worst case a future bug mis-renders one
    // line; it can no longer hang the renderer.
    if (i === seenAt) {
      out.push(`<p>${renderInline(lines[i])}</p>`);
      i++;
      continue;
    }
    seenAt = i;

    const line = lines[i];
    const trimmed = line.trim();

    // — blank line —
    if (trimmed === '') { i++; continue; }

    // — ATX heading (#…######) —
    const hm = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (hm) {
      const lvl = hm[1].length;
      out.push(`<h${lvl}>${renderInline(hm[2])}</h${lvl}>`);
      i++; continue;
    }

    // — horizontal rule: skip silently — models emit --- as filler separators that
    //   clutter narrow panels without adding value.
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      i++; continue;
    }

    // — blockquote —
    if (trimmed.startsWith('>')) {
      const qLines = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        qLines.push(lines[i].replace(/^>\s?/, ''));
        i++;
      }
      out.push(`<blockquote>${renderBlockMarkdown(qLines.join('\n'))}</blockquote>`);
      continue;
    }

    // — unordered or ordered list (supports nesting and loose lists) —
    if (/^[-*+]\s/.test(trimmed) || /^\d+\.\s/.test(trimmed)) {
      const indent = line.length - line.trimStart().length;
      const [html, nextI] = renderList(lines, i, indent);
      out.push(html);
      i = nextI;
      continue;
    }

    // — GFM table (row | separator | rows…) —
    if (line.includes('|') && i + 1 < lines.length && /^\|?[\s:-]+\|/.test(lines[i + 1])) {
      const tLines = [];
      while (i < lines.length && lines[i].includes('|')) { tLines.push(lines[i]); i++; }
      out.push(renderTable(tLines));
      continue;
    }

    // — paragraph: gather consecutive "plain" lines —
    // The first line is consumed unconditionally, and that is load-bearing.
    // Every branch above has already declined this line, so if the loop
    // conditions below could reject it too, `i` would never advance and this
    // while-loop would spin on the same line forever — freezing the entire
    // panel with no error, no log, and no way out but killing the window.
    //
    // It was reachable, and common: the loop rejects any line starting with
    // `|`, while the table branch only claims one whose NEXT line is a
    // separator row. A table header is therefore fatal for as long as it is the
    // last line received — which is precisely what every streamed markdown
    // table looks like in the gap before its `|---|---|` arrives. Whether a
    // render tick landed in that gap decided whether Navy froze, which is why
    // it looked random.
    const pLines = [lines[i++]];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^#{1,6}\s/.test(lines[i].trim()) &&
      !/^[-*+]\s/.test(lines[i].trim()) &&
      !/^\d+\.\s/.test(lines[i].trim()) &&
      !lines[i].trim().startsWith('>') &&
      !/^(?:-{3,}|\*{3,}|_{3,})$/.test(lines[i].trim()) &&
      // Stop before table lines (pipe-starting) so they reach the table renderer.
      !/^\|/.test(lines[i].trim()) &&
      !(i + 1 < lines.length && /^\|?[\s:-]+\|/.test(lines[i + 1]))
    ) {
      pLines.push(lines[i]);
      i++;
    }
    if (pLines.length) {
      // Double-space line-ending → <br>; single newline within paragraph → <br>
      const inner = pLines.map(l => renderInline(l)).join('<br>');
      out.push(`<p>${inner}</p>`);
    }
  }

  return out.join('\n');
}

// Splits one table row into cells, honouring the two GFM escapes a naive
// `split('|')` ignored: a backslash-escaped pipe (`\|`) is a LITERAL pipe in the
// cell, and a pipe inside an inline-code span (`` `a|b` ``) is not a delimiter
// either. Missing both is what shattered a cell like `>=22 | ^2` into a row of
// phantom narrow columns — the reported bug. Pure.
function splitTableRow(line) {
  const cells = [];
  let cur = '';
  let inCode = false;
  for (let k = 0; k < line.length; k++) {
    const ch = line[k];
    if (ch === '\\') {
      const next = line[k + 1];
      if (next === '|') { cur += '|'; k++; }                    // escaped pipe → literal
      else if (next !== undefined) { cur += ch + next; k++; }   // keep other escapes for renderInline
      else cur += ch;
      continue;
    }
    if (ch === '`') { inCode = !inCode; cur += ch; continue; }
    if (ch === '|' && !inCode) { cells.push(cur); cur = ''; continue; }
    cur += ch;
  }
  cells.push(cur);
  // A leading/trailing pipe makes one empty edge cell — GFM drops just those.
  if (cells.length > 1 && cells[0].trim() === '') cells.shift();
  if (cells.length > 1 && cells[cells.length - 1].trim() === '') cells.pop();
  return cells.map(c => c.trim());
}

function renderTable(lines) {
  if (lines.length < 2) return `<p>${renderInline(lines[0] || '')}</p>`;
  const headers = splitTableRow(lines[0]);
  const cols = headers.length;
  // Normalise every body row to the header's column count: pad a short row, and
  // fold an over-long row's overflow back into its LAST cell (an unescaped pipe
  // the model should have escaped) instead of letting it spill into phantom
  // columns that wreck the whole table's layout.
  const norm = (row) => {
    if (row.length <= cols) { while (row.length < cols) row.push(''); return row; }
    return [...row.slice(0, cols - 1), row.slice(cols - 1).join(' | ')];
  };
  const body = lines.slice(2).map(l => norm(splitTableRow(l)));
  const th = headers.map(h => `<th>${renderInline(h)}</th>`).join('');
  const tr = body.map(row =>
    `<tr>${row.map(c => `<td>${renderInline(c)}</td>`).join('')}</tr>`
  ).join('');
  return `<div class="md-table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${tr}</tbody></table></div>`;
}

// Renders a list (ul or ol) starting at lines[startI] with items at baseIndent.
// Handles nested sub-lists via indentation, loose lists (blank lines between items),
// and GFM task list items (- [ ] / - [x]).
// Returns [htmlString, nextLineIndex].
function renderList(lines, startI, baseIndent) {
  const isOrdered = /^\d+\.\s/.test(lines[startI].trim());
  const items = [];
  let i = startI;

  while (i < lines.length) {
    const raw = lines[i];
    if (raw.trim() === '') { i++; continue; } // skip blank lines in loose lists
    const indent = raw.length - raw.trimStart().length;
    const tr = raw.trim();
    const isUl = /^[-*+]\s/.test(tr);
    const isOl = /^\d+\.\s/.test(tr);
    if (!isUl && !isOl) break;          // not a list line — end of list
    if (indent < baseIndent) break;     // outdented — end of this level
    if (indent > baseIndent) {          // deeper indent — nested sub-list
      if (items.length === 0) break;
      const [nestedHtml, nextI] = renderList(lines, i, indent);
      items[items.length - 1] += nestedHtml;
      i = nextI;
      continue;
    }
    // Same indentation level — new item
    const rawText = isUl ? tr.replace(/^[-*+]\s+/, '') : tr.replace(/^\d+\.\s+/, '');
    const taskM = rawText.match(/^\[([xX ])\]\s+(.*)/);
    const text = taskM ? taskM[2] : rawText;
    const prefix = taskM
      ? `<input type="checkbox" disabled${taskM[1].toLowerCase() === 'x' ? ' checked' : ''}> `
      : '';
    items.push(prefix + renderInline(text));
    i++;
  }

  // A numbered list carries its own starting number. Anything that is not a
  // list line ends the list — a fenced code block between two steps is the
  // common case — so "1. step / ```code``` / 2. next" renders as two separate
  // <ol>s, and the second one silently restarted at 1. Instructions numbered
  // 1, 2, 3 in the model's text came out as 1, 1, 1 the moment they had code
  // between them, which is most of the time here.
  const tag = isOrdered ? 'ol' : 'ul';
  const firstNum = isOrdered ? parseInt(lines[startI].trim(), 10) : 1;
  const startAttr = isOrdered && firstNum > 1 ? ` start="${firstNum}"` : '';
  return [`<${tag}${startAttr}>${items.map(it => `<li>${it}</li>`).join('')}</${tag}>`, i];
}

// Render inline markdown (bold, italic, code, links, strikethrough).
function renderInline(text) {
  let h = escapeHtml(text);
  // Pull code spans out FIRST — otherwise `snake_case_names` and `*args` inside
  // backticks get mangled by the italic/bold regexes below.
  const NUL = String.fromCharCode(0); // delimiter that can never appear in HTML-escaped text
  const codeSpans = [];
  h = h.replace(/`([^`]+)`/g, (_, c) => {
    codeSpans.push(c);
    return NUL + 'C' + (codeSpans.length - 1) + NUL;
  });
  // Emphasis, with the two guards that stop it eating code.
  //
  // `_` must not fire INSIDE a word — CommonMark's rule, and it exists for
  // exactly the text a coding assistant writes constantly: `read_file`,
  // `apply_edit`, `MAX_RETRIES`. Unguarded, the underscore in read_file opened
  // emphasis and the one in EXIT_FAIL closed it, so both vanished and
  // everything between them — often most of a paragraph — rendered italic.
  //
  // `*` gets the same treatment plus two more, because in this panel a `*` is
  // far more often code than emphasis:
  //   · not against whitespace or a slash — that is a glob. "delete *.log and
  //     *.tmp" rendered as "delete <em>.log and </em>.tmp"; `**/*.spec.js` worse.
  //   · not immediately before a closing bracket or separator — `items[*]`,
  //     `func(*seq)` and `data[*],` are argument syntax, and emphasis never
  //     begins with a `]`.
  //   · not intraword — `2*3*4` is multiplication here, not `2<em>3</em>4`.
  //
  // The last one is a deliberate departure from CommonMark, which permits
  // intraword `*`. The spec is written for prose; this is a panel where people
  // paste shell and Python, and the same reasoning already applies to `_`.
  // Emphasis that is actually meant — *word*, **word**, ***word*** — is
  // untouched, and anything genuinely ambiguous can still be written in
  // backticks, which are pulled out above before any of this runs.
  // The closing-brace character is written as an escape rather than literally:
  // test/run.js extracts this function from the source by counting braces, so a
  // lone unbalanced one — in a string OR in a comment — truncates the extracted
  // copy mid-function, and it no longer parses.
  // BEFORE an opening run, and AFTER it — two different positions, and putting
  // both on the left of the delimiter is why the second one did nothing at all:
  // a lookahead placed there only ever inspected the `*` itself, which is never
  // one of these characters, so `items[*]` and `f(*), g(*)` still emphasised.
  const BEFORE = '(?<![A-Za-z0-9])';                        // before an opening run
  const OPENED = '(?![\\s/\\]\\)\\u007D,;])';               // after an opening run
  const AFTER = '(?![A-Za-z0-9])';                          // after a closing run
  // A slash before the CLOSING delimiter only means "glob" for a single star —
  // `src/*.ts`, where the star is the wildcard. For a `**` run it means the
  // bolded text simply ended in a slash, which is what every URL does:
  // "running at **http://localhost:5173/my-app/**" rendered with its asterisks
  // showing, because the closing run was refused. The glob shapes `**` has to
  // survive (`**/*.spec.js`) are already stopped by OPENED, which refuses a run
  // followed by a slash.
  const CLOSE_RUN = '(?<!\\s)';                             // before a `**` / `***` close
  const CLOSE_ONE = '(?<![\\s/])';                          // before a single `*` close
  const star = (n) => new RegExp(
    BEFORE + '\\*{' + n + '}' + OPENED + '((?:[^*\\n]|\\*(?!\\*{' + (n - 1) + '}))+?)' + CLOSE_RUN + '\\*{' + n + '}' + AFTER, 'g');
  h = h.replace(star(3), '<strong><em>$1</em></strong>');
  h = h.replace(star(2), '<strong>$1</strong>');
  // `__x__` is bold in CommonMark, but a bare identifier between double
  // underscores is a Python dunder — `__init__`, `__name__`, `__repr__` — far
  // more often than it is bold, and models write bold as `**` anyway. Bold via
  // `__` therefore requires the content to contain a space.
  // The content must also not contain another `__`, or "__init__ and __repr__"
  // matches as one run from the first delimiter to the last and swallows both
  // dunders plus the words between them.
  h = h.replace(/(?<![A-Za-z0-9])__((?:[^_\n]|_(?!_))*?\s(?:[^_\n]|_(?!_))*?)__(?![A-Za-z0-9])/g, '<strong>$1</strong>');
  h = h.replace(new RegExp(BEFORE + '\\*' + OPENED + '([^*\\n]+?)' + CLOSE_ONE + '\\*' + AFTER, 'g'), '<em>$1</em>');
  // `_` is excluded from the boundaries as well as the alphanumerics: a `_`
  // sitting against another `_` belongs to a dunder run (`__init__`), not to an
  // emphasis delimiter, and without this the italic rule picks up the inner
  // pair the bold rule just declined and renders _<em>init</em>_.
  h = h.replace(/(?<![A-Za-z0-9_])_([^_]+)_(?![A-Za-z0-9_])/g, '<em>$1</em>');
  h = h.replace(/~~(.+?)~~/g, '<del>$1</del>');
  h = h.replace(new RegExp(NUL + 'C(\\d+)' + NUL, 'g'), (_, i) => '<code>' + codeSpans[Number(i)] + '</code>');
  // The URL may contain balanced parentheses — Wikipedia, MSDN and Rust docs
  // all produce them, and `[^)]+` stopped at the first one, so the link was
  // truncated to a 404 and the leftover `)` was printed after it.
  h = h.replace(/\[([^\]]+)\]\(((?:[^()\s]|\([^()]*\))+)\)/g, (_, label, url) => {
    // url is HTML-escaped at this point — unescape & before using in href.
    const rawUrl = url.replace(/&amp;/g, '&');
    const safe = /^https?:\/\//i.test(rawUrl) ? rawUrl : '#';
    return `<a href="${safe}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });
  return h;
}

// ── Syntax highlighting ──────────────────────────────────────────────────────
// Written out longhand rather than pulled in from a library: the webview's CSP
// is `default-src 'none'` with a script nonce and `connect-src 'none'`, so there
// is no CDN to load one from, and media/main.js ships verbatim (only
// src/extension.js goes through esbuild), so a bundled dependency isn't an
// option either. What follows is a single linear pass per block — no nested
// quantifiers, no backtracking traps — which matters because this runs on every
// render tick of a streaming reply.
//
// SAFETY: the tokenizer never inserts source text into HTML directly. Every
// span, and every gap between spans, goes through escapeHtml first, so a code
// block containing `<script>` is as inert as it was before highlighting existed.

// Blocks past this are left unhighlighted. A very large paste is exactly when
// the panel can least afford extra per-tick work, and plain text is what it
// rendered before anyway.
const HL_MAX_CHARS = 20000;

const HL_CLIKE_KEYWORDS = 'abstract|as|async|await|base|bool|break|byte|case|catch|char|class|const|constexpr|continue|debugger|def|default|defer|delegate|delete|do|double|dynamic|elif|else|enum|event|explicit|export|extends|extern|false|final|finally|float|fn|for|foreach|friend|from|func|function|get|go|goto|if|impl|implements|import|in|inline|instanceof|int|interface|internal|is|let|lock|long|match|mod|module|mut|mutable|namespace|new|nil|noexcept|null|nullptr|object|operator|out|override|package|params|private|protected|pub|public|readonly|ref|register|return|sealed|set|short|signed|sizeof|static|string|struct|super|switch|template|this|throw|throws|trait|true|try|type|typedef|typename|typeof|uint|union|unsafe|unsigned|use|using|var|virtual|void|volatile|when|where|while|with|yield';
const HL_HASH_KEYWORDS = 'and|as|assert|async|await|break|case|class|continue|def|del|do|done|elif|else|elsif|end|esac|except|exec|export|fi|finally|for|from|function|global|if|import|in|is|lambda|local|module|next|nil|nonlocal|not|or|pass|print|raise|require|rescue|return|select|self|then|throw|true|false|try|unless|until|unset|until|when|while|with|yield';
const HL_SQL_KEYWORDS = 'ADD|ALL|ALTER|AND|AS|ASC|BEGIN|BETWEEN|BY|CASE|COMMIT|CREATE|CROSS|DEFAULT|DELETE|DESC|DISTINCT|DROP|ELSE|END|EXISTS|FOREIGN|FROM|FULL|GROUP|HAVING|IN|INDEX|INNER|INSERT|INTO|IS|JOIN|KEY|LEFT|LIKE|LIMIT|NOT|NULL|OFFSET|ON|OR|ORDER|OUTER|PRIMARY|REFERENCES|RIGHT|ROLLBACK|SELECT|SET|TABLE|THEN|TRANSACTION|UNION|UNIQUE|UPDATE|VALUES|VIEW|WHEN|WHERE|WITH';

// Language id (from the fence, e.g. ```ts) → tokenizer family. Anything absent
// is rendered plain, which is the safe default: a wrong guess would mis-colour
// real code, and nobody benefits from that.
const HL_FAMILY = {
  js: 'clike', jsx: 'clike', javascript: 'clike', mjs: 'clike', cjs: 'clike',
  ts: 'clike', tsx: 'clike', typescript: 'clike',
  java: 'clike', c: 'clike', h: 'clike', cpp: 'clike', 'c++': 'clike', cc: 'clike', hpp: 'clike',
  cs: 'clike', 'c#': 'clike', csharp: 'clike', go: 'clike', golang: 'clike',
  rust: 'clike', rs: 'clike', swift: 'clike', kotlin: 'clike', kt: 'clike',
  php: 'clike', dart: 'clike', scala: 'clike', groovy: 'clike',
  py: 'hash', python: 'hash', rb: 'hash', ruby: 'hash',
  sh: 'hash', bash: 'hash', zsh: 'hash', shell: 'hash', console: 'hash',
  yaml: 'hash', yml: 'hash', toml: 'hash', ini: 'hash', conf: 'hash',
  dockerfile: 'hash', makefile: 'hash', make: 'hash', r: 'hash', perl: 'hash', pl: 'hash',
  json: 'json', jsonc: 'json',
  html: 'markup', xml: 'markup', svg: 'markup', vue: 'markup', htm: 'markup',
  css: 'css', scss: 'css', less: 'css', sass: 'css',
  sql: 'sql',
};

// One regex per family. Named groups identify the token kind, so a single pass
// classifies everything without a second lookup. Order inside each alternation
// is deliberate: comments and strings come first so a keyword inside a string
// is never coloured as code.
const HL_RE = {
  clike: new RegExp(
    '(?<comment>\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/)'
    + '|(?<string>"(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\'|`(?:\\\\.|[^`\\\\])*`)'
    + '|(?<number>\\b0[xXbBoO][0-9a-fA-F_]+\\b|\\b\\d[\\d_]*(?:\\.\\d[\\d_]*)?(?:[eE][+-]?\\d+)?\\b)'
    + '|(?<keyword>\\b(?:' + HL_CLIKE_KEYWORDS + ')\\b)'
    + '|(?<fn>\\b[A-Za-z_$][\\w$]*(?=\\s*\\())', 'g'),
  hash: new RegExp(
    '(?<comment>#[^\\n]*)'
    + '|(?<string>"""[\\s\\S]*?"""|\'\'\'[\\s\\S]*?\'\'\'|"(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\')'
    + '|(?<number>\\b\\d[\\d_]*(?:\\.\\d+)?\\b)'
    + '|(?<keyword>\\b(?:' + HL_HASH_KEYWORDS + ')\\b)'
    + '|(?<fn>\\b[A-Za-z_][\\w]*(?=\\s*\\())', 'g'),
  json: new RegExp(
    '(?<property>"(?:\\\\.|[^"\\\\\\n])*"(?=\\s*:))'
    + '|(?<string>"(?:\\\\.|[^"\\\\\\n])*")'
    + '|(?<number>-?\\b\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?\\b)'
    + '|(?<keyword>\\b(?:true|false|null)\\b)', 'g'),
  markup: new RegExp(
    '(?<comment><!--[\\s\\S]*?-->)'
    + '|(?<string>"(?:[^"\\\\\\n])*"|\'(?:[^\'\\\\\\n])*\')'
    + '|(?<keyword></?[A-Za-z][\\w:-]*)'
    + '|(?<property>\\b[A-Za-z_:][\\w:.-]*(?=\\s*=))', 'g'),
  css: new RegExp(
    '(?<comment>\\/\\*[\\s\\S]*?\\*\\/)'
    + '|(?<string>"(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\')'
    + '|(?<keyword>@[A-Za-z-]+|[.#][A-Za-z_][\\w-]*|:{1,2}[A-Za-z-]+)'
    + '|(?<property>\\b[a-z-]+(?=\\s*:))'
    + '|(?<number>-?\\b\\d*\\.?\\d+(?:px|em|rem|%|vh|vw|s|ms|deg|fr)?\\b|#[0-9a-fA-F]{3,8}\\b)', 'g'),
  sql: new RegExp(
    '(?<comment>--[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/)'
    + '|(?<string>\'(?:\\\\.|[^\'\\\\\\n])*\'|"(?:\\\\.|[^"\\\\\\n])*")'
    + '|(?<number>\\b\\d+(?:\\.\\d+)?\\b)'
    + '|(?<keyword>\\b(?:' + HL_SQL_KEYWORDS + ')\\b)', 'gi'),
};

// Which named group matched. Returns '' when a match carried no group, so the
// caller emits it as plain escaped text rather than an unstyled span.
function hlTokenClass(match) {
  const g = match.groups || {};
  for (const name of ['comment', 'string', 'property', 'number', 'keyword', 'fn']) {
    if (g[name] !== undefined) return name;
  }
  return '';
}

// Escaped HTML for `code`, with <span class="tok-*"> around recognised tokens.
// Falls back to plain escaped text for an unknown language or an oversized
// block — highlighting is a nicety and must never be the reason a block fails
// to render.
function highlightCode(code, language) {
  const family = HL_FAMILY[String(language || '').toLowerCase()];
  const re = family && HL_RE[family];
  if (!re || code.length > HL_MAX_CHARS) return escapeHtml(code);

  let out = '';
  let last = 0;
  let m;
  re.lastIndex = 0;
  while ((m = re.exec(code)) !== null) {
    // A zero-length match would spin forever; nudge past it. Defensive — none
    // of the patterns above can match empty — but a future edit might.
    if (m[0].length === 0) { re.lastIndex++; continue; }
    out += escapeHtml(code.slice(last, m.index));
    const cls = hlTokenClass(m);
    out += cls
      ? '<span class="tok-' + cls + '">' + escapeHtml(m[0]) + '</span>'
      : escapeHtml(m[0]);
    last = m.index + m[0].length;
  }
  out += escapeHtml(code.slice(last));
  return out;
}

function renderCodeBlock(language, path, code) {
  const pathAttr = path ? ` data-path="${escapeHtml(path)}"` : '';
  const pathLabel = path ? `<span class="code-path" title="${escapeHtml(path)}"${pathAttr}>${escapeHtml(path)}</span>` : '';
  const showApply = Boolean(path);
  return `<div class="code-block">
    <div class="code-header">
      <div class="code-meta">
        <span class="code-language">${escapeHtml(language || 'code')}</span>
        ${pathLabel}
      </div>
      <div class="code-actions">
        <button class="copy-button" type="button">Copy</button>
        ${showApply ? `<button class="apply-button" type="button" title="Apply to file">Apply</button>` : ''}
      </div>
    </div>
    <pre><code class="language-${escapeHtml(language)}"${pathAttr}>${highlightCode(code, language)}</code></pre>
  </div>`;
}

// ── Speech: reading replies aloud, and dictating a prompt ────────────────────
// Both use the browser APIs the renderer already provides — no dependency, no
// network call of Navy's own, nothing to configure. Availability genuinely
// varies by build (a VS Code webview is Chromium, but speech recognition in
// particular depends on services not present in every distribution), so every
// entry point is feature-detected and the controls stay hidden rather than
// failing when pressed.
let _speakingButton = null;

// Markdown read aloud verbatim is unpleasant — fences, backticks, list bullets
// and link syntax all get pronounced. This keeps the prose and drops the
// punctuation that only exists for the renderer, replacing code blocks with a
// short spoken marker instead of reading them character by character.
//
// Headings and list items end up with a full stop they didn't have. Stripping
// the marker and nothing else ran every bullet into the next one as a single
// breathless sentence, which is a large part of what "robotic" actually was:
// the synthesiser phrases and pauses on punctuation, and there was none to
// work with.
function speakableText(md) {
  const period = (t) => (/[.!?:;,]$/.test(t.trim()) ? t.trim() : t.trim() + '.');
  return String(md || '')
    .replace(/```[\s\S]*?```/g, ' … code block … ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+(.+)$/gm, (_, t) => period(t))
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+(.+)$/gm, (_, t) => period(t))
    .replace(/\*\*|__|~~|\*/g, '')
    .replace(/\n{2,}/g, '. ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ── Picking a voice ─────────────────────────────────────────────────────────
// Nothing chose one before, so every reply was read by whichever voice the
// platform happens to list first. On Windows that is Microsoft David — SAPI5
// formant synthesis from the 1990s — which is the robotic sound being
// complained about. Better voices are usually sitting in the same list; they
// are simply not first.
//
// Ranked by name rather than named outright, because the list differs on every
// machine and pinning a name that isn't installed drops straight back to the
// default. Positive entries are the neural/high-quality families; the negative
// ones are the voices worth actively avoiding when anything else exists.
const VOICE_RANK = [
  { re: /natural|neural/i, score: 60 },   // Windows 11 natural voices, Edge/Azure
  { re: /premium|enhanced/i, score: 50 }, // macOS downloadable Siri-quality voices
  { re: /\bonline\b/i, score: 45 },       // Microsoft's server-side voices
  { re: /^google\s/i, score: 40 },        // Chrome's own (absent in Electron, present in a browser)
  // Already-good voices shipped by default on macOS/iOS.
  { re: /\b(samantha|ava|allison|serena|zoe|evan|nathan|tom|alex|karen|daniel|moira|fiona)\b/i, score: 30 },
  { re: /desktop/i, score: -10 },         // "Microsoft Zira Desktop" — the old SAPI5 set
  { re: /\b(david|mark|hazel|susan|george|zira)\b/i, score: -15 },
  { re: /espeak|festival|pico|flite/i, score: -60 }, // Linux fallbacks, genuinely unpleasant
];

function scoreVoice(voice) {
  let score = 0;
  const name = String(voice?.name || '');
  for (const entry of VOICE_RANK) if (entry.re.test(name)) score += entry.score;
  // A voice served over the network is a neural one — nothing ships a formant
  // synthesiser remotely.
  if (voice?.localService === false) score += 8;
  if (voice?.default) score += 3;
  return score;
}

// Language first, quality second: an excellent voice reading the wrong language
// is unusable, while a merely-adequate one in the right language is not.
function pickVoice(voices, preferredName) {
  const list = Array.isArray(voices) ? voices.filter(Boolean) : [];
  if (!list.length) return null;
  if (preferredName) {
    const exact = list.find(v => v.name === preferredName);
    if (exact) return exact;   // an explicit choice is never second-guessed
  }
  const want = String((typeof navigator !== 'undefined' && navigator.language) || 'en-US')
    .toLowerCase().replace(/_/g, '-');
  const base = want.split('-')[0];
  const langOf = (v) => String(v.lang || '').toLowerCase().replace(/_/g, '-');
  const tiers = [
    list.filter(v => langOf(v) === want),
    list.filter(v => langOf(v).split('-')[0] === base),
    list,
  ];
  for (const tier of tiers) {
    if (tier.length) return tier.slice().sort((a, b) => scoreVoice(b) - scoreVoice(a))[0];
  }
  return list[0];
}

let _voices = [];
let _voiceChoice = '';   // navy.speechVoice — '' means "pick the best available"
let _speechRate = 1;

function loadVoices() {
  try { _voices = window.speechSynthesis.getVoices() || []; } catch { _voices = []; }
  populateVoiceOptions();
}

// Fills the Settings dropdown from the voices this renderer actually has.
// Necessarily done here rather than in package.json: the extension host cannot
// see the list, it differs per machine, and a free-text setting would happily
// accept a name that isn't installed and then silently do nothing. Best first,
// so the automatic choice and its nearest rivals are at the top.
function populateVoiceOptions() {
  if (!settingSpeechVoice) return;
  const auto = pickVoice(_voices, '');
  settingSpeechVoice.innerHTML = '';
  const autoOpt = document.createElement('option');
  autoOpt.value = '';
  autoOpt.textContent = auto ? `Automatic — ${auto.name}` : 'Automatic';
  settingSpeechVoice.appendChild(autoOpt);
  const ordered = _voices.slice().sort((a, b) =>
    scoreVoice(b) - scoreVoice(a) || String(a.name).localeCompare(String(b.name)));
  for (const v of ordered) {
    const opt = document.createElement('option');
    opt.value = v.name;
    opt.textContent = v.lang ? `${v.name} — ${v.lang}` : String(v.name);
    settingSpeechVoice.appendChild(opt);
  }
  settingSpeechVoice.value = _voices.some(v => v.name === _voiceChoice) ? _voiceChoice : '';
}

if (SPEECH_AVAILABLE) {
  // getVoices() is empty until the engine has finished enumerating, and there
  // is no promise to await — the event is the only signal that the real list
  // has arrived, so a voice chosen at load time is usually chosen from nothing.
  loadVoices();
  try { window.speechSynthesis.addEventListener?.('voiceschanged', loadVoices); } catch { }
}

// Reading is done one sentence-sized piece at a time rather than as a single
// utterance. Two reasons, and the second is the important one: Chromium stops
// speaking after roughly fifteen seconds of one utterance and never resumes, so
// long replies were being cut off mid-word; and an engine given a whole essay
// reads it as one flat run, where the same text split at its sentences is
// phrased and paced like speech. 160 characters is comfortably inside the
// cut-off at normal rate.
const SPEAK_CHUNK_MAX = 160;

function speechChunks(text) {
  const sentences = String(text || '').match(/[^.!?…]+[.!?…]*\s*/g) || [];
  const chunks = [];
  let buf = '';
  const flush = () => { if (buf.trim()) chunks.push(buf.trim()); buf = ''; };
  for (const sentence of sentences) {
    if (sentence.length > SPEAK_CHUNK_MAX) {
      // One sentence longer than the cap: break it at commas, then, if it is
      // still too long, at whatever word boundary fits. Never mid-word.
      flush();
      let piece = '';
      for (const part of sentence.split(/(?<=,)\s*/)) {
        if (piece && (piece + part).length > SPEAK_CHUNK_MAX) { chunks.push(piece.trim()); piece = ''; }
        if (part.length > SPEAK_CHUNK_MAX) {
          for (const word of part.split(/\s+/)) {
            if (piece && (piece + ' ' + word).length > SPEAK_CHUNK_MAX) { chunks.push(piece.trim()); piece = ''; }
            piece += (piece ? ' ' : '') + word;
          }
          continue;
        }
        piece += part;
      }
      if (piece.trim()) chunks.push(piece.trim());
      continue;
    }
    if (buf && (buf + sentence).length > SPEAK_CHUNK_MAX) flush();
    buf += sentence;
  }
  flush();
  return chunks;
}

let _speakQueue = [];
let _speakIndex = 0;
let _speakWatchdog = null;

function stopSpeaking() {
  _speakQueue = [];
  _speakIndex = 0;
  if (_speakWatchdog) { clearTimeout(_speakWatchdog); _speakWatchdog = null; }
  try { window.speechSynthesis.cancel(); } catch {}
  if (_speakingButton) {
    _speakingButton.dataset.speaking = 'false';
    _speakingButton.innerHTML = icon('speak');
    _speakingButton.title = 'Read aloud';
    _speakingButton.setAttribute('aria-label', 'Read aloud');
    _speakingButton = null;
  }
}

// Speaks queue position `_speakIndex` and arranges for the next one. `button`
// is carried through as an identity check so a reading the user has already
// stopped — or replaced by clicking a different message — cannot resurrect
// itself when a stale utterance finally reports back.
function speakNextChunk(button) {
  if (_speakingButton !== button) return;
  if (_speakIndex >= _speakQueue.length) { stopSpeaking(); return; }
  const text = _speakQueue[_speakIndex++];
  let utterance;
  try { utterance = new window.SpeechSynthesisUtterance(text); }
  catch { stopSpeaking(); return; }

  const voice = pickVoice(_voices, _voiceChoice);
  if (voice) { utterance.voice = voice; if (voice.lang) utterance.lang = voice.lang; }
  utterance.rate = _speechRate;

  const advance = () => {
    if (_speakWatchdog) { clearTimeout(_speakWatchdog); _speakWatchdog = null; }
    if (_speakingButton !== button) return;
    speakNextChunk(button);
  };
  utterance.onend = advance;
  // An utterance that errors ends the reading rather than skipping ahead: the
  // usual cause is the engine going away, and racing through the remaining
  // chunks in silence would just take longer to look broken.
  utterance.onerror = () => { if (_speakingButton === button) stopSpeaking(); };

  // Chromium occasionally drops an utterance without firing either callback,
  // which used to leave the button stuck on ⏹ with nothing playing. Generous
  // enough never to cut off real speech: roughly four times the time the text
  // could plausibly take to read.
  if (_speakWatchdog) clearTimeout(_speakWatchdog);
  _speakWatchdog = setTimeout(advance, 4000 + text.length * 400);

  try { window.speechSynthesis.speak(utterance); } catch { stopSpeaking(); }
}

function speakText(text, button) {
  if (!SPEECH_AVAILABLE || !text) return;
  stopSpeaking(); // only ever one reading at a time
  const chunks = speechChunks(text);
  if (!chunks.length) return;
  _speakQueue = chunks;
  _speakIndex = 0;
  _speakingButton = button;
  button.dataset.speaking = 'true';
  button.innerHTML = icon('speak-stop');
  button.title = 'Stop reading';
  button.setAttribute('aria-label', button.title);
  speakNextChunk(button);
}

// ── Dictation ────────────────────────────────────────────────────────────────
// Speech is recognised in the user's BROWSER, not in here and not in the
// extension host — see src/dictation-bridge.js for why. This file only drives
// the microphone button and shows what comes back.
//
// There is no pause control. The browser's recogniser has no pause of its own,
// so pausing meant tearing the engine down and building a new one, and the gap
// swallowed whatever was said across it — a button that loses your words is
// worse than no button. Stop, and press the mic again.
//
// Recognised speech is placed in the prompt box and NEVER sent on its own:
// recognition mishears, and a mistaken message to a coding agent can start real
// work. The user reads it, edits it, and presses send.
const dictation = {
  active: false,
  // Whatever was already typed before dictation started. Every message from the
  // page carries the WHOLE transcript so far, so text is replaced rather than
  // appended — a dropped message costs nothing and re-recognised words cannot
  // double up.
  baseline: '',
};

// Why a session ended, when it is worth saying. A normal finish says nothing:
// the words are in the box, which is the confirmation.
const DICTATION_END_STATUS = {
  timeout: 'dictation timed out',
  failed: 'could not open the browser',
};

// What the browser page is doing, in the panel's words. 'browser' means the
// open request went out; 'open' means the page actually connected back, which
// is the first moment there is anything really listening.
const DICTATION_STATE_STATUS = {
  browser: 'opening your browser…',
  open: 'browser open — press “Start talking”',
  listening: 'listening in your browser…',
  error: 'the browser page could not use the microphone',
};

function micSetStatus(text) {
  const el = document.querySelector('#micStatus');
  if (!el) return;
  el.textContent = text || '';
  // The sidebar is narrow enough that a status can be elided; the tooltip is
  // where the full reason stays readable.
  el.title = text || '';
  el.hidden = !text;
}

function micIdleTitle() { return 'Dictate a message (opens your browser)'; }

function micSetRecording(on) {
  const mic = document.querySelector('#micButton');
  if (!mic) return;
  mic.classList.toggle('recording', !!on);
  mic.title = on ? 'Stop dictation' : micIdleTitle();
  mic.setAttribute('aria-label', mic.title);
}

function toggleDictation() {
  if (dictation.active) dictationStop(); else dictationStart();
}

function dictationStart() {
  dictation.active = true;
  dictation.baseline = (promptInput?.value || '').trim();
  micSetRecording(true);
  micSetStatus(DICTATION_STATE_STATUS.browser);
  vscode.postMessage({ type: 'dictate' });
}

function dictationStop() {
  if (!dictation.active) return;
  vscode.postMessage({ type: 'dictateStop' });
  dictationEnd('');
}

// VS Code destroys a webview when its panel is hidden and rebuilds it from
// scratch on return, so this file can lose every trace of a session the
// extension is still running. Anything arriving from that session is proof it
// exists — adopt it rather than discarding it, which is what made a session
// survive a tab switch in name only: the words kept coming and nothing in the
// panel was listening for them.
function dictationAdopt() {
  if (dictation.active) return;
  dictation.active = true;
  dictation.baseline = (promptInput?.value || '').trim();
  micSetRecording(true);
}

// Everything the page reports about itself, in one place so the button and the
// status line can never disagree about whether speech is being heard.
function dictationState(state) {
  if (state === 'open' || state === 'listening') {
    dictationAdopt();
    micSetRecording(true);
  } else if (!dictation.active) {
    return;
  }
  micSetStatus(DICTATION_STATE_STATUS[state] || '');
}

// Called both by our own stop and by the extension's 'ended' — whichever side
// notices first, the UI settles the same way.
function dictationEnd(status) {
  dictation.active = false;
  micSetRecording(false);
  micSetStatus(status || '');
  promptInput?.focus();
}

// Each post carries the whole transcript, so this replaces rather than appends.
function dictationText(text, done) {
  if (!promptInput) return;
  dictationAdopt();
  const base = dictation.baseline;
  const spoken = String(text || '');
  promptInput.value = (base + (base && spoken ? ' ' : '') + spoken).trim();
  autoResize();
  updateSendButton();
  if (done) micSetStatus('transcript received');
}


// What the copy button should actually put on the clipboard. rawMd is the
// model's untouched output, which still contains its <think> blocks — the UI
// goes to some trouble to keep reasoning behind a collapsed dropdown, and then
// copying handed you the raw tags and everything in them. Exported reasoning
// belongs to the export/expand paths, not to "copy this reply". Pure.
function copyableReply(raw) {
  return String(raw || '')
    .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '')
    .replace(/<think(?:ing)?>[\s\S]*$/i, '') // an unterminated block (stopped mid-reasoning)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// The article's own text with the native Thinking block removed — the fallback
// for copy/read-aloud when no rawMd was recorded (a turn that stopped mid-way).
// The reasoning block is a sibling of the answer bubble, so a bare
// article.textContent would drag it into a copied reply; keep it out, the same
// way copyableReply keeps <think> tags out.
function articleBody(article) {
  if (!article) return '';
  const clone = article.cloneNode(true);
  clone.querySelectorAll('.think-block').forEach(n => n.remove());
  return clone.textContent || '';
}

function escapeHtml(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}


// ─── Tool card icons ─────────────────────────────────────────────────────────

const TOOL_ICON_SVG = {
  read_file:        `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="16" y2="17"/></svg>`,
  read_lines:       `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/></svg>`,
  write_file:       `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="18" x2="12" y2="12"/><line x1="9" y1="15" x2="15" y2="15"/></svg>`,
  delete_file:      `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>`,
  apply_edit:       `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>`,
  edit_line:        `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>`,
  delete_line:      `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`,
  insert_after_line:`<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/></svg>`,
  list_files:       `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`,
  search_files:     `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>`,
  run_command:      `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>`,
  remember:         `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/></svg>`,
  forget:           `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/><line x1="17" y1="14" x2="7" y2="14"/></svg>`,
  finish:           `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`,
};

const TOOL_VERB = {
  read_file: 'Reading', read_lines: 'Reading', write_file: 'Writing',
  delete_file: 'Deleting', rename_file: 'Renaming', apply_edit: 'Editing', edit_line: 'Editing',
  delete_line: 'Deleting', insert_after_line: 'Inserting',
  list_files: 'Listing', search_files: 'Searching', search_codebase: 'Searching',
  fetch_url: 'Fetching', web_search: 'Web searching',
  run_command: 'Running', run_tests: 'Running tests',
  update_plan: 'Planning',
  start_process: 'Starting', read_process_output: 'Reading output', kill_process: 'Stopping process',
  git_status: 'Git status', git_diff: 'Git diff', git_log: 'Git log', git_blame: 'Git blame', git: 'Git',
  get_diagnostics: 'Checking diagnostics',
  remember: 'Remembering', forget: 'Forgetting', finish: 'Done',
  browser_navigate: 'Browsing', browser_snapshot: 'Reading page', browser_screenshot: 'Screenshotting',
  browser_click: 'Clicking', browser_type: 'Typing', browser_scroll: 'Scrolling',
  browser_evaluate: 'Evaluating', browser_console: 'Checking console', browser_back: 'Going back',
  browser_close: 'Closing browser',
  browser_accessibility: 'Checking accessibility', browser_visual_check: 'Comparing to baseline',
  __thinking__: 'Thinking',
};

function toolCardIcon(tool) {
  return TOOL_ICON_SVG[tool] || `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/></svg>`;
}

// ── Activity log: stacked tool steps with result previews ────────────────────

const WHEEL_SVG = `<svg class="spin-wheel" viewBox="0 0 24 24" width="14" height="14" fill="none" aria-label="Working">
  <circle cx="12" cy="12" r="9.5" stroke="currentColor" stroke-width="1.8"/>
  <circle cx="12" cy="12" r="2.8" stroke="currentColor" stroke-width="1.5"/>
  <g stroke="currentColor" stroke-width="1.2" stroke-linecap="round">
    <line x1="12" y1="9.2" x2="12" y2="2.5" transform="rotate(0 12 12)"/>
    <line x1="12" y1="9.2" x2="12" y2="2.5" transform="rotate(45 12 12)"/>
    <line x1="12" y1="9.2" x2="12" y2="2.5" transform="rotate(90 12 12)"/>
    <line x1="12" y1="9.2" x2="12" y2="2.5" transform="rotate(135 12 12)"/>
    <line x1="12" y1="9.2" x2="12" y2="2.5" transform="rotate(180 12 12)"/>
    <line x1="12" y1="9.2" x2="12" y2="2.5" transform="rotate(225 12 12)"/>
    <line x1="12" y1="9.2" x2="12" y2="2.5" transform="rotate(270 12 12)"/>
    <line x1="12" y1="9.2" x2="12" y2="2.5" transform="rotate(315 12 12)"/>
  </g>
  <g fill="currentColor">
    <circle cx="12" cy="2" r="1" transform="rotate(0 12 12)"/>
    <circle cx="12" cy="2" r="1" transform="rotate(45 12 12)"/>
    <circle cx="12" cy="2" r="1" transform="rotate(90 12 12)"/>
    <circle cx="12" cy="2" r="1" transform="rotate(135 12 12)"/>
    <circle cx="12" cy="2" r="1" transform="rotate(180 12 12)"/>
    <circle cx="12" cy="2" r="1" transform="rotate(225 12 12)"/>
    <circle cx="12" cy="2" r="1" transform="rotate(270 12 12)"/>
    <circle cx="12" cy="2" r="1" transform="rotate(315 12 12)"/>
  </g>
</svg>`;

// EVERY activity-log segment created so far this turn, in order — a turn
// with tool calls in more than one place (text → tools → text → tools →
// text, not just a single text/tools/text split) needs each batch of tool
// activity in its OWN log positioned right where it actually happened, not
// all merged into whichever one was created first. The CURRENT (most
// recent) one is always derived via currentActivityLog() below rather than
// tracked in a second variable — a past version kept both an
// `activityLogEl` variable AND this array in sync by hand at every read/
// write site, which is exactly the kind of thing a future edit forgets one
// half of (this file's own resetThreadDisplay() had already drifted that
// way once). collapseToolProgress/removeToolProgress finalize/remove every
// segment, not just the current one.
let allActivityLogEls = [];

function currentActivityLog() {
  return allActivityLogEls.length ? allActivityLogEls[allActivityLogEls.length - 1] : null;
}

// Removes the CURRENT (most recent) segment entirely — used when it turns
// out to be empty (only ever held the "Thinking" placeholder, which just
// got removed) so it doesn't sit there as an empty bordered box.
function removeCurrentActivityLog() {
  const log = currentActivityLog();
  if (!log) return;
  log.remove();
  allActivityLogEls.pop();
}
// Set whenever a fresh text bubble opens after a batch of tool activity
// (see appendAssistantText) — tells the NEXT tool call to start a fresh log
// of its own instead of silently resuming the old one, which would leave it
// stuck at its original DOM position while everything after piles into a
// single bubble whose <think> blocks then render out of chronological order
// (the exact bug this exists to prevent: a second round of reasoning midway
// through a turn rendering as if it happened at the very start).
let _needNewActivityLog = false;
let currentActivityRowEl = null;
// Rows keyed by the extension host's per-call id — needed because a toolResult
// doesn't always arrive right after its own toolCall: parallel read-only calls
// can finish out of order, and short-circuited calls (dedup/blocked-retry/hard-cap)
// jump straight from toolCall to toolResult. currentActivityRowEl alone can't
// tell those results apart from whatever OTHER call happened to run last.
const activityRowsById = new Map();

// Places a card produced BY THE CURRENT TURN — a terminal card, a diff, a
// command approval, the run-project card — at the point in the transcript where
// it actually happened.
//
// Every one of these used to be appended straight to `messagesEl`, i.e. as a
// SIBLING after the assistant message. Text and activity logs, meanwhile, are
// appended INTO that message. Since the message element was created first,
// anything the model wrote or did after a card rendered ABOVE it: run a
// command, explain the result, and the explanation appeared over the terminal
// card. This is the same ordering fault sealCurrentBubble/allActivityLogEls
// were introduced to fix for activity logs — it just never got applied to the
// cards, which is why one shared helper does it for all of them now.
//
// Sealing has two effects, both required: the current bubble is finalised so
// following prose opens a NEW bubble below the card, and the next batch of tool
// activity is forced into a fresh log below it as well.
function appendTurnCard(el) {
  sealCurrentBubble();
  _needNewActivityLog = true;
  (activeAssistantMessage || messagesEl).appendChild(el);
  updateWelcome();
  return el;
}

function getOrCreateActivityLog() {
  if (!currentActivityLog() || _needNewActivityLog) {
    // Close off whatever the model has said so far, so this activity lands
    // BELOW it and anything written afterwards lands below the activity.
    sealCurrentBubble();
    const log = document.createElement('div');
    log.className = 'activity-log';
    // #messages is aria-live="polite", and every descendant inherits it. That is
    // right for the reply — you want to hear the answer as it arrives — and
    // badly wrong for the machinery underneath it: a turn that runs a build
    // would read thousands of lines of output aloud, and every tool row in
    // between, with no way to get past it. The conversation stays live; the
    // transcript of what the agent did while producing it does not. It is still
    // fully readable, just on request rather than shouted.
    log.setAttribute('aria-live', 'off');
    // Attach inside the active assistant message so it's visually grouped with
    // the response it belongs to, not floating between turns in the stream.
    const parent = activeAssistantMessage || messagesEl;
    parent.appendChild(log);
    // The batches before this one are finished: fold them into their "✓ N
    // steps" summary now rather than when the turn ends. A closed summary is
    // not laid out, and a long turn kept every row of every batch on screen -
    // with diffs and cards between them, the panel stalled for seconds on each
    // update. A batch with a step still running is left open.
    for (const prev of allActivityLogEls) {
      if (prev.dataset.folded || prev.querySelector('.activity-row.running')) continue;
      collapseOneActivityLog(prev);
      prev.dataset.folded = '1';   // folded once; re-folding every batch on each new one made a turn quadratic
    }
    allActivityLogEls.push(log);
    currentActivityRowEl = null;
    _needNewActivityLog = false;
  }
  return currentActivityLog();
}

function removeToolProgress() {
  for (const el of allActivityLogEls) el.remove();
  allActivityLogEls = [];
  currentActivityRowEl = null;
  activityRowsById.clear();
}

// Collapses ONE activity-log segment's rows into a "✓ N steps — verb, verb…"
// summary, in place. Shared by collapseToolProgress across however many
// segments the turn actually produced (see allActivityLogEls above).
function collapseOneActivityLog(log) {
  log.querySelector('.thinking-row')?.remove(); // leftover "Thinking" placeholder, if any
  const rows = log.querySelectorAll('.activity-row');
  if (rows.length === 0) { log.remove(); return; }
  const errors = log.querySelectorAll('.is-error').length;
  const count = rows.length;
  const verbs = [...rows].slice(0, 4).map(r => r.querySelector('.act-verb')?.textContent || '').filter(Boolean);
  const verbStr = verbs.join(', ') + (count > 4 ? ` +${count - 4}` : '');
  const details = document.createElement('details');
  details.className = 'activity-log-collapsed';
  const summary = document.createElement('summary');
  summary.className = 'activity-summary';
  summary.innerHTML =
    (errors ? `<span class="act-x">${icon('close')}</span>` : `<span class="act-check">${icon('check')}</span>`) +
    ` ${count} step${count !== 1 ? 's' : ''}` +
    (verbStr ? ` — ${escapeHtml(verbStr)}` : '');
  details.appendChild(summary);
  [...rows].forEach(r => details.appendChild(r));
  log.innerHTML = '';
  log.appendChild(details);
}

function collapseToolProgress() {
  // Every segment the turn produced — not just the current/latest one — so a
  // turn with tool activity in more than one place ends with each batch
  // collapsed in place, not just the last.
  for (const log of allActivityLogEls) if (!log.dataset.folded) collapseOneActivityLog(log);
  allActivityLogEls = [];
  currentActivityRowEl = null;
  activityRowsById.clear();
}

// `full` is present only on a RESTORED card whose recorded result was truncated
// for storage (see makeCardRecord in src/extension.js). It carries the true size
// of what the tool actually returned, so a restored card reports the same
// numbers the live one did rather than the size of the excerpt that was kept.
// Counts that come from scanning the text — matches, commits, diagnostics —
// can only ever be as complete as the excerpt, so those are shown as "N+".
function buildResultPreview(tool, result, full) {
  if (!result) return '';
  const r = String(result);
  if (r.startsWith('Error')) return r.slice(0, 90);
  const rawLines    = full ? full.lines  : r.split('\n').length;
  const filledLines = full ? full.filled : r.split('\n').filter(l => l.trim()).length;
  const more = full ? '+' : '';

  switch (tool) {
    case 'read_file': case 'read_lines': {
      const n = rawLines;
      return `${n} line${n !== 1 ? 's' : ''}`;
    }
    case 'list_files': {
      const n = filledLines;
      return `${n} file${n !== 1 ? 's' : ''}`;
    }
    case 'search_files': case 'search_codebase': {
      const n = r.split('\n').filter(l => l.trim() && !l.startsWith('---')).length;
      return n ? `${n}${more} match${n !== 1 ? 'es' : ''}` : 'no matches';
    }
    case 'run_command': case 'start_process': {
      const first = r.split('\n').find(l => l.trim());
      return first ? first.slice(0, 80) : 'done';
    }
    case 'read_process_output': {
      const lines = filledLines;
      return `${lines} line${lines !== 1 ? 's' : ''}`;
    }
    case 'write_file': case 'apply_edit': return 'saved';
    case 'delete_file': return 'deleted';
    case 'rename_file': return 'renamed';
    case 'web_search': {
      const n = (r.match(/^\[\d+\]/gm) || []).length;
      return n ? `${n}${more} result${n !== 1 ? 's' : ''}` : r.slice(0, 60);
    }
    case 'git_status': {
      const n = filledLines;
      return n ? `${n} change${n !== 1 ? 's' : ''}` : 'clean';
    }
    case 'git_diff': {
      const n = (r.match(/^diff --git/gm) || []).length;
      return n ? `${n}${more} file${n !== 1 ? 's' : ''} changed` : 'no changes';
    }
    case 'git_log': {
      const n = (r.match(/^commit /gm) || []).length;
      return n ? `${n}${more} commit${n !== 1 ? 's' : ''}` : r.slice(0, 60);
    }
    case 'git_blame': {
      const n = filledLines;
      return `${n} line${n !== 1 ? 's' : ''}`;
    }
    case 'fetch_url': return `${Math.round((full ? full.chars : r.length) / 1024)} KB`;
    case 'get_diagnostics': {
      const errors   = (r.match(/\[Error\]/g)   || []).length;
      const warnings = (r.match(/\[Warning\]/g) || []).length;
      if (!errors && !warnings) return 'no issues';
      return [errors && `${errors}${more} error${errors !== 1 ? 's' : ''}`, warnings && `${warnings}${more} warning${warnings !== 1 ? 's' : ''}`].filter(Boolean).join(', ');
    }
    case 'remember': return 'saved to memory';
    case 'forget':   return 'removed from memory';
    case 'run_tests': {
      const pass = (r.match(/pass(ed|ing)?/gi) || []).length;
      const fail = (r.match(/fail(ed|ing)?/gi) || []).length;
      return fail ? `${fail} failing` : pass ? `${pass} passing` : r.slice(0, 60);
    }
    case 'kill_process': return 'stopped';
    default: return r.length > 80 ? r.slice(0, 80) + '…' : r || 'done';
  }
}

function addToolCallCard(tool, args, callId) {
  // Remove the "Thinking" placeholder row when a real tool call arrives.
  if (tool !== '__thinking__') {
    const placeholder = currentActivityLog()?.querySelector('.thinking-row');
    if (placeholder) placeholder.remove();
  }

  // `git` is one tool with an action; it reads as the action it ran -
  // "Git log", "Git diff" - and its result preview is that action's too.
  const display = tool === 'git' ? 'git_' + (args?.action || 'status') : tool;
  const verb   = TOOL_VERB[display] || TOOL_VERB[tool] || tool;
  const base   = (p) => String(p).replace(/^.*[\\/]/, '');
  const target = (args.from && args.to ? args.from + ' → ' + args.to : '')
    || args.path || args.directory || args.query || args.command || args.id || args.url || args.fact || args.name
    || (args.ref != null ? 'ref ' + args.ref : '') || (args.expression ? String(args.expression).slice(0, 40) : '') || '';
  const fname  = args.from && args.to ? base(args.from) + ' → ' + base(args.to)
    : target ? base(target) : '';

  let rangeStr = '';
  if (args.start != null && args.end != null) rangeStr = ` ${args.start}–${args.end}`;
  else if (args.start != null) rangeStr = ` L${args.start}`;
  else if (args.line != null)  rangeStr = ` L${args.line}`;

  const log = getOrCreateActivityLog();
  const row = document.createElement('div');
  row.className = 'activity-row running';
  row.innerHTML =
    `<span class="act-icon">${WHEEL_SVG}</span>` +
    `<span class="act-verb">${escapeHtml(verb)}</span>` +
    (fname || target
      ? `<code class="act-target" title="${escapeHtml(target)}">${escapeHtml(fname || target)}${escapeHtml(rangeStr)}</code>`
      : '') +
    `<span class="act-result"></span>`;

  row.dataset.tool = tool; // lets a result with no id find its own row — see below
  if (display !== tool) row.dataset.display = display;
  log.appendChild(row);
  currentActivityRowEl = row;
  if (callId) activityRowsById.set(callId, row);
  scrollToBottom();
}

function addToolResultCard(tool, result, callId, full) {
  // With an id this is exact. Without one (the XML fallback path small models
  // use), falling straight back to currentActivityRowEl picked whichever row
  // was created LAST — wrong whenever read-only tools ran in parallel, since
  // several are in flight and they finish out of order. Preferring the oldest
  // STILL-RUNNING row for the same tool matches results to calls correctly for
  // the common case of several different tools running at once.
  let row = callId ? activityRowsById.get(callId) : null;
  if (!row) {
    // Matched by walking the rows rather than with a selector: a tool name goes
    // into the attribute unescaped, and CSS.escape is not available in every
    // environment this file runs in.
    const log = currentActivityLog();
    row = [...(log?.querySelectorAll('.activity-row.running') || [])].find(r => r.dataset.tool === tool)
      || (currentActivityRowEl?.classList.contains('running') ? currentActivityRowEl : null)
      || currentActivityRowEl;
  }
  if (!row) return;
  if (callId) activityRowsById.delete(callId);

  const isError = typeof result === 'string' && result.startsWith('Error');
  row.classList.remove('running');
  row.classList.add(isError ? 'is-error' : 'is-done');

  const iconEl = row.querySelector('.act-icon');
  if (iconEl) iconEl.innerHTML = isError ? `<span class="act-x">${icon('close')}</span>` : `<span class="act-check">${icon('check')}</span>`;

  const preview = buildResultPreview(row.dataset.display || tool, String(result || ''), full);
  if (preview) {
    const resultEl = row.querySelector('.act-result');
    if (resultEl) resultEl.textContent = preview;
  }
  scrollToBottom();
}

// ── Terminal IN/OUT card (Claude-Code-style) ─────────────────────────────────
// One card per run_command / run_tests call: IN = the command, OUT = live output.
// Long output collapses behind a "Click to expand" toggle when the command ends.

// Terminal cards keyed by the tool call that owns them, so two commands in
// flight at once (a background task runs its own agent loop alongside the main
// turn) can't write into each other's card. `activeTermCard` remains as the
// fallback for output that arrives with no id at all.
const termCardsById = new Map();
let activeTermCard = null;

function termCardFor(streamId) {
  if (streamId && termCardsById.has(streamId)) return termCardsById.get(streamId);
  // A KNOWN id that matches no card belongs to something this view isn't
  // showing (a background task's command) — deliberately NOT routed to
  // whatever card is current, which is exactly the mix-up this fixes. The
  // caller falls back to the shell panel.
  if (streamId) return null;
  return activeTermCard;
}

function createTermCard(tool, commandText, streamId) {
  // Terminal cards bypass addToolCallCard, which normally clears the "Thinking"
  // placeholder — clear it here too or it spins forever above the card.
  {
    const log = currentActivityLog();
    if (log) {
      log.querySelector('.thinking-row')?.remove();
      if (!log.children.length) removeCurrentActivityLog();
    }
  }
  const card = document.createElement('div');
  card.className = 'term-card';
  card.innerHTML = `
    <div class="term-row term-in-row">
      <span class="term-label">IN</span>
      <pre class="term-in"></pre>
      <span class="term-status running">running…</span>
    </div>
    <div class="term-row term-out-row" style="display:none">
      <span class="term-label">OUT</span>
      <pre class="term-out" aria-live="off"></pre>
    </div>`;
  card.querySelector('.term-in').textContent = commandText;
  appendTurnCard(card);
  const refs = {
    el: card,
    outEl: card.querySelector('.term-out'),
    outRow: card.querySelector('.term-out-row'),
    statusEl: card.querySelector('.term-status'),
    tool,
    streamId,
  };
  activeTermCard = refs;
  if (streamId) termCardsById.set(streamId, refs);

  // Command output is frequently the thing you most want to paste into an
  // issue, and it was the one block in the transcript with no way to copy it.
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'term-copy-btn';
  copyBtn.title = 'Copy command and output';
  copyBtn.innerHTML = icon('copy');
  copyBtn.addEventListener('click', () => {
    const body = refs.outEl.textContent || '';
    vscode.postMessage({ type: 'copy', text: '$ ' + commandText + (body ? '\n' + body : '') });
    copyBtn.innerHTML = icon('check');
    setTimeout(() => { copyBtn.innerHTML = icon('copy'); }, 1200);
  });
  card.querySelector('.term-in-row').appendChild(copyBtn);

  updateWelcome();
  scrollToBottom();
}

function appendTermOutput(chunk, isStderr, streamId) {
  const t = termCardFor(streamId);
  if (!t) return false;
  t.outRow.style.display = '';
  if (isStderr) {
    const span = document.createElement('span');
    span.className = 'term-stderr';
    span.textContent = chunk;
    t.outEl.appendChild(span);
  } else {
    t.outEl.appendChild(document.createTextNode(chunk));
  }
  // Drop whole leading nodes rather than reassigning textContent. Reassigning
  // flattens the element to a single text node, which silently destroyed the
  // .term-stderr spans — every previously-red line turned into ordinary output
  // the moment a command crossed the cap.
  let total = t.outEl.textContent.length;
  while (total > 30000 && t.outEl.firstChild) {
    total -= (t.outEl.firstChild.textContent || '').length;
    t.outEl.removeChild(t.outEl.firstChild);
  }
  t.outEl.scrollTop = t.outEl.scrollHeight;
  return true;
}

function finalizeTermCard(result, streamId) {
  const t = termCardFor(streamId);
  if (!t) return;
  if (t.streamId) termCardsById.delete(t.streamId);
  if (activeTermCard === t) activeTermCard = null;
  const r = String(result || '');
  let label = 'done', cls = 'ok';
  const exitM = r.match(/^Exit code: (\d+)/);
  if (exitM)                                { label = 'exit ' + exitM[1]; cls = exitM[1] === '0' ? 'ok' : 'fail'; }
  else if (r.startsWith('Command timed out')) { label = 'timeout';  cls = 'fail'; }
  else if (r.startsWith('Command rejected'))  { label = 'rejected'; cls = 'fail'; }
  else if (r.startsWith('[Blocked'))          { label = 'blocked';  cls = 'fail'; }
  else if (r.startsWith('Command error'))     { label = 'error';    cls = 'fail'; }
  else if (r === '__stopped__')               { label = 'stopped';  cls = 'fail'; }
  t.statusEl.textContent = label;
  t.statusEl.className = 'term-status ' + cls;

  // Nothing streamed (short command, or output only in the result) — show the result body.
  if (!t.outEl.textContent.trim() && r && r !== '__stopped__') {
    const body = r.replace(/^Exit code: \d+\n?/, '').replace(/^stdout:\n?/m, '').replace(/\n?stderr:\n?$/, '').trim();
    if (body) { t.outRow.style.display = ''; t.outEl.textContent = body.slice(0, 4000); }
  }

  // Collapse long output behind an expand toggle.
  const txt = t.outEl.textContent;
  if (txt.length > 600 || txt.split('\n').length > 8) {
    t.outEl.classList.add('collapsed');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'expand-btn';
    btn.textContent = 'Click to expand';
    btn.addEventListener('click', () => {
      const collapsed = t.outEl.classList.toggle('collapsed');
      btn.textContent = collapsed ? 'Click to expand' : 'Collapse';
    });
    t.el.appendChild(btn);
  }
  scrollToBottom();
}

function addPendingDiffCard(id, filePath, oldText, newText, warning) {
  const { html, added, removed } = renderDiff(oldText || '', newText || '');
  return buildDiffCard(id, filePath, html, added, removed, warning);
}

// The card itself, around an already-rendered body: a live diff is rendered
// from the two texts, a restored one from the hunks its turn saved (see
// renderStoredDiff). Returns the card.
// `warning`: why this change needs a closer look than an ordinary edit - set
// for a file something else will run (a git hook, .vscode/tasks.json).
function buildDiffCard(id, filePath, html, added, removed, warning) {
  const card = document.createElement('div');
  card.className = 'diff-card' + (warning ? ' runs-on-its-own' : '');
  card.dataset.diffId = id;

  const header = document.createElement('div');
  header.className = 'diff-header';
  const fname = filePath.replace(/^.*[\\/]/, '');
  const fdir  = filePath.slice(0, filePath.length - fname.length);
  
  let badgeHtml = '';
  if (added > 0 || removed > 0) {
    badgeHtml = `
      <div class="diff-count-badge" style="display:inline-flex; gap:6px; font-size:11px; margin-left:8px;">
        <span class="diff-added-count" style="color:var(--vscode-gitDecoration-addedResourceForeground)">+${added}</span>
        <span class="diff-removed-count" style="color:var(--vscode-gitDecoration-deletedResourceForeground)">-${removed}</span>
      </div>`;
  }

  header.innerHTML = `
    <div class="diff-file-info">
      <button type="button" class="diff-filename diff-open-btn" title="Open ${escapeHtml(filePath)} in the editor">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="display:inline-block;vertical-align:-1px;margin-right:5px;opacity:0.8"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>${escapeHtml(fname)}</button>
      ${fdir ? `<span class="diff-filepath">${escapeHtml(fdir)}</span>` : ''}
      ${badgeHtml}
    </div>
    <span class="diff-status">Review required</span>`;
  // The card renders at most MAX_ROWS and then tells you to use the editor —
  // advice that was previously unreachable, since nothing in the card opened
  // anything. The filename is now the way there.
  header.querySelector('.diff-open-btn')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'openDiffFile', path: filePath });
  });
  card.appendChild(header);
  if (warning) {
    const why = document.createElement('div');
    why.className = 'scope-reason';
    why.setAttribute('role', 'alert');
    why.textContent = String(warning);
    card.appendChild(why);
  }

  // Action buttons come BEFORE the diff body so they are always visible at the top.
  const actions = document.createElement('div');
  actions.className = 'diff-actions';
  const approve = document.createElement('button');
  approve.type = 'button';
  approve.className = 'diff-approve';
  approve.innerHTML = icon('check') + ' Approve';
  approve.addEventListener('click', () => {
    approve.disabled = true;
    reject.disabled = true;
    vscode.postMessage({ type: 'approveDiff', id });
  });
  const reject = document.createElement('button');
  reject.type = 'button';
  reject.className = 'diff-reject';
  reject.innerHTML = icon('close') + ' Reject';
  reject.addEventListener('click', () => {
    approve.disabled = true;
    reject.disabled = true;
    vscode.postMessage({ type: 'rejectDiff', id });
  });
  actions.appendChild(approve);
  actions.appendChild(reject);
  card.appendChild(actions);

  const body = document.createElement('div');
  body.className = 'diff-body';
  body.innerHTML = html;
  card.appendChild(body);

  // Record the REAL change counts. diffResolved used to re-derive this by
  // counting .diff-added/.diff-removed elements, which undercounts whenever the
  // renderer truncated rows — and a count of 0 made it delete the whole diff
  // body, so a genuine edit showed a card with no changes in it.
  card.dataset.changeCount = String(added + removed);

  appendTurnCard(card);
  // No smooth scrollIntoView here — it fights the instant streaming scroll and
  // causes visible rubber-banding. One rAF-pinned scroll keeps motion consistent.
  //
  // Deliberately does NOT reset userScrolledUp: this was the only place that
  // overrode a deliberate scroll, yanking you to the bottom while you were
  // reading back through the very context you needed in order to judge the
  // edit. The pending-approval count in the approval queue is what surfaces a
  // card you scrolled past.
  scrollToBottom();
  return card;
}

// Changed lines an applied diff keeps in the page — more than its 160px
// preview shows, so the preview looks exactly as it did.
const DIFF_PREVIEW_ROWS = 12;

// A decided diff: the buttons go, the status says which way it went, and an
// applied change keeps a compact preview with a toggle to the whole diff. The
// live diffResolved message and a restored card both settle a card this way.
function markDiffResolved(card, approved) {
  card.querySelector('.diff-actions')?.remove();
  card.querySelector('.diff-summary')?.remove();
  const status = card.querySelector('.diff-status');
  if (status) status.innerHTML = approved ? icon('check') + ' Applied' : icon('close') + ' Rejected';
  card.classList.add(approved ? 'is-approved' : 'is-rejected');
  const body = card.querySelector('.diff-body');
  if (!body) return;
  // Prefer the count recorded at render time; fall back to a DOM count only
  // for cards created before that was tracked.
  const changedRows = card.dataset.changeCount !== undefined
    ? parseInt(card.dataset.changeCount, 10) || 0
    : body.querySelectorAll('.diff-added, .diff-removed').length;
  if (approved && changedRows > 0) {
    // Keep a compact preview of the change (added/removed lines only) with a
    // toggle to reveal the full diff — instead of discarding it entirely.
    //
    // Only the preview stays in the page. The whole diff - up to 400 rows of
    // about six elements each - used to stay too, merely clipped by CSS, so a
    // long turn that applied twenty edits carried tens of thousands of hidden
    // elements, and the panel stalled for seconds at a time on every update
    // (logged as STALL ... dom=34000 nodes). The full diff is kept as text and
    // built only while it is expanded.
    const fullHtml = body.innerHTML;
    const previewHtml = [...body.querySelectorAll('.diff-added, .diff-removed')]
      .slice(0, DIFF_PREVIEW_ROWS).map(r => r.outerHTML).join('');
    body.innerHTML = previewHtml;
    body.classList.add('preview');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'expand-btn diff-expand-btn';
    btn.textContent = 'Click to expand';
    btn.addEventListener('click', () => {
      const expanding = body.classList.contains('preview');
      body.innerHTML = expanding ? fullHtml : previewHtml;
      body.classList.toggle('preview', !expanding);
      btn.textContent = expanding ? 'Collapse' : 'Click to expand';
    });
    card.appendChild(btn);
  } else {
    body.remove(); // rejected (or empty diff): collapse to the one-line summary
  }
}

// Navy's own question, with the readings it can see. Clicking one answers it;
// "Something else" takes anything they are not among. The card settles into
// what was chosen, and is kept with the turn, so a reopened chat still shows
// the question and the answer that shaped what happened next.
function addQuestionCard(id, question, options, settled, questions) {
  const card = document.createElement('div');
  card.className = 'question-card';
  card.dataset.questionId = id || '';

  const head = document.createElement('div');
  head.className = 'question-head';
  head.textContent = String(question || '');
  card.appendChild(head);

  // Something only the person has (a URL, a name, a key), or several things at
  // once: a form rather than a row of buttons.
  if (Array.isArray(questions) && questions.length) {
    return buildQuestionForm(card, id, question, questions, settled);
  }

  const list = document.createElement('div');
  list.className = 'question-options';
  card.appendChild(list);

  const answer = (payload) => {
    if (card.dataset.settled) return;
    card.dataset.settled = '1';
    vscode.postMessage({ type: 'answerQuestion', id, answer: payload });
    settleQuestionCard(id, payload);
  };

  for (const option of options) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'question-option';
    btn.dataset.label = option.label || '';
    const label = document.createElement('span');
    label.className = 'question-label';
    label.textContent = option.label || '';
    btn.appendChild(label);
    if (option.recommended) {
      const tag = document.createElement('span');
      tag.className = 'question-tag';
      tag.textContent = 'Recommended';
      btn.appendChild(tag);
    }
    if (option.detail) {
      const detail = document.createElement('span');
      detail.className = 'question-detail';
      detail.textContent = option.detail;
      btn.appendChild(detail);
    }
    btn.addEventListener('click', () => answer({ label: option.label, detail: option.detail || '' }));
    list.appendChild(btn);
  }

  // None of the above: the options are the model's reading of the request, and
  // the person is the one who knows whether it read it right.
  const other = document.createElement('div');
  other.className = 'question-other';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'question-input';
  input.placeholder = 'Something else…';
  const send = document.createElement('button');
  send.type = 'button';
  send.className = 'question-send';
  send.textContent = 'Answer';
  const sendTyped = () => {
    const text = input.value.trim();
    if (text) answer({ text });
  };
  send.addEventListener('click', sendTyped);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); sendTyped(); } });
  other.appendChild(input);
  other.appendChild(send);
  card.appendChild(other);

  const status = document.createElement('div');
  status.className = 'question-status';
  card.appendChild(status);

  appendTurnCard(card);
  if (settled) settleQuestionCard(id, settled === 'cancelled' ? null : settled, card);
  else {
    userScrolledUp = false;
    scrollToBottom();
    input.focus();
  }
  return card;
}

// The card after the answer: the controls go, the chosen option stays marked,
// and a cancelled question says so rather than sitting there looking live.
function settleQuestionCard(id, answer, known) {
  const card = known || (id && document.querySelector(`.question-card[data-question-id="${id}"]`));
  if (!card) return;
  card.dataset.settled = '1';
  if (card.classList.contains('question-form')) { settleQuestionForm(card, answer); return; }
  card.querySelector('.question-other')?.remove();
  const status = card.querySelector('.question-status');
  for (const btn of card.querySelectorAll('.question-option')) {
    btn.disabled = true;
    if (answer && answer.label && btn.dataset.label === answer.label) btn.classList.add('chosen');
  }
  if (!status) return;
  if (!answer) status.textContent = 'No answer — Navy carried on with its own judgement.';
  else if (answer.text) status.textContent = 'You answered: ' + answer.text;
  else status.textContent = 'You chose: ' + (answer.label || '');
}

const QUESTION_SECRET_MASK = '••••••';
const QUESTION_INPUT_TYPES = { text: 'text', path: 'text', url: 'url', number: 'number', email: 'email', secret: 'password' };
const QUESTION_PLACEHOLDERS = {
  text: 'Type your answer…', long: 'Type your answer…', path: 'e.g. src/app/config.json', url: 'https://…',
  number: 'A number', email: 'name@example.com', secret: 'Shown to Navy only — masked in the chat',
};

// The form: each question is a choice (one or several) or a typed answer, with
// the model's likely values one click away. Send waits until every question
// that is not optional has something; Skip lets Navy decide for itself.
function buildQuestionForm(card, id, title, questions, settled) {
  card.classList.add('question-form');
  card._questions = questions;
  const items = document.createElement('div');
  items.className = 'question-items';
  card.appendChild(items);

  const readers = [];   // per question: () => its answer ({} when blank)
  const fields = [];    // the text fields, in order, for Enter to walk
  const solo = questions.length === 1 && String(questions[0].question || '') === String(title || '');

  const actions = document.createElement('div');
  actions.className = 'question-actions';
  const send = document.createElement('button');
  send.type = 'button';
  send.className = 'question-send';
  send.textContent = questions.length > 1 ? 'Send answers' : 'Answer';
  const skip = document.createElement('button');
  skip.type = 'button';
  skip.className = 'question-skip';
  skip.textContent = 'Skip';
  skip.title = 'Let Navy decide for itself';

  const filled = (a) => Boolean(a && (a.label || (a.labels && a.labels.length) || String(a.text || '').trim()));
  const ready = () => questions.every((q, i) => q.optional || filled(readers[i]()));
  const refresh = () => {
    send.disabled = !ready();
    questions.forEach((q, i) => items.children[i]?.classList.toggle('answered', filled(readers[i]())));
  };
  const submit = () => {
    if (card.dataset.settled || !ready()) return;
    card.dataset.settled = '1';
    const payload = { answers: readers.map(r => r()) };
    vscode.postMessage({ type: 'answerQuestion', id, answer: payload });
    settleQuestionCard(id, payload, card);
  };

  questions.forEach((q, index) => {
    const item = document.createElement('div');
    item.className = 'question-item';
    if (!solo) {
      const label = document.createElement('div');
      label.className = 'question-item-label';
      label.textContent = String(q.question || '');
      if (q.optional) {
        const opt = document.createElement('span');
        opt.className = 'question-optional';
        opt.textContent = 'optional';
        label.appendChild(opt);
      }
      item.appendChild(label);
    }

    const hasChoices = Array.isArray(q.options) && q.options.length > 0;
    const chosen = new Set();
    let field = null;

    if (hasChoices) {
      const list = document.createElement('div');
      list.className = 'question-options' + (q.multiple ? ' multiple' : '');
      for (const option of q.options) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'question-option';
        btn.dataset.label = option.label || '';
        btn.setAttribute('aria-pressed', 'false');
        const lab = document.createElement('span');
        lab.className = 'question-label';
        lab.textContent = option.label || '';
        btn.appendChild(lab);
        if (option.recommended) {
          const tag = document.createElement('span');
          tag.className = 'question-tag';
          tag.textContent = 'Recommended';
          btn.appendChild(tag);
        }
        if (option.detail) {
          const detail = document.createElement('span');
          detail.className = 'question-detail';
          detail.textContent = option.detail;
          btn.appendChild(detail);
        }
        btn.addEventListener('click', () => {
          if (card.dataset.settled) return;
          if (q.multiple) {
            if (chosen.has(option.label)) chosen.delete(option.label); else chosen.add(option.label);
          } else {
            const was = chosen.has(option.label);
            chosen.clear();
            if (!was) chosen.add(option.label);
            if (field && !was) field.value = '';
          }
          for (const b of list.querySelectorAll('.question-option')) {
            const on = chosen.has(b.dataset.label);
            b.classList.toggle('selected', on);
            b.setAttribute('aria-pressed', on ? 'true' : 'false');
          }
          refresh();
          // A lone single choice needs nothing else: answer on the click.
          if (questions.length === 1 && !q.multiple && chosen.size) submit();
        });
        list.appendChild(btn);
      }
      item.appendChild(list);
    }

    // A typed answer: the input itself, or "something else" beside the choices.
    const kind = (q.input && q.input.kind) || 'text';
    {
      const row = document.createElement('div');
      row.className = 'question-other';
      if (kind === 'long' && !hasChoices) {
        field = document.createElement('textarea');
        field.rows = 3;
      } else {
        field = document.createElement('input');
        field.type = hasChoices ? 'text' : (QUESTION_INPUT_TYPES[kind] || 'text');
      }
      field.className = 'question-input';
      field.dataset.kind = hasChoices ? 'other' : kind;
      field.setAttribute('autocomplete', 'off');
      field.spellcheck = !hasChoices && (kind === 'text' || kind === 'long');
      field.placeholder = hasChoices
        ? (q.multiple ? 'Anything else…' : 'Something else…')
        : String((q.input && q.input.placeholder) || QUESTION_PLACEHOLDERS[kind] || '');
      field.setAttribute('aria-label', String(q.question || title || 'Answer'));
      field.addEventListener('input', () => {
        // Typing "something else" for a single choice replaces the pick.
        if (hasChoices && !q.multiple && field.value.trim() && chosen.size) {
          chosen.clear();
          for (const b of item.querySelectorAll('.question-option')) { b.classList.remove('selected'); b.setAttribute('aria-pressed', 'false'); }
        }
        refresh();
      });
      field.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        if (field.tagName === 'TEXTAREA' && !(e.ctrlKey || e.metaKey)) return;   // a new line
        e.preventDefault();
        if (ready()) { submit(); return; }
        const next = fields.find((f, i) => i > fields.indexOf(field) && !f.value.trim()) || fields.find(f => !f.value.trim());
        next?.focus();
      });
      row.appendChild(field);
      if (kind === 'secret' && !hasChoices) {
        const show = document.createElement('button');
        show.type = 'button';
        show.className = 'question-reveal';
        show.textContent = 'Show';
        show.addEventListener('click', () => {
          const hidden = field.type === 'password';
          field.type = hidden ? 'text' : 'password';
          show.textContent = hidden ? 'Hide' : 'Show';
        });
        row.appendChild(show);
      }
      item.appendChild(row);
      fields.push(field);

      // The model's likely values, one click from filled in.
      const suggestions = (!hasChoices && q.input && Array.isArray(q.input.suggestions)) ? q.input.suggestions : [];
      if (suggestions.length) {
        const chips = document.createElement('div');
        chips.className = 'question-suggestions';
        for (const s of suggestions) {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'question-suggestion';
          chip.textContent = String(s);
          chip.addEventListener('click', () => {
            if (card.dataset.settled) return;
            field.value = String(s);
            refresh();
            field.focus();
          });
          chips.appendChild(chip);
        }
        item.appendChild(chips);
      }
    }

    readers[index] = () => {
      const typed = field ? field.value.trim() : '';
      if (hasChoices && q.multiple) {
        const labels = q.options.map(o => o.label).filter(l => chosen.has(l));
        if (typed) labels.push(typed);
        return labels.length ? { labels } : {};
      }
      if (hasChoices && chosen.size) {
        const label = [...chosen][0];
        const option = q.options.find(o => o.label === label) || {};
        return { label, detail: option.detail || '' };
      }
      return typed ? { text: typed } : {};
    };
    items.appendChild(item);
  });

  send.addEventListener('click', submit);
  skip.addEventListener('click', () => {
    if (card.dataset.settled) return;
    card.dataset.settled = '1';
    vscode.postMessage({ type: 'answerQuestion', id, answer: null });
    settleQuestionCard(id, null, card);
  });
  actions.appendChild(send);
  actions.appendChild(skip);
  card.appendChild(actions);

  const status = document.createElement('div');
  status.className = 'question-status';
  card.appendChild(status);

  appendTurnCard(card);
  refresh();
  if (settled) settleQuestionCard(id, settled === 'cancelled' ? null : settled, card);
  else {
    userScrolledUp = false;
    scrollToBottom();
    (fields.find(f => f.dataset.kind !== 'other') || fields[0])?.focus();
  }
  return card;
}

// A settled form keeps the questions and what was answered - a secret only
// ever as the mask, even in the moment before the extension confirms it.
function settleQuestionForm(card, answer) {
  const questions = card._questions || [];
  card.querySelector('.question-items')?.remove();
  card.querySelector('.question-actions')?.remove();
  card.querySelector('.question-summary')?.remove();
  const status = card.querySelector('.question-status');
  if (!answer) {
    if (status) status.textContent = 'No answer — Navy carried on with its own judgement.';
    return;
  }
  if (!Array.isArray(answer.answers)) {
    // Answered by typing in the composer instead.
    if (status) status.textContent = 'You answered: ' + String(answer.text || answer.label || '');
    return;
  }
  const summary = document.createElement('dl');
  summary.className = 'question-summary';
  questions.forEach((q, i) => {
    const a = answer.answers[i] || {};
    const dt = document.createElement('dt');
    dt.textContent = String(q.question || '');
    const dd = document.createElement('dd');
    let value;
    if (Array.isArray(a.labels) && a.labels.length) value = a.labels.join(', ');
    else if (a.label) value = a.label;
    else if (String(a.text || '').trim()) value = (q.input && q.input.kind === 'secret') ? QUESTION_SECRET_MASK : String(a.text).trim();
    else { value = 'left blank'; dd.classList.add('blank'); }
    dd.textContent = value;
    if (questions.length > 1 || String(q.question || '') !== card.querySelector('.question-head')?.textContent) summary.appendChild(dt);
    summary.appendChild(dd);
  });
  card.insertBefore(summary, status || null);
  if (status) status.textContent = '';
}

// `opts.reason`/`opts.hosts`: a /goal scope check - something the goal is
// about to do reaches outside this machine, so it asks even with commands
// auto-approved. The card says why, and can allow those hosts for the goal.
// What the user approves has to be what runs. Bidirectional overrides can
// draw a command in a different order than the shell reads it, and zero-width
// characters hide text entirely, so on an approval card each one is shown
// as its code point instead of being obeyed.
function revealInvisible(text) {
  return String(text || '').replace(/[​-‏‪-‮⁠-⁤⁦-⁩﻿]/g,
    (c) => '⟨U+' + c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0') + '⟩');
}

function addPendingCommandCard(id, command, opts = {}) {
  const card = document.createElement('div');
  card.className = 'command-card' + (opts.reason ? ' scope-check' : '');
  card.dataset.commandId = id;

  const header = document.createElement('div');
  header.className = 'diff-header';
  const title = opts.title ? String(opts.title) : (opts.reason ? 'Goal scope check' : 'Run command');
  header.innerHTML = `<span class="diff-path">${escapeHtml(title)}</span><span class="command-status diff-status">Waiting for approval</span>`;
  card.appendChild(header);
  if (opts.reason) {
    const why = document.createElement('div');
    why.className = 'scope-reason';
    why.textContent = String(opts.reason);
    card.appendChild(why);
  }

  const actions = document.createElement('div');
  actions.className = 'command-actions diff-actions';
  const approve = document.createElement('button');
  approve.type = 'button';
  approve.className = 'diff-approve';
  approve.innerHTML = icon('run') + ' Run';
  approve.addEventListener('click', () => {
    approve.disabled = true;
    reject.disabled = true;
    vscode.postMessage({ type: 'approveCommand', id });
  });
  const reject = document.createElement('button');
  reject.type = 'button';
  reject.className = 'diff-reject';
  reject.innerHTML = icon('close') + ' Reject';
  reject.addEventListener('click', () => {
    approve.disabled = true;
    reject.disabled = true;
    vscode.postMessage({ type: 'rejectCommand', id });
  });
  actions.appendChild(approve);
  // Scope checks only: approve this one AND stop asking about these hosts for
  // the rest of the goal - for a target you own, one click instead of many.
  if (opts.reason && Array.isArray(opts.hosts) && opts.hosts.length) {
    const allow = document.createElement('button');
    allow.type = 'button';
    allow.className = 'diff-approve scope-allow';
    allow.textContent = 'Allow for this goal';
    allow.title = 'Run it, and allow ' + opts.hosts.join(', ') + ' for the rest of this goal';
    allow.addEventListener('click', () => {
      approve.disabled = true;
      reject.disabled = true;
      allow.disabled = true;
      vscode.postMessage({ type: 'approveCommand', id, allowHosts: true });
    });
    actions.appendChild(allow);
    approve.innerHTML = icon('run') + ' Once';
  }
  actions.appendChild(reject);
  card.appendChild(actions);

  const body = document.createElement('pre');
  body.className = 'tool-details';
  body.style.margin = '0';
  body.textContent = revealInvisible(command);
  card.appendChild(body);

  appendTurnCard(card);
  userScrolledUp = false;
  scrollToBottom();
  return card;
}

// ── Myers-diff-based unified diff ─────────────────────────────────────────────

// Myers' O(ND) diff algorithm: finds the shortest edit script (SES) between
// two line arrays. Replaces an O(n*m) DP table that had to bail out above a
// hard product cap (~633 lines either side) REGARDLESS of how similar the
// two versions actually were — so any edit to a larger file, even a single
// changed line, fell back to a cruder view. Cost here scales with D — the
// number of ACTUAL differences — not with file size: a 5000-line file with
// one changed line stays fast and exact, because the search terminates the
// moment it finds the (tiny) shortest edit script, never touching most of
// the file. D_LIMIT is scaled inversely with file size so the worst-case
// total work (size × D_LIMIT) — the pathological case of a huge file that's
// also almost entirely rewritten, where line alignment stops being useful
// context anyway — stays bounded regardless of input size, matching (and
// improving on) the old implementation's bounded-but-fixed cost. Same
// contract as its predecessor: returns null when it bails, and the caller's
// existing context-window fallback handles that rare case unchanged.
// The furthest-reaching path per diagonal k lives in ONE Int32Array indexed by
// k + OFF, rather than a plain object keyed by a (frequently negative) integer.
// Objects with negative-integer keys deoptimise straight to dictionary mode, so
// the hot inner loop was doing hash lookups; and the per-round `{ ...v }` copy
// the previous version needed made the whole search O(D²) in object
// allocations. The array is written in place instead: within round d only
// diagonals of parity d are written, while every read is of parity d-1, so
// nothing read this round can have been clobbered this round — the copy was
// never load-bearing.
//
// `trace[d]` still snapshots the state entering round d, since backtracking
// needs it, but stores only the live band (k ∈ [-d-1, d+1]) as a compact
// Int32Array — D² ints in total rather than D² object properties.
function computeMyersDiff(a, b) {
  const n = a.length, m = b.length;
  if (n === 0 && m === 0) return [];
  const total = n + m;
  const D_LIMIT = Math.min(total, Math.max(200, Math.floor(2000000 / Math.max(total, 1))));

  const OFF = D_LIMIT + 2;                     // k = -D_LIMIT-1 … D_LIMIT+1 all land in bounds
  const v = new Int32Array(2 * D_LIMIT + 5);
  v[OFF + 1] = 0;                              // seed: the virtual k=1 predecessor of round 0
  const trace = [];
  const bandAt = (d, k) => trace[d][k + d + 1]; // trace[d] covers k ∈ [-d-1, d+1]

  let foundD = -1;
  for (let d = 0; d <= D_LIMIT; d++) {
    trace.push(v.slice(OFF - d - 1, OFF + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[OFF + k - 1] < v[OFF + k + 1])) {
        x = v[OFF + k + 1];
      } else {
        x = v[OFF + k - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[OFF + k] = x;
      if (x >= n && y >= m) { foundD = d; break; }
    }
    if (foundD !== -1) break;
  }
  if (foundD === -1) return null; // genuinely very different — caller falls back

  // Backtrack through the trace to reconstruct the edit script.
  const ops = [];
  let x = n, y = m;
  for (let d = foundD; d > 0; d--) {
    const k = x - y;
    const prevK = (k === -d || (k !== d && bandAt(d, k - 1) < bandAt(d, k + 1))) ? k + 1 : k - 1;
    const prevX = bandAt(d, prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ t: '=', line: a[x - 1], ol: x, nl: y });
      x--; y--;
    }
    if (x === prevX) {
      ops.push({ t: '+', line: b[y - 1], nl: y });
    } else {
      ops.push({ t: '-', line: a[x - 1], ol: x });
    }
    x = prevX; y = prevY;
  }
  while (x > 0 && y > 0) {
    ops.push({ t: '=', line: a[x - 1], ol: x, nl: y });
    x--; y--;
  }
  return ops.reverse();
}

function renderDiff(oldText, newText) {
  const CONTEXT = 3;
  const MAX_ROWS = 400; // cap DOM rows so huge files can't freeze the sidebar
  const oldLines = oldText.split('\n');
  const newLines = newText.split('\n');
  const ops = computeMyersDiff(oldLines, newLines);

  // Fall back to simple sequential diff only for the rare case of two huge,
  // almost entirely rewritten files (see computeMyersDiff's D_LIMIT) — no
  // longer common, since file size alone no longer forces this path.
  if (!ops) {
    const max = Math.max(oldLines.length, newLines.length);
    // Mark changed lines first, then show only those ± CONTEXT — same as the LCS
    // path below. Emitting every unchanged line instead would burn the whole
    // MAX_ROWS budget on leading context, so a change past line 400 produced a
    // diff body with NO changed rows in it at all.
    const changedAt = new Uint8Array(max);
    let added = 0, removed = 0;
    for (let k = 0; k < max; k++) {
      if (!(k < oldLines.length && k < newLines.length && oldLines[k] === newLines[k])) {
        changedAt[k] = 1;
        if (k < oldLines.length) removed++;
        if (k < newLines.length) added++;
      }
    }
    const visible = new Uint8Array(max);
    for (let k = 0; k < max; k++) {
      if (!changedAt[k]) continue;
      for (let d = Math.max(0, k - CONTEXT); d <= Math.min(max - 1, k + CONTEXT); d++) visible[d] = 1;
    }

    let html = '', rows = 0, truncated = false;
    let k = 0;
    while (k < max) {
      if (!visible[k]) {
        let skip = 0;
        while (k < max && !visible[k]) { skip++; k++; }
        html += `<div class="diff-skip">${icon('collapsed')} ${skip} unchanged line${skip > 1 ? 's' : ''}</div>`;
        continue;
      }
      if (rows >= MAX_ROWS) { truncated = true; break; }
      if (!changedAt[k]) {
        html += diffRow(' ', 'diff-unchanged', k + 1, k + 1, oldLines[k]);
        rows++;
      } else {
        if (k < oldLines.length) { html += diffRow('-', 'diff-removed', k + 1, null, oldLines[k]); rows++; }
        if (k < newLines.length && rows < MAX_ROWS) { html += diffRow('+', 'diff-added', null, k + 1, newLines[k]); rows++; }
      }
      k++;
    }
    if (truncated) {
      html += `<div class="diff-skip">${icon('collapsed')} diff truncated — use the editor diff view for the full change</div>`;
    }
    return { html, added, removed };
  }

  // Mark which ops touch changed lines so we know where to add context.
  const changed = ops.map(o => o.t !== '=');

  // Build visible set: changed lines ± CONTEXT.
  const visible = new Uint8Array(ops.length);
  for (let k = 0; k < ops.length; k++) {
    if (changed[k]) {
      for (let d = Math.max(0, k-CONTEXT); d <= Math.min(ops.length-1, k+CONTEXT); d++) visible[d] = 1;
    }
  }

  let html = '';
  let added = 0, removed = 0, rows = 0;
  let truncated = false;
  let k = 0;
  while (k < ops.length) {
    if (!visible[k]) {
      // Count how many hidden unchanged rows in a row.
      let skip = 0;
      while (k < ops.length && !visible[k]) { skip++; k++; }
      html += `<div class="diff-skip">${icon('collapsed')} ${skip} unchanged line${skip > 1 ? 's' : ''}</div>`;
      continue;
    }
    const op = ops[k];
    // Keep counting +/- for the badge, but stop emitting DOM rows past the cap.
    if (op.t === '=') {
      if (rows < MAX_ROWS) { html += diffRow(' ', 'diff-unchanged', op.ol, op.nl, op.line); rows++; }
      else truncated = true;
    } else if (op.t === '+') {
      added++;
      if (rows < MAX_ROWS) { html += diffRow('+', 'diff-added', null, op.nl, op.line); rows++; }
      else truncated = true;
    } else {
      removed++;
      if (rows < MAX_ROWS) { html += diffRow('-', 'diff-removed', op.ol, null, op.line); rows++; }
      else truncated = true;
    }
    k++;
  }
  if (truncated) {
    html += `<div class="diff-skip">${icon('collapsed')} diff truncated — use the editor diff view for the full change</div>`;
  }

  return { html: html || diffRow(' ', 'diff-unchanged', null, null, 'No changes'), added, removed };
}

function diffRow(marker, cls, oldN, newN, line) {
  const ol = oldN != null ? String(oldN).padStart(4) : '    ';
  const nl = newN != null ? String(newN).padStart(4) : '    ';
  return `<div class="diff-line ${cls}"><span class="diff-ln">${ol}</span><span class="diff-ln">${nl}</span><span class="diff-marker">${marker}</span><code>${escapeHtml(line)}</code></div>`;
}

function diffSummary(added, removed) {
  if (added === 0 && removed === 0) return '';
  return `<div class="diff-summary"><span class="diff-count diff-added-count">+${added}</span> <span class="diff-count diff-removed-count">-${removed}</span></div>`;
}

function anchorIcon() {
  return `<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
    <circle cx="12" cy="12" r="9.5" stroke="currentColor" stroke-width="1.8"/>
    <circle cx="12" cy="12" r="2.8" stroke="currentColor" stroke-width="1.5"/>
    <g stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
      <line x1="12" y1="9.2" x2="12" y2="2.5" transform="rotate(0 12 12)"/>
      <line x1="12" y1="9.2" x2="12" y2="2.5" transform="rotate(45 12 12)"/>
      <line x1="12" y1="9.2" x2="12" y2="2.5" transform="rotate(90 12 12)"/>
      <line x1="12" y1="9.2" x2="12" y2="2.5" transform="rotate(135 12 12)"/>
      <line x1="12" y1="9.2" x2="12" y2="2.5" transform="rotate(180 12 12)"/>
      <line x1="12" y1="9.2" x2="12" y2="2.5" transform="rotate(225 12 12)"/>
      <line x1="12" y1="9.2" x2="12" y2="2.5" transform="rotate(270 12 12)"/>
      <line x1="12" y1="9.2" x2="12" y2="2.5" transform="rotate(315 12 12)"/>
    </g>
    <g fill="currentColor">
      <circle cx="12" cy="2" r="1.1" transform="rotate(0 12 12)"/>
      <circle cx="12" cy="2" r="1.1" transform="rotate(45 12 12)"/>
      <circle cx="12" cy="2" r="1.1" transform="rotate(90 12 12)"/>
      <circle cx="12" cy="2" r="1.1" transform="rotate(135 12 12)"/>
      <circle cx="12" cy="2" r="1.1" transform="rotate(180 12 12)"/>
      <circle cx="12" cy="2" r="1.1" transform="rotate(225 12 12)"/>
      <circle cx="12" cy="2" r="1.1" transform="rotate(270 12 12)"/>
      <circle cx="12" cy="2" r="1.1" transform="rotate(315 12 12)"/>
    </g>
  </svg>`;
}

function userIcon() {
  return `<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
    <circle cx="12" cy="8" r="4" stroke="currentColor" stroke-width="2"/>
    <path d="M4 20c0-4 4-6 8-6s8 2 8 6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
  </svg>`;
}

function errorIcon() {
  return `<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
    <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2"/>
    <line x1="12" y1="8" x2="12" y2="13" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
    <circle cx="12" cy="16" r="1" fill="currentColor"/>
  </svg>`;
}

// Panel resizes reflow the whole chat: keep the view pinned to the bottom
// (unless the user deliberately scrolled up) and re-fit the composer textarea
// to its new width. rAF-batched — one adjustment per painted frame while the
// user drags the splitter. Guarded for environments without ResizeObserver.
if (typeof ResizeObserver === 'function') {
  let _resizePending = false;
  const _panelObserver = new ResizeObserver(() => {
    if (_resizePending) return;
    _resizePending = true;
    requestAnimationFrame(() => {
      _resizePending = false;
      autoResize();
      if (!userScrolledUp) messagesEl.scrollTop = messagesEl.scrollHeight;
    });
  });
  _panelObserver.observe(document.body);
}

// Initialize — signal readiness so the extension sends all startup state.
setStatus('Loading...');
updateAddButton();
updateSendButton();
vscode.postMessage({ type: 'ready' });

} catch (e) {
  const debugPanel = document.getElementById('debugPanel');
  if (debugPanel) {
    debugPanel.style.display = 'block';
    debugPanel.textContent = 'FATAL ERROR: ' + (e && e.message ? e.message : String(e)) + '\n' + (e && e.stack ? e.stack : '');
  }
  console.error('Navy Coder fatal error:', e);
}