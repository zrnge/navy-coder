const { streamAssistant, parseToolCalls, extractCodeEdits } = require('./providers/llm.js');
const { openAiCompatBase, providerDisplayName, providerRequestHeaders, ollamaHost, ollamaAuthHeaders, ANTHROPIC_BASE } = require('./providers/endpoints.js');
const { contextOf, priceOf, usableModels } = require('./providers/model-list.js');
const { McpManager } = require('./providers/mcp.js');
const { formatProviderError, classifyProviderError, isTransientProviderError } = require('./providers/errors.js');
const { getEmbeddings, cosineSimilarity } = require('./providers/embeddings.js');
const { getWebviewHtml } = require('./webview-html.js');
const { DictationBridge } = require('./dictation-bridge.js');
const { PROJECT_CATALOG_METHODS } = require('./projects.js');
const { RETRIEVAL_METHODS, RELEVANCE_SKIP_DIRS, RELEVANCE_CODE_EXTS,
        isSensitiveForEmbedding, encodeVector, decodeVector, shardOf } = require('./retrieval.js');
const { SANDBOX_METHODS, stripJsonComments } = require('./sandbox.js');
const { BROWSER_TOOL_METHODS } = require('./browser-tools.js');
const { BACKGROUND_METHODS } = require('./background.js');
const { NET_SAFETY_METHODS } = require('./net-safety.js');
const { UNDO_METHODS } = require('./undo.js');
const { WEB_SEARCH_METHODS } = require('./web-search.js');
const { DIAGNOSTICS_METHODS } = require('./diagnostics.js');
const { COMMAND_METHODS, looksLikeContainerPullError } = require('./commands.js');
const { UNTRUSTED_REFUSAL } = require('./trust.js');
const { PLAN_METHODS } = require('./plan.js');
const { SLASH_COMMAND_METHODS } = require('./slash-commands.js');
const { SPECIALIST_METHODS, normalizeSpecialists } = require('./specialists.js');
const { AUTO_COMPACT_METHODS } = require('./auto-compact.js');
const { GOAL_METHODS, VERDICT_FAILURES_BEFORE_PAUSE, CHANGE_APPROACH_EVERY,
  NO_PROGRESS_BEFORE_PAUSE, AUDIT_BLOCKS_BEFORE_PAUSE, CHECK_DECLINES_BEFORE_PAUSE, outputTail,
  commandMatchesCheck, goalNudge, serializeGoal, restoreGoal, describeEvidence, mergeGoalLedger, shortCount } = require('./goal.js');
const { SKILL_METHODS } = require('./skills.js');
const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const os = require('os');
// Deliberately NOT importing execSync: every child process here is launched from
// the extension host thread, and a synchronous spawn there freezes the editor.
const { spawn } = require('child_process');
const crypto = require('crypto');
const dns = require('dns');
// fetch_url goes through http/https directly rather than global fetch(), which
// offers no way to control address resolution — see _requestPinned.
const http = require('http');
const https = require('https');
const zlib = require('zlib');

// Session binding — see src/session-context.js.
const { sessionContext, callSignal } = require('./session-context.js');

// Workspace trust — see src/workspace.js for why it lives in its own module.
const { workspaceIsTrusted } = require('./workspace.js');
// Where each project's chats, memory and the rest live: the profile, not the project.
const { projectDataDir, navyDataHome } = require('./data-dir.js');
// /playthrough's screenshots, kept as files so the chat can show them.
const { saveScreenshot } = require('./screenshots.js');
const { THINKING_LEVELS, normalizeThinkingLevel, ollamaThink } = require('./thinking.js');
// Asking the person when the request could mean more than one thing.
const { QuestionMethods } = require('./questions.js');
// Earlier turns as the model gets them: unfinished ones keep their boundary,
// and a seeded command's brief is not replayed as the person's own words.
const { historyForModel, shownText, endedNote, seededInstruction } = require('./turn-history.js');
const { unifiedDiff } = require('./text-diff.js');
// The Problems panel across the whole workspace.
const { formatProblems } = require('./problems.js');

// Diff, approval and reasoning cards, saved with the turn that drew them - see
// src/transcript-cards.js.
const { beginTurnCards, endTurnCards, recordTranscriptCard, auditCardRecord } = require('./transcript-cards.js');
// Tab-to-accept completions — see src/inline-completions.js.
const { createInlineCompletionProvider, warmOllamaModel } = require('./inline-completions.js');


// Syntax checkers run with cwd set OUTSIDE the project on purpose — see
// src/exec.js, which owns CHECKER_CWD because the sandbox and background-process
// modules spawn through it too.
const { CHECKER_CWD } = require('./exec.js');
// Cap what check_syntax will read — an unbounded readFile on the extension
// host's heap is an OOM waiting to happen on a repo with a large data file.
const CHECK_SYNTAX_MAX_BYTES = 2 * 1024 * 1024;

// Bounds for search_files' JavaScript fallback, used only when VS Code's
// bundled ripgrep cannot be found. Generous enough to cover a real project,
// small enough that a monorepo cannot freeze the extension host — and whichever
// one stops the walk is reported, because a truncated search that looks
// complete is worse than a slow one.
const SEARCH_FALLBACK_MAX_FILES = 4000;
const SEARCH_FALLBACK_MAX_DEPTH = 8;
// ── Conversation size budget ────────────────────────────────────────────────
// Both the pre-turn history trim and mid-turn compaction used to be fixed
// literals (240k/200k chars ≈ 60k/50k tokens), which was wrong in both
// directions: on a 200k-token model Navy threw away history it had ample room
// for — and paid for a summarization call to do it — while on an 8k model it
// happily assembled 60k tokens' worth for a window that could never hold it.
// Both now scale with the window the ACTIVE model actually has.
//
// 4 is the English-prose chars-per-token figure. Code tokenizes nearer 3–3.5
// and CJK lower still, so `tokens * 4` OVER-states how much text fits; CONTEXT_FILL
// covers that as well as leaving room for this turn's own growth. It is doing
// both jobs at once, which is why raising it is not the free win it looks like.
const CHARS_PER_TOKEN = 4;
// Bounds on the LEARNED ratio (see _observeTokenRatio). Nothing real sits
// outside these: ~1.5 is dense CJK, ~8 is highly repetitive text a BPE
// tokenizer folds hard. Clamping means a bad sample degrades the estimate
// rather than handing compaction a budget that is wrong by an order of
// magnitude.
const CHARS_PER_TOKEN_MIN = 1.5;
const CHARS_PER_TOKEN_MAX = 8;
// How fast the learned ratio moves. Low, because the mix of a conversation
// changes slowly and a single odd sample should not swing the budget.
const CPT_SMOOTHING = 0.25;
// Below this much growth between two calls the delta is mostly noise — token
// counts are integers and providers round.
const CPT_MIN_DELTA_CHARS = 2000;
const CONTEXT_FILL = 0.6;

// Size of an assembled message array, the same way every budget check counts
// it. Shared so the compactor, the pre-turn history cap and the token-ratio
// calibration can never disagree about what "how big is this" means.
//
// Named for the ASSEMBLED array (system + history + this turn's churn), not
// "messages", because _askNavyTurn already has a local `messagesCharSize`
// holding a NUMBER — the size of this.messages. A module-level function by
// that name is shadowed by it for the whole method, and the call fails with
// "not a function" a long way from the declaration that caused it.
function assembledCharSize(messages) {
  let total = 0;
  for (const m of messages) {
    total += typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content || '').length;
  }
  return total;
}
// A ceiling on the derived budget, not on the model. The assembled conversation
// is measured and stringified synchronously on the extension host's main thread
// on every iteration of every turn, so an unbounded budget on a 1M-token model
// (kimi-k3, gpt-4.1, qwen-turbo) would hand us ~2.4 MB of string per pass and
// the UI freeze that comes with it — the same failure EMBED_SHARD_MAX_BYTES
// above exists to prevent.
const CONTEXT_CHARS_CEILING = 1000000;
// Used only when the model's window is unknown — the original conservative
// floor, unchanged, so an unrecognised model behaves exactly as it always did.
const CONTEXT_CHARS_FLOOR = 240000;
// The pre-turn history cap must stay strictly UNDER the compaction ceiling:
// compaction still has this turn's own tool churn to add on top of whatever
// history survives. Expressed as the ratio the two literals already had
// (200000/240000) so they can never drift apart.
const HISTORY_CAP_FRACTION = 5 / 6;
// How many times one turn may be sent back for reporting changes it never made.
// More than one because a single challenge often just produces a reworded copy
// of the same false report; three is where a model that is going to comply has
// done so, and past which the honest move is to tell the user instead.
const FALSE_CLAIM_MAX = 3;
// What the Compact button leaves verbatim: roughly the last two exchanges. Enough
// that "now do the same for the other file" still has its referent afterwards;
// everything older is what the button exists to fold away.
const COMPACT_KEEP_MESSAGES = 4;

// Is a saved project root actually meaningful for the folders open in THIS
// window? A root that belongs to some other project is worse than no root at
// all: Navy silently operates on a project the user isn't looking at. Accepts a
// root that IS a workspace folder or lives inside one (picking a sub-directory
// as the project root is legitimate). Pure, so it's directly testable.
// Path identity — see src/paths.js for why these are one shared pair, and why
// they live in their own module rather than here.
const { fold, foldPath, runsOnItsOwn, runsOnItsOwnWarning } = require('./paths.js');

function rootBelongsToWorkspace(root, folderPaths) {
  if (!root) return false;
  if (!folderPaths || folderPaths.length === 0) return true; // no workspace to contradict it
  const r = foldPath(root);
  return folderPaths.some((f) => {
    const n = foldPath(f);
    return r === n || r.startsWith(n + path.sep);
  });
}

// Model pricing lives in its own module — see src/providers/pricing.js for
// why, and for how navy.modelPricing lets a user price a model Navy has
// never heard of without waiting for a release.
const { estimateCost, PRICING_AS_OF } = require('./providers/pricing.js');

// workspaceState key holding the project root Navy last used in THIS workspace.
// Deliberately not a setting — see _persistProjectRoot.
const WS_LAST_PROJECT_ROOT = 'navy.lastProjectRoot';

// Ceiling for _projectCaches (embedding index, repo-map, relevance, .gitignore
// caches, keyed per project root — see the _proj getter) before the LEAST
// recently touched, currently-unopen entries start getting evicted. Generous
// on purpose: a normal session touching a handful of projects never comes
// close to this, so eviction only ever engages for the genuinely unusual
// case of visiting many different repos in one long-lived window — see
// _evictStaleProjectCaches.
const PROJECT_CACHE_CAP = 20;

// Ceiling for this.sessions (every chat tab, loaded or created, in this
// window — see _evictStaleSessions). Higher than PROJECT_CACHE_CAP since an
// individual chat is usually far smaller than a project's embedding index,
// but the growth risk is the same shape: visiting many projects over a
// long-lived window auto-loads every one of their saved chats and never
// used to free any of them.
const SESSION_CACHE_CAP = 40;

// Context window per model family, in tokens — the FALLBACK for providers that
// don't report it themselves. Live values are always preferred: Ollama reports
// it per model via /api/show, and OpenRouter (plus vLLM and other
// OpenAI-compatible servers) reports it in the model list — see
// _fetchModelList/resolveModelContext, which consult this only when the
// provider said nothing. Like MODEL_PRICING this is a best-effort snapshot, not
// live data, so anything unrecognized resolves to null and the UI simply hides
// the badge rather than showing a number that might be wrong. First match wins,
// ordered most-specific-first.
const MODEL_CONTEXT = [
  { re: /claude-/i, ctx: 200000 },
  { re: /gpt-4\.1/i, ctx: 1047576 },
  { re: /gpt-5/i, ctx: 400000 },
  { re: /gpt-4o/i, ctx: 128000 },
  { re: /gpt-4-turbo/i, ctx: 128000 },
  { re: /gpt-3\.5/i, ctx: 16385 },
  { re: /^o1-mini/i, ctx: 128000 },
  { re: /^o1\b|^o3|^o4-mini/i, ctx: 200000 },
  { re: /gemini-1\.5-pro/i, ctx: 2097152 },
  { re: /gemini-/i, ctx: 1048576 },
  { re: /deepseek/i, ctx: 128000 },
  { re: /grok-4/i, ctx: 256000 },
  { re: /grok/i, ctx: 131072 },
  // Deliberately conservative: this budget decides how much Navy sends, so
  // under-stating a window costs a little context and over-stating it costs a
  // failed request. GLM-4.6 raised the window from 128K to 200K; GLM-5.x is
  // 200K+ and 5.2 is reported higher still, so 200K is the safe floor for both.
  { re: /glm-4\.[67]/i, ctx: 200000 },
  { re: /glm-5/i, ctx: 200000 },
  { re: /glm-4/i, ctx: 128000 },
  { re: /kimi-k3/i, ctx: 1000000 },
  { re: /kimi-k2|kimi-latest/i, ctx: 256000 },
  { re: /moonshot-v1-128k/i, ctx: 128000 },
  { re: /moonshot-v1-32k/i, ctx: 32768 },
  { re: /moonshot-v1/i, ctx: 8192 },
  { re: /qwen3|qwen-max|qwen-plus/i, ctx: 131072 },
  { re: /qwen-turbo/i, ctx: 1008192 },
  { re: /minimax/i, ctx: 1000000 },
  { re: /mimo/i, ctx: 262144 },
  { re: /llama-?3/i, ctx: 131072 },
  { re: /mistral|mixtral/i, ctx: 32768 },
];

// Context window for `model`, or null when it genuinely isn't known. `live` is
// whatever the provider itself reported for that model (see _fetchModelList),
// and always wins — a real answer from the provider beats a table that can only
// ever be a snapshot. Pure, so it's directly testable.
function resolveModelContext(model, live) {
  const fromProvider = Number(live);
  if (Number.isFinite(fromProvider) && fromProvider > 0) return fromProvider;
  const entry = MODEL_CONTEXT.find(e => e.re.test(model || ''));
  return entry ? entry.ctx : null;
}

// The selectable window sizes offered for a model whose maximum is `max`:
// familiar power-of-two steps up to that maximum, plus the maximum itself when
// it isn't already one of them (200,000 and 1,000,000 are not). Built per model
// rather than from a fixed list, so an 8k model never offers 128k and a 1M
// model isn't silently limited to whatever a hardcoded list happened to stop
// at. Descending, so the largest — the default — reads first. Pure.
function contextWindowOptions(max) {
  if (!Number.isFinite(max) || max <= 0) return [];
  const steps = [4096, 8192, 16384, 32768, 65536, 131072, 262144, 524288, 1048576];
  const offered = steps.filter(s => s < max);
  offered.push(max);
  return offered.reverse();
}


// Read-only tools — safe to run in parallel within a turn (see the
// Promise.all gate in _askNavyTurn) and the full set a delegate_research
// sub-agent is permitted to call (see toolDelegateResearch). One shared
// definition so the two notions of "read-only" can't drift apart.
const READ_ONLY = new Set(['read_file','read_lines','list_files','search_files','search_codebase','git',
  'find_relevant_files','search_docs','git_status','git_diff','git_log','git_blame','get_diagnostics',
  'check_syntax','find_symbol','find_references',
  // activate_skill only reads a file the user installed. What a skill then
  // TELLS the model to do is gated as it always was — see src/skills.js.
  'activate_skill',
  'web_search','fetch_url','get_terminal_output','read_process_output',
  // MCP resources are data a server exposes for reading. Nothing about
  // listing or reading one changes anything, here or on the server.
  'list_mcp_resources','read_mcp_resource',
  // A sub-agent only ever reads, so delegating is parallel-safe: two
  // investigations of different questions share nothing but the filesystem
  // they are both reading. This is what lets a model fan out — "how does auth
  // work here" and "where is the retry logic" answered at the same time rather
  // than one after the other, each costing a full model-call budget in series.
  'delegate_research']);

// What a delegate_research sub-agent is itself allowed to call: everything
// parallel-safe EXCEPT delegating again.
//
// The two sets were one, which was right while they agreed. They stopped
// agreeing the moment delegation became parallel-safe: an agent that can
// delegate can delegate to an agent that can delegate, and that recursion has
// no natural floor. Each level costs its own model-call budget, the cost lands
// on the delegating turn, and nothing in the returned text would tell you it
// had happened. Derived from READ_ONLY by subtraction rather than written out
// again, so a tool added to one is still added to both.
const SUB_AGENT_TOOLS = new Set([...READ_ONLY].filter(n => n !== 'delegate_research'));

// How many sub-agents may run at once. The batching path imposes no limit of
// its own — for reads that is fine, but each delegation is a whole agent loop
// with its own model calls, so a model that emitted a dozen would spend twelve
// budgets simultaneously. Four is enough for the fan-out this exists for and
// small enough that a runaway is bounded rather than expensive.
const MAX_CONCURRENT_DELEGATIONS = 4;

// Every shell Navy can run a command STRING through (navy.shell). Three
// properties matter and they are not interchangeable:
//
//   posix    — which escaping dialect _shellEscapeArg must use, AND which
//              syntax the model is told to write. Getting it wrong produces
//              commands that fail in a way that reads as the model not knowing
//              its own OS, when it was really handed the wrong dialect.
//   verbatim — a cmd.exe-only quoting mode. See _shellSpec for why cmd needs
//              it and why nothing else may have it.
//   args     — how the command string is handed to that shell.
//
// PowerShell needs three flags cmd.exe does not. -NoProfile, or every command
// pays for the user's profile script and inherits whatever it redefined.
// -NonInteractive, so a cmdlet that wants to prompt fails instead of hanging a
// turn forever behind a prompt nobody can see. And an explicit exit, because
// powershell.exe otherwise reports 0 after a native program that failed —
// while the whole tool loop reads "Exit code:" to decide whether a command
// worked, so a silent 0 would tell the model a broken build succeeded. It goes
// on its own LINE rather than after a semicolon: a command ending in a "#"
// comment would swallow the semicolon form.
const PS_ARGS = (command) => ['-NoProfile', '-NonInteractive', '-Command', command + '\nexit $LASTEXITCODE'];

const SHELLS = {
  sh:   { bin: 'sh',   label: 'sh',      posix: true,  verbatim: false, args: (c) => ['-c', c],
          probe: 'command -v <tool>',
          dialect: 'POSIX sh/bash-compatible syntax.' },
  bash: { bin: 'bash', label: 'bash',    posix: true,  verbatim: false, args: (c) => ['-c', c],
          probe: 'command -v <tool>',
          dialect: 'bash syntax (POSIX-compatible).' },
  cmd:  { bin: 'cmd',  label: 'cmd.exe', posix: false, verbatim: true,  args: (c) => ['/c', c],
          probe: 'where <tool>',
          dialect: 'cmd.exe syntax — NOT PowerShell: %VAR% for env vars, & or && to chain, "dir" not "Get-ChildItem", "del" not "Remove-Item".' },
  powershell: { bin: 'powershell', label: 'Windows PowerShell (powershell.exe)', posix: false, verbatim: false, args: PS_ARGS,
          probe: 'Get-Command <tool>',
          dialect: 'PowerShell syntax — NOT cmd.exe: $env:VAR for env vars, ; or && to chain, Get-ChildItem/ls not "dir /b", Remove-Item/rm not "del". Native programs (git, node, npm) are invoked normally.' },
  pwsh: { bin: 'pwsh', label: 'PowerShell 7 (pwsh)', posix: false, verbatim: false, args: PS_ARGS,
          probe: 'Get-Command <tool>',
          dialect: 'PowerShell syntax — NOT cmd.exe: $env:VAR for env vars, ; or && to chain, Get-ChildItem/ls not "dir /b", Remove-Item/rm not "del". Native programs (git, node, npm) are invoked normally.' },
};

// Shared by _collectRelevance (keyword search) and _listCodeFiles (embedding
// index) — both walk the same repo the same way, so a single definition
// keeps their notion of "a code file worth looking at" from drifting apart.
// Re-anchors a replacement block to the indentation of the region it is
// actually replacing.
//
// Strategy 3 above matches on TRIMMED lines, which is the whole point — a
// model reconstructing a search block from memory gets the code right and the
// indentation wrong constantly, and refusing the edit over leading whitespace
// wastes a round-trip. But the replacement was then spliced in at whatever
// indentation the model happened to write, so a match found at four spaces
// deep came back at column zero: a mangled diff in any language, and broken
// code outright in Python, YAML, or anything else where indentation is syntax.
//
// The correction is a single uniform delta, taken from the first line that is
// non-blank on BOTH sides, so the replacement keeps its own internal nesting
// and only its base indentation moves. When the two indents are not a prefix
// of one another (spaces on one side, tabs on the other) nothing is guessed —
// the replacement is left exactly as written, which is the previous behaviour.
function reindentReplacement(searchLines, matchedLines, replaceLines) {
  const leading = (s) => (s.match(/^[ \t]*/) || [''])[0];
  let fileIndent = null, searchIndent = null;
  for (let i = 0; i < searchLines.length; i++) {
    if (!searchLines[i].trim() || !matchedLines[i] || !matchedLines[i].trim()) continue;
    searchIndent = leading(searchLines[i]);
    fileIndent = leading(matchedLines[i]);
    break;
  }
  if (fileIndent === null || fileIndent === searchIndent) return replaceLines;

  if (fileIndent.startsWith(searchIndent)) {
    const add = fileIndent.slice(searchIndent.length);
    return replaceLines.map(l => (l.trim() ? add + l : l));
  }
  if (searchIndent.startsWith(fileIndent)) {
    const drop = searchIndent.length - fileIndent.length;
    return replaceLines.map(l => {
      if (!l.trim()) return l;
      // Only ever remove whitespace — never a real character, however
      // shallowly the line happens to be indented.
      const removable = Math.min(drop, leading(l).length);
      return l.slice(removable);
    });
  }
  return replaceLines; // mixed tabs/spaces — do not guess
}

function literalReplace(original, search, replace) {
  // 1. Exact match.
  const first = original.indexOf(search);
  if (first !== -1) {
    if (original.indexOf(search, first + 1) !== -1)
      return new Error('SEARCH string matches more than one location — make it more specific so the edit is unambiguous.');
    return original.slice(0, first) + replace + original.slice(first + search.length);
  }

  // 2. CRLF → LF normalisation (handles Windows line-ending mismatch).
  // Strategies 2 and 3 work on LF-normalised text, so remember the file's original
  // line ending and restore it on output — otherwise one small edit silently
  // rewrites every line ending in the file (a whole-file git diff).
  const hadCRLF    = original.includes('\r\n');
  const restoreEol = (s) => hadCRLF ? s.replace(/\r?\n/g, '\r\n') : s;
  const normOrig   = original.replace(/\r\n/g, '\n');
  const normSearch = search.replace(/\r\n/g, '\n');
  const normReplace = replace.replace(/\r\n/g, '\n');
  const firstNorm  = normOrig.indexOf(normSearch);
  if (firstNorm !== -1) {
    if (normOrig.indexOf(normSearch, firstNorm + 1) !== -1)
      return new Error('SEARCH string matches more than one location — make it more specific so the edit is unambiguous.');
    return restoreEol(normOrig.slice(0, firstNorm) + normReplace + normOrig.slice(firstNorm + normSearch.length));
  }

  // 3. Line-level fuzzy match — tolerates leading-whitespace mismatches (indentation drift).
  const searchLines = normSearch.split('\n');
  const origLines   = normOrig.split('\n');
  const sLen        = searchLines.length;
  const trimSearch  = searchLines.map(l => l.trim());

  let bestIdx   = -1;
  let bestScore = 0;
  let ambiguous = false;

  for (let i = 0; i <= origLines.length - sLen; i++) {
    let hits = 0;
    for (let j = 0; j < sLen; j++) {
      if (origLines[i + j].trim() === trimSearch[j]) hits++;
    }
    const score = hits / sLen;
    if (score > bestScore) { bestScore = score; bestIdx = i; ambiguous = false; }
    else if (score === bestScore && score > 0) { ambiguous = true; }
  }

  if (bestScore >= 0.85 && !ambiguous && bestIdx !== -1) {
    const before = origLines.slice(0, bestIdx).join('\n');
    const after  = origLines.slice(bestIdx + sLen).join('\n');
    const matched = origLines.slice(bestIdx, bestIdx + sLen);
    const indented = reindentReplacement(searchLines, matched, normReplace.split('\n')).join('\n');
    return restoreEol((before ? before + '\n' : '') + indented + (after ? '\n' + after : ''));
  }

  return null;
}



// Wraps a tool's result in whichever wire shape the model expects: a native
// tool-result message when the model used real provider tool-calling, or an
// XML-tagged user message for the JSON-fallback path (small/local models).
// Shared by the main turn loop and delegate_research's own sub-agent loop —
// this shape has needed provider-specific fixes before (Anthropic
// cache_control, DeepSeek's required `type` field, …), and a single
// definition means a future one can't be applied to one caller and
// forgotten on the other. Pure.
function makeToolResultMessage(tool, result, isNative) {
  return isNative
    ? { role: 'tool', tool_call_id: tool.id || '', content: String(result) }
    : { role: 'user', content: '<tool_result name="' + tool.name + '">\n' + result + '\n</tool_result>' };
}


// Tool definitions — used both for the XML-fallback prompt and for native Ollama tool calling.
const { TOOLS, TOOLS_API, TOOL_PROMPT, TOOLS_API_CORE, TOOL_PROMPT_CORE, WITHHELD_TOOLS,
  BROWSER_TOOL_NAMES, TOOLS_API_STANDARD, TOOL_PROMPT_STANDARD } = require('./providers/tools.js');

// ── Replayable record of a turn's tool cards ────────────────────────────────
// A session used to persist only role + text, so reopening a chat replaced
// every activity row, terminal card and edit card with bare prose — the
// transcript claimed the model had simply answered, with no sign of the twenty
// tools it ran to get there. What the webview renders live is a pure function
// of (tool, args, result), so recording those three is enough to redraw the
// same cards on restore; see renderHistoryItem in media/main.js.
//
// The caps exist because this goes into .navy/chats/<id>.json, which the user
// keeps in their repo. Persisting raw tool output would put whole file bodies
// (read_file), whole diffs and whole search results into it, several times over.
const CARD_LOG_MAX = 60;             // cards recorded per turn
// The same call, with the same arguments and the same (or a failing) result,
// this many times, and an unattended background task stops itself.
const BG_REPEAT_LIMIT = 3;
// Commands kept as evidence for a /goal check and an auto-compaction record:
// the most recent ones, since on a long turn the run that matters is late.
const EVIDENCE_COMMANDS_MAX = 20;
// Rounds without an update_plan after which the plan is shown to the model
// again. Often enough to stop a long turn drifting from it, rare enough that
// the transcript does not fill with copies.
const PLAN_RESTATE_EVERY = 5;

// The three tool tiers (see _toolTier): what each is told, sent, and can
// unlock with request_more_tools. null schemas means "everything" (TOOLS_API).
const TIER_PROMPT = { core: TOOL_PROMPT_CORE, standard: TOOL_PROMPT_STANDARD, full: TOOL_PROMPT };
const TIER_API = { core: TOOLS_API_CORE, standard: TOOLS_API_STANDARD, full: null };

// Cards that wait for an answer, and the messages that retire them - see
// _trackPendingCard.
const PENDING_CARD_TYPES = new Set(['pendingDiff', 'pendingCommand', 'pendingQuestion']);
const RESOLVED_CARD_TYPES = new Set(['diffResolved', 'commandResolved', 'questionResolved']);

// delegate_task's sub-agent (see toolDelegateTask) gets every tool except the
// ones that would let it act behind the user's back or take over its parent:
// no questions (nobody is there to answer), no rewriting the parent's plan or
// the project memory, no delegating again. Withheld from its schema AND
// refused at dispatch, so a model that names one anyway is told no.
const TASK_AGENT_BLOCKED = new Set(['delegate_task', 'delegate_research', 'ask_user', 'update_plan',
  'remember', 'forget', 'request_more_tools', 'consult_specialist']);
const TASK_AGENT_API = TOOLS_API.filter(t => !TASK_AGENT_BLOCKED.has(t.function?.name));

// What a sub-agent's tool call actually did, read from the tool's own result
// (never from what the model says it did): the same success markers the
// main turn's change tracking uses.
const TASK_AGENT_WRITES = new Set(['write_file', 'apply_edit', 'edit_line', 'delete_line', 'insert_after_line']);
const TASK_AGENT_COMMANDS = new Set(['run_command', 'run_tests', 'run_project', 'start_process']);
function noteTaskAgentEffect(record, tool, result) {
  const r = typeof result === 'string' ? result : String(result ?? '');
  const a = tool.args || {};
  if (TASK_AGENT_WRITES.has(tool.name) && r.startsWith('Applied to') && a.path) record.touched.set(a.path, 'changed');
  else if (tool.name === 'delete_file' && r.startsWith('Deleted') && a.path) record.deleted.push(a.path);
  else if (tool.name === 'rename_file' && r.startsWith('Renamed') && a.to) record.touched.set(a.to, 'renamed');
  else if (tool.name === 'rename_symbol' && r.startsWith('Renamed')) record.touched.set(a.name || 'symbol', 'renamed');
  else if (TASK_AGENT_COMMANDS.has(tool.name)) {
    const m = /Exit code: (-?\d+)/.exec(r);
    record.commands.push({ cmd: String(a.command || a.filter || a.id || tool.name).slice(0, 200), exit: m ? Number(m[1]) : null });
  }
}
const TIER_WITHHELD = {
  core: WITHHELD_TOOLS.map(t => t.name),
  standard: [...BROWSER_TOOL_NAMES],
  full: [],
};
// The brief /playthrough seeds a turn with, in the panel and in CI alike.
const PLAYTHROUGH_PREFIX = '[SYSTEM — PLAYTHROUGH MODE]';
// Model families that reason before answering, for _turnTemperature. A miss
// is caught anyway once the model streams reasoning; this covers the first call.
const REASONING_MODEL_NAMES = /(deepseek-(?:r1|v3\.[1-9]|v4)|qwq|qwen3|gpt-oss|magistral|phi4-reasoning|exaone-deep|kimi-k\d|glm-[45]|thinking|reason)/i;
// How many times one turn may have its reasoning stopped for looping before
// Navy ends the turn rather than retrying.
const REASONING_LOOP_RETRIES = 1;
// Language-neutral signals about a request, for the decisions that used to
// hang on English words alone (see _promptRequestsFileAction and the open-file
// and retrieval gates in _askNavyTurn). File names and identifiers are written
// the same whatever language the request is in.
const FILE_NAME_RE = /[\w-]+\.(?:js|jsx|ts|tsx|mjs|cjs|json|py|rb|go|rs|java|kt|cs|cpp|cc|c|h|hpp|php|swift|vue|svelte|html|css|scss|md|yml|yaml|toml|sh|sql)\b/i;
const wordCount = (s) => String(s || '').trim().split(/\s+/).filter(Boolean).length;
// A file name, or an identifier shaped like code: camelCase, snake_case, a
// call like foo() or a dotted member like obj.method.
const namesCode = (s) => FILE_NAME_RE.test(s)
  || /\b[a-z]+[A-Z]\w*\b|\b\w+_\w+\b|\b\w+\(\)|\b[a-zA-Z]\w*\.[a-zA-Z]\w*\b/.test(String(s || ''));
// How much of a turn's diff the self-review shows the model. A turn that
// changed more than this is reviewed on what fits, and told the rest exists.
const SELF_REVIEW_DIFF_CHARS = 12000;
// The largest file a repeated read_file sends again rather than a stub.
const REPEAT_READ_MAX_CHARS = 6000;
// A provider error that means "this model takes no images".
const isImageRejection = (msg) => /does not support image|image input|images? (?:are|is) not supported|vision (?:is )?not supported|multimodal|no(?:t)? support(?:s)? images/i.test(String(msg || ''));
// Takes every image out of the conversation, leaving the text and a note.
// Returns how many messages it changed.
function stripImages(messages) {
  let n = 0;
  for (const m of messages) {
    if (!Array.isArray(m.content) || !m.content.some(p => p.type === 'image_url')) continue;
    const text = m.content.filter(p => p.type === 'text').map(p => p.text).join('\n');
    m.content = (text ? text + '\n' : '') + '[An image was here; this model cannot take images, so it was removed.]';
    n++;
  }
  return n;
}
const CARD_RESULT_MAX = 400;         // enough for any preview line the cards show
const CARD_TERM_RESULT_MAX = 4000;   // run_command/run_tests print real output in the card
// The only argument keys the cards actually display (addToolCallCard). Anything
// else — notably write_file's `content` and apply_edit's search/replace bodies —
// is deliberately dropped rather than truncated: it is never shown, and it is
// the single biggest thing that would bloat the file.
const CARD_ARG_KEYS = ['path','directory','query','command','filter','id','url','fact','name','from','to','start','end','line'];
const CARD_ARG_MAX = 200;

// Compact one executed tool call into something the webview can redraw.
// Pure — takes the raw result, returns the record, and never mutates its input.
function makeCardRecord(tool, args, result) {
  const slimArgs = {};
  for (const key of CARD_ARG_KEYS) {
    const v = args?.[key];
    if (v === undefined || v === null || v === '') continue;
    slimArgs[key] = typeof v === 'number' ? v : String(v).slice(0, CARD_ARG_MAX);
  }
  const raw = typeof result === 'string' ? result : String(result ?? '');
  const cap = (tool === 'run_command' || tool === 'run_tests') ? CARD_TERM_RESULT_MAX : CARD_RESULT_MAX;
  const record = { tool, args: slimArgs, result: raw.length > cap ? raw.slice(0, cap) : raw };
  // Truncating changes what the card would count ("3 lines" for a 900-line
  // file), so when anything is dropped the true sizes travel with the excerpt
  // and the preview uses those instead — see buildResultPreview.
  if (raw.length > cap) {
    record.full = {
      chars: raw.length,
      lines: raw.split('\n').length,
      filled: raw.split('\n').filter(l => l.trim()).length,
    };
  }
  return record;
}

// Per-project state that used to live as flat NavyCoderViewProvider instance
// fields (messages, checkpoints, isBusy, bgProcesses, …) — extracted so more
// than one project's state can be tracked at once without a switch clobbering
// whatever was live for the previous one. NavyCoderViewProvider exposes every
// field below as a getter/setter proxying to the ACTIVE session (see the
// property block right after its constructor), so every existing
// `this.messages`, `this.isBusy`, `this.checkpoints`, etc. call site
// elsewhere in this file keeps working completely unchanged — this class
// only changes WHERE that state physically lives, not how it's used.
//
// Identity is a generated `id`, NOT projectRoot — a tab ("New Chat") can
// exist before any project is assigned to it, and `projectRoot` is a plain
// mutable field on the session rather than its lookup key. MANY sessions can
// share the same projectRoot at once — the tab strip shows them as that
// project's own set of chats (children of the project, selected via the
// dropdown), each persisted to its OWN file under that project's .navy/
// directory (.navy/chats/<id>.json — see _ensureProjectChatsLoaded /
// saveProjectSession), so two chats on the same project never clobber each
// other's history the way a single shared session.json used to.
class Session {
  constructor(id, projectRoot) {
    this.id = id;
    this.projectRoot = projectRoot || '';
    this.lastReply = '';
    this.abortController = undefined;
    this.messages = [];
    this.pendingApprovals = new Map();
    this.pendingCommandApprovals = new Map();
    this.pendingQuestions = new Map();   // ask_user, waiting on an answer
    this.checkpoints = [];
    this.redoStack = []; // entries: { files: [{ filePath, text }] } — text as it was before the undo
    this.activeToolCall = null;
    this.messageQueue = [];   // queued prompts while a turn is in progress
    this.isBusy = false;
    this.currentTurnId = null;     // groups checkpoints for per-turn undo
    this.bgProcesses = new Map(); // id → { proc, stdout, stderr, exitCode }
    this.bgWorkers   = new Map(); // taskId → { ctrl: AbortController }
    this.bgWorkerId  = 0;
    // The /playthrough browser belongs to THIS chat, like its background
    // processes do: two tabs can each run a playthrough against their own site,
    // and clearing or closing one tab must not kill the other's browser (they
    // would otherwise also share one window.__navyRefs, so a snapshot in one
    // would invalidate the other's element refs).
    this.browser = null;
    // Chat-file write state. Writes are serialized per session and skipped when
    // nothing changed - see _writeChatFile for why both matter.
    this._writeInFlight = null;   // Promise while a write is running
    this._writeQueued = null;     // the single follow-up write chained behind it
    this._lastWrittenBody = null; // exact JSON last written, minus the timestamp
    // The prompt size the provider last reported for this chat. Only the Compact
    // button reads it, to estimate the bar until the next real figure arrives.
    this.lastContextUsed = 0;
    this.sessionDigest = '';
    // Learned chars-per-token for THIS conversation, and the previous call's
    // (chars, promptTokens) pair the next delta is measured against. In memory
    // only: it re-learns within a turn or two, and persisting a stale ratio
    // from a conversation whose content mix has since changed would be worse
    // than starting from the default. See _observeTokenRatio.
    this.charsPerToken = 0;
    this._cptSample = null;
    this._updated = ''; // ISO timestamp of the last save to this chat's own file — used to pick the most-recent chat when reactivating a project
    // Token usage from delegate_research sub-agent calls made DURING the
    // current turn — reset at the start of each turn, folded into that
    // turn's meta.tokens at the end (see toolDelegateResearch/_askNavyTurn).
    // Session-scoped (not a local var in _askNavyTurn) because
    // toolDelegateResearch is a separate method with no other channel back
    // into the turn's own token accounting.
    this.subAgentTokens = { prompt: 0, completion: 0 };
    // Sub-agents running RIGHT NOW in this chat. Delegation is parallel-safe, so
    // a model can fan several investigations out at once — this is what keeps
    // that bounded. See MAX_CONCURRENT_DELEGATIONS.
    this._activeDelegations = 0;
    // The current task plan: [{ step, status }]. Belongs to a chat, persists
    // with it, and is reset at the start of each turn — see src/plan.js.
    this.plan = [];
    this.planTurnId = null;
    // The /goal this chat is working toward, or null - see src/goal.js.
    // Persists with the chat; a goal saved mid-run comes back paused.
    this.goal = null;
    // The model the currently-running turn was invoked with (the picker's
    // choice arrives per-request, so it can differ from navy.model). Read by
    // tools that make their own model calls — see toolDelegateResearch.
    this.activeModel = '';
    // Provider-fallback notices raised during the current turn, folded into
    // that turn's persisted reply text at the end — see _announceFallback.
    this.fallbackNotices = [];
    this._checkpointTurnId = undefined;
    this._heartbeat = undefined;
    this._watchdog = undefined;
    this._cpSaveTimer = undefined;
    // Write-lock, gutter-decoration ranges, and embeddings/repo-map/
    // .gitignore/relevance caches all live on the PROVIDER, keyed by
    // project root (see _projectCaches / the _proj getter) — not here. They
    // mirror shared on-disk/filesystem state (and, for the write-lock, a
    // shared invariant — no two writes to the same file at once) that's the
    // same for every chat on a project, so they must be shared across
    // sibling sessions, not duplicated per chat.
  }
}

class NavyCoderViewProvider {
  constructor(context) {
    this.context = context;
    this.view = undefined;
    this.sessions = new Map(); // generated id → Session; lets more than one tab's state exist at once
    // Restore the last picked project root (persisted via navy.projectRoot) so the
    // project choice survives window reloads. Scope matters: the workspace-level value
    // always applies, but the global value is only trusted when NO workspace is open —
    // otherwise a root saved in a folderless window would leak into every workspace.
    // Precedence: what Navy remembered for THIS workspace, then navy.projectRoot
    // as a user-set override (and as the upgrade path — a value written by
    // 0.2.6 or earlier is still picked up here, so nobody loses their project
    // when they update). workspaceState is inherently per-workspace, so unlike
    // the old inspect()-based logic there is no way for a root chosen in a
    // folderless window to leak into an unrelated workspace.
    const folderPaths = (vscode.workspace.workspaceFolders || []).map(f => f.uri.fsPath);
    const savedRoot = String(context.workspaceState?.get(WS_LAST_PROJECT_ROOT) || '')
      || String(vscode.workspace.getConfiguration('navy').get('projectRoot', '') || '');
    // The saved root must still exist AND belong to the folders open right now.
    // Without the second check, a root left over from a different project makes
    // the chat silently operate on a project that isn't open, forcing the user to
    // fix it by hand in the picker every time they open that folder.
    const initialRoot = (savedRoot && fs.existsSync(savedRoot) && rootBelongsToWorkspace(savedRoot, folderPaths))
      ? savedRoot
      : '';
    const initialId = this.generateId();
    this.sessions.set(initialId, new Session(initialId, initialRoot));
    this.activeSessionId = initialId;
    this._bootstrapSessionId = initialId; // identifies ONLY this constructor-created placeholder — see _activateProjectRoot's cleanup, which must never sweep up a deliberately-created empty "+" tab
    this._loadedChatRoots = new Set(); // roots whose .navy/chats/ has been read from disk this window — read once, then trust in-memory state
    this._orphanCheckedRoots = new Set(); // roots already checked for leftover persisted background processes this window — see _checkOrphanedBgProcesses
    this._lastActiveByRoot = new Map(); // projectRoot -> sessionId, so re-selecting a project resumes whichever of its chats you were last on
    this._projectCaches = new Map(); // projectRoot -> { embedIndexCache, embedInFlight, embedUnavailable, embedSaveTimer, repoMapCache, relCache, gitIgnoredCache } — shared across every chat on that project, see the _proj getter
    // The window Navy actually uses: sent as num_ctx to Ollama, and the
    // denominator of the context-fill gauge. Derived from modelContextMax and
    // the user's navy.contextWindow choice — see _applyContextWindow. Tied to
    // the active model, not a project.
    this.modelContextLength = null;
    this.modelContextMax = null; // the largest window the ACTIVE model reports, before the user's choice is applied
    // Restore the persisted thinking level so the choice survives window reloads.
    this.thinkingLevel = normalizeThinkingLevel(vscode.workspace.getConfiguration('navy').get('thinkingLevel', 'medium'));
    this.statusBarItem = null; // set by activate() after construction
    this.log = null; // set by activate() → Navy Coder output channel; safe to call before
    this.mcp = new McpManager((line) => this.log?.(line)); // external MCP tool servers — shared across all sessions, config is global
    this.dictation = null; // DictationBridge while a voice session is open; see startDictation()
    this.gutterDecorationType = vscode.window.createTextEditorDecorationType({
      backgroundColor: new vscode.ThemeColor('diffEditor.insertedLineBackground'),
      isWholeLine: true,
      overviewRulerColor: new vscode.ThemeColor('gitDecoration.addedResourceForeground'),
      overviewRulerLane: vscode.OverviewRulerLane.Left,
    });
  }

  // ── Active-session field proxies ─────────────────────────────────────────
  // Every getter/setter below reads/writes the ACTIVE Session object instead
  // of a flat field on `this`. `_session` lazily creates a blank one if
  // somehow missing (defensive — activeSessionId should always name a real
  // entry in `this.sessions` once the constructor has run).
  get _session() {
    // A turn/background-task running inside sessionContext.run(...) keeps
    // resolving to the session it STARTED with, even after the user switches
    // the visible tab to a different one — only code running outside any
    // such context (webview message handlers reacting to whatever tab is
    // currently on-screen) falls back to the live activeSessionId.
    const ctxId = sessionContext.getStore();
    const key = ctxId !== undefined ? ctxId : this.activeSessionId;
    let s = this.sessions.get(key);
    if (!s) { s = new Session(key, ''); this.sessions.set(key, s); }
    return s;
  }

  get projectRoot() { return this._session.projectRoot; }
  set projectRoot(root) {
    // A plain field mutation on the ACTIVE tab — session identity is a
    // generated id (see the Session class), independent of which project a
    // tab is pointed at, so assigning here never switches tabs or creates a
    // new one. "Switch to a different EXISTING tab" is done by assigning
    // activeSessionId directly (see switchSessionTab), and "point Navy at a
    // root, reusing an existing tab for it if one already has it" is
    // _switchProjectRoot's job, not this setter's.
    this._session.projectRoot = root || '';
  }

  get lastReply() { return this._session.lastReply; }
  set lastReply(v) { this._session.lastReply = v; }
  get abortController() { return this._session.abortController; }
  set abortController(v) { this._session.abortController = v; }
  get messages() { return this._session.messages; }
  set messages(v) { this._session.messages = v; }
  get pendingApprovals() { return this._session.pendingApprovals; }
  set pendingApprovals(v) { this._session.pendingApprovals = v; }
  get pendingCommandApprovals() { return this._session.pendingCommandApprovals; }
  set pendingCommandApprovals(v) { this._session.pendingCommandApprovals = v; }
  get pendingQuestions() { return this._session.pendingQuestions; }
  set pendingQuestions(v) { this._session.pendingQuestions = v; }
  get checkpoints() { return this._session.checkpoints; }
  set checkpoints(v) { this._session.checkpoints = v; }
  get redoStack() { return this._session.redoStack; }
  set redoStack(v) { this._session.redoStack = v; }
  get activeToolCall() { return this._session.activeToolCall; }
  set activeToolCall(v) { this._session.activeToolCall = v; }
  get messageQueue() { return this._session.messageQueue; }
  set messageQueue(v) { this._session.messageQueue = v; }
  get isBusy() { return this._session.isBusy; }
  set isBusy(v) { this._session.isBusy = v; }
  get currentTurnId() { return this._session.currentTurnId; }
  set currentTurnId(v) { this._session.currentTurnId = v; }
  get bgProcesses() { return this._session.bgProcesses; }
  set bgProcesses(v) { this._session.bgProcesses = v; }
  // Project-scoped, not session-scoped: two sibling chats on the SAME
  // project can each run a turn/background task at once, and both may
  // mutate files — the lock has to serialize across ALL of a project's
  // chats, not just within one, or two chats' writes to the same file can
  // interleave and corrupt it. See _proj.
  get _writeLock() { return this._proj.writeLock; }
  set _writeLock(v) { this._proj.writeLock = v; }
  get bgWorkers() { return this._session.bgWorkers; }
  set bgWorkers(v) { this._session.bgWorkers = v; }
  get bgWorkerId() { return this._session.bgWorkerId; }
  set bgWorkerId(v) { this._session.bgWorkerId = v; }
  // Project-scoped, not session-scoped: gutter marks reflect real edits on
  // disk, which exist regardless of which of a project's chats made them.
  // Session-scoping this meant a sibling chat writing to a shared file
  // would call applyGutterDecorations with ITS OWN (mostly empty)
  // editedRanges map, wiping out the gutter marks another chat had just set
  // for that same file/editor.
  get editedRanges() { return this._proj.editedRanges || (this._proj.editedRanges = new Map()); }
  set editedRanges(v) { this._proj.editedRanges = v; }
  get plan() { return this._session.plan; }
  set plan(v) { this._session.plan = v; }
  get planTurnId() { return this._session.planTurnId; }
  set planTurnId(v) { this._session.planTurnId = v; }
  get charsPerToken() { return this._session.charsPerToken; }
  set charsPerToken(v) { this._session.charsPerToken = v; }
  get _cptSample() { return this._session._cptSample; }
  set _cptSample(v) { this._session._cptSample = v; }
  get sessionDigest() { return this._session.sessionDigest; }
  set sessionDigest(v) { this._session.sessionDigest = v; }
  get subAgentTokens() { return this._session.subAgentTokens; }
  set subAgentTokens(v) { this._session.subAgentTokens = v; }
  get _checkpointTurnId() { return this._session._checkpointTurnId; }
  set _checkpointTurnId(v) { this._session._checkpointTurnId = v; }
  get _heartbeat() { return this._session._heartbeat; }
  set _heartbeat(v) { this._session._heartbeat = v; }
  get _watchdog() { return this._session._watchdog; }
  set _watchdog(v) { this._session._watchdog = v; }
  get _cpSaveTimer() { return this._session._cpSaveTimer; }
  set _cpSaveTimer(v) { this._session._cpSaveTimer = v; }

  // Embeddings/repo-map/.gitignore caches are keyed by PROJECT ROOT, not by
  // chat session — they mirror a single shared on-disk file
  // (.navy/embeddings.json) and filesystem state that's the same regardless
  // of which of a project's chats is asking. Session-scoping these (as they
  // were before) meant two sibling chats on the same project each kept
  // their OWN copy of the embedding index and their OWN in-flight/
  // rate-limit guards — so both could kick off redundant embedding calls at
  // once (exactly what _embedInFlight exists to prevent), and whichever
  // chat's debounced save fired last would silently overwrite the other's
  // additions to the shared embeddings.json.
  get _proj() { return this._projCacheFor(this.projectRoot); }

  // Same lookup as _proj, but for an EXPLICIT root rather than the active
  // session's — needed by anything that takes `root` as its own parameter
  // (the bg-process manifest lock below) rather than always meaning "the
  // currently active tab's project", which may differ or may no longer be
  // active at all by the time an async continuation (e.g. a persisted
  // process's exit handler, which can fire long after its own tab closed)
  // actually runs.
  _projCacheFor(root) {
    let p = this._projectCaches.get(root);
    if (!p) {
      p = { writeLock: Promise.resolve(), lastTouched: Date.now() };
      this._projectCaches.set(root, p);
      // Stamped BEFORE evicting, and the entry is exempted by root below:
      // eviction sorts on `lastTouched || 0`, so an unstamped brand-new entry
      // sorted as the OLDEST and became the first thing thrown away — the
      // exact inverse of the intent. That mattered for real: _withBgManifestLock
      // asks for the cache of a root with no open session (a persisted
      // process's exit handler firing after its tab closed), then stores the
      // lock on the object it got back — which, once evicted, is detached, so
      // the next writer creates a fresh entry with no lock and manifest writes
      // stop being serialized at all.
      this._evictStaleProjectCaches(root);
    } else {
      p.lastTouched = Date.now();
    }
    return p;
  }

  // ── Cache invalidation on real file changes ────────────────────────────────
  // The repo map, relevance and gitignore caches used to expire purely on time
  // (30s/30s/60s). That is not a performance tuning choice, it is a correctness
  // one: inside that window Navy answers from a snapshot of a file that has
  // since changed — including files IT just edited, and files the user changed
  // in the editor while a turn was running. Time never told us anything about
  // whether the answer was still true; the filesystem does.
  //
  // One watcher for the whole window rather than one per project: an event is
  // matched back to whichever cached project contains the path, so multi-root
  // workspaces and sibling chats on different projects are covered without
  // re-creating anything when the active project changes.
  _startFileWatcher() {
    if (this._fileWatcher) return this._fileWatcher;
    if (typeof vscode.workspace.createFileSystemWatcher !== 'function') return null;
    const watcher = vscode.workspace.createFileSystemWatcher('**/*');
    watcher.onDidCreate((uri) => this._invalidatePathCaches(uri?.fsPath, 'create'));
    watcher.onDidChange((uri) => this._invalidatePathCaches(uri?.fsPath, 'change'));
    watcher.onDidDelete((uri) => this._invalidatePathCaches(uri?.fsPath, 'delete'));
    this._fileWatcher = watcher;
    return watcher;
  }

  // Invalidation is deliberately just three assignments — everything here is
  // rebuilt lazily on next use, so a `git checkout` firing thousands of events
  // costs three writes each and no work at all until something asks again.
  _invalidatePathCaches(fsPath, kind = 'change') {
    if (!fsPath) return;
    // Navy writes into .navy/ continuously (chats, background logs, the
    // embedding index) and node_modules/dist churn on every install or build.
    // Reacting to those would invalidate on our own writes, permanently — a
    // watcher that never lets a cache live is worse than no cache. Reuses the
    // walker's own skip list so the two can't disagree about what counts as
    // project content.
    for (const segment of String(fsPath).split(/[\\/]+/)) {
      if (RELEVANCE_SKIP_DIRS.has(segment)) return;
    }
    // The project index takes the change on its next query (src/retrieval.js).
    this._noteLexicalChange(fsPath);
    const isGitignore = /(^|[\\/])\.gitignore$/.test(fsPath);
    for (const [root, cache] of this._projectCaches) {
      if (!root || !(fsPath === root || fsPath.startsWith(root + path.sep))) continue;
      cache.repoMapCache = null;
      cache.relCache = null;
      // Editing a file cannot change whether git ignores it — only the rules
      // changing, or the file appearing/disappearing, can. Recomputing this one
      // shells out to git, so it is left alone for the common case.
      if (isGitignore || kind === 'create' || kind === 'delete') cache.gitIgnoredCache = null;
    }
  }

  // Keeps _projectCaches bounded — without this it grows by one entry for
  // every distinct project root ever visited in this window, for the rest of
  // the window's life, holding onto that project's embedding vectors/repo-map/
  // relevance caches long after the user has moved on. Only ever evicts a
  // root with NO currently-open chat tab anywhere in this window: that's
  // exactly the condition under which no turn or background task could be
  // touching its write lock, so this can never race a real write — a write
  // already in flight keeps its own reference to the writeLock it captured
  // regardless of whether the Map entry still exists, and a NEW write can
  // only start once a session for that root exists again, which is precisely
  // what "currently-open" rules out. embedSaveTimer is cleared, not flushed,
  // on eviction — the same tradeoff dispose() already makes on full shutdown.
  _evictStaleProjectCaches(protectRoot) {
    if (this._projectCaches.size <= PROJECT_CACHE_CAP) return;
    const openRoots = new Set([...this.sessions.values()].map(s => s.projectRoot).filter(Boolean));
    const evictable = [...this._projectCaches.entries()]
      .filter(([root]) => !openRoots.has(root) && root !== protectRoot)
      .sort((a, b) => (a[1].lastTouched || 0) - (b[1].lastTouched || 0)); // oldest-touched first
    let over = this._projectCaches.size - PROJECT_CACHE_CAP;
    for (const [root, cache] of evictable) {
      if (over <= 0) break;
      clearTimeout(cache.embedSaveTimer);
      this._projectCaches.delete(root);
      over--;
    }
  }
  get _embedIndexCache() { return this._proj.embedIndexCache; }
  set _embedIndexCache(v) { this._proj.embedIndexCache = v; }
  get _embedInFlight() { return this._proj.embedInFlight; }
  set _embedInFlight(v) { this._proj.embedInFlight = v; }
  get _embedUnavailable() { return this._proj.embedUnavailable; }
  set _embedUnavailable(v) { this._proj.embedUnavailable = v; }
  get _embedSaveTimer() { return this._proj.embedSaveTimer; }
  set _embedSaveTimer(v) { this._proj.embedSaveTimer = v; }
  get _repoMapCache() { return this._proj.repoMapCache; }
  set _repoMapCache(v) { this._proj.repoMapCache = v; }
  get _relCache() { return this._proj.relCache; }
  set _relCache(v) { this._proj.relCache = v; }
  get _gitIgnoredCache() { return this._proj.gitIgnoredCache; }
  set _gitIgnoredCache(v) { this._proj.gitIgnoredCache = v; }

  async resolveWebviewView(webviewView) {
    this.view = webviewView;
    // Auto-tag every outgoing message with the session it belongs to — reads
    // sessionContext first (so a background turn's messages stay tagged with
    // ITS session even after the user switches tabs), falling back to
    // whichever tab is currently on-screen for everything else (settings,
    // model list, and other UI-driven messages with no running turn behind
    // them). Wrapping the ONE postMessage call here, instead of editing every
    // one of the ~150 `this.view.webview.postMessage(...)` call sites
    // elsewhere in this file, keeps every existing call site unchanged —
    // same trick as the Session getter/setter proxies above.
    const realPostMessage = webviewView.webview.postMessage.bind(webviewView.webview);
    webviewView.webview.postMessage = (message) => {
      const sessionId = sessionContext.getStore() ?? this.activeSessionId;
      const session = this.sessions.get(sessionId);
      // Diff cards, approval cards and reasoning are drawn from their own
      // messages rather than from tool results, so they are recorded into the
      // running turn here, where every one of them passes - see
      // src/transcript-cards.js. Recording can never stop the message itself.
      // A card drawn again on a tab switch (replay) is already recorded.
      if (!message?.replay) { try { recordTranscriptCard(session, message); } catch {} }
      // Cards still waiting for you, kept per chat: a chat in another tab (a
      // /goal working in its own tab, say) can ask while you are elsewhere, and
      // the panel drops what is not for the tab on screen. Switching to that
      // tab draws them again, and you are told one is waiting.
      try { this._trackPendingCard(session, sessionId, message); } catch {}
      return realPostMessage({ sessionId, ...message });
    };

    webviewView.webview.options = {
      enableScripts: true,
      // The profile folder as well: that is where /playthrough's screenshots
      // are kept, and the panel shows them (src/screenshots.js).
      localResourceRoots: [this.context.extensionUri, vscode.Uri.file(navyDataHome())],
    };

    webviewView.webview.html = this.getHtml(webviewView.webview);

    // Cancel all pending approvals when the panel is closed so awaiting promises resolve.
    // Dictation goes with it: with no panel there is nowhere for the words to
    // land, and an open microphone port must not outlive its only consumer.
    webviewView.onDidDispose(() => {
      this.cancelAllPendingApprovals();
      this.stopDictation('panel closed');
      this._disposeAllBrowsers(); // no panel to watch any playthrough — close every window
    });

    webviewView.webview.onDidReceiveMessage(async (message) => {
      switch (message.type) {
        case 'ready':
          // Webview script is live — send all startup state now so nothing is dropped.
          this.sendActiveFile();
          await this.loadModels();
          this.sendApprovalMode();
          this.sendSettings();
          this.view?.webview.postMessage({ type: 'thinkingLevel', level: this.thinkingLevel });
          if (!this.projectRoot) await this._restoreLastProject();
          if (this.projectRoot) await this._activateProjectRoot(this.projectRoot);
          await this.sendWorkspaceFolders();
          await this.loadProjectSession();
          this._sendSessionList();
          await this.sendSlashCommands();
          // Say plainly when tools are restricted, rather than letting the user
          // discover it by watching every command get refused.
          if (!workspaceIsTrusted()) {
            this.view?.webview.postMessage({ type: 'restrictedMode' });
          }
          break;
        case 'newSessionTab':
          await this.openNewSessionTab();
          break;
        case 'switchSessionTab':
          await this.switchSessionTab(message.sessionId || '');
          break;
        case 'closeSessionTab':
          await this.closeSessionTab(message.sessionId || '');
          break;
        case 'ask':
          // A question is waiting: what was just typed IS the answer. Queuing it
          // instead would park it behind the very turn that is waiting for it.
          if (this.answerPendingQuestion(message.prompt)) {
            this.view?.webview.postMessage({ type: 'answeredByTyping', id: message.queueId || '' });
            break;
          }
          await this.askNavy(message.prompt, Boolean(message.includeContext), message.model, message.attachedFiles, message.images || [], message.queueId || '',
            { continues: Boolean(message.continues) });
          break;
        case 'answerQuestion':
          this.resolveQuestion(message.id, message.answer || null);
          break;
        case 'cancelQueued':
          this.cancelQueuedMessage(message.id || '');
          break;
        case 'stop':
          // Stop means stop everything — including prompts waiting in the queue,
          // otherwise the next queued message fires the instant the abort lands.
          // The webview is told WHICH prompts were dropped, not just that the
          // count is now zero: each one is already sitting in the transcript as
          // a user bubble, and leaving those looking sent is the same lie that
          // cancelling one by hand has to avoid.
          this._dropQueuedMessages();
          this.abortController?.abort();
          this.cancelPendingApprovals();
          break;
        case 'insertLastReply':
          await this.insertLastReply();
          break;
        case 'insertCode':
          await this.insertCode(message.text);
          break;
        case 'applyCode':
          await this.applyCode(message.text, message.path);
          break;
        case 'approveDiff':
          await this.resolveApproval(message.id, true);
          break;
        case 'rejectDiff':
          await this.resolveApproval(message.id, false);
          break;
        case 'approveCommand':
          // "Allow for this goal" on a scope card: the hosts it named stop
          // asking for the rest of the goal - see _goalScopeGate.
          if (message.allowHosts) this._allowGoalHosts(message.id);
          this.resolveCommandApproval(message.id, true);
          break;
        case 'rejectCommand':
          this.resolveCommandApproval(message.id, false);
          break;
        case 'undoLast':
          await this.undoLastCheckpoint();
          break;
        case 'redoLast':
          await this.redoLast();
          break;
        case 'clear':
          this.clearChat();
          break;
        case 'getModels':
          await this.loadModels(true); // explicit refresh — bypass the cache
          break;
        case 'setModel':
          await this.setModel(message.model);
          break;
        case 'getSpecialistModels':
          await this.getSpecialistModels(message.provider);
          break;
        case 'setApprovalMode': {
          // Which gate is being changed. Defaults to the file-edit one so an
          // older webview (or a test posting the pre-0.3.1 message shape) still
          // means what it used to, rather than silently switching execution on.
          const key = message.scope === 'command' ? 'commandApproval' : 'approvalMode';
          if (message.mode === 'auto-approve') {
            // Confirm against what THIS switch actually grants. The old single
            // warning listed edits and commands together, which was accurate
            // only because one setting really did control both — now that they
            // are separate, saying "run commands" while flipping the file-edit
            // gate would be the same conflation in the opposite direction.
            const pick = await vscode.window.showWarningMessage(
              key === 'commandApproval'
                ? 'Enable auto-approve for COMMANDS? Navy will run shell commands, start background processes, and call MCP tools WITHOUT asking. Their effects are not contained to the project and cannot be undone.'
                : 'Enable auto-approve for FILE CHANGES? Navy will write, delete and rename files in this project WITHOUT showing you a diff first. Commands are unaffected — see navy.commandApproval.',
              { modal: true },
              'Enable'
            );
            if (pick !== 'Enable') { this.sendApprovalMode(); break; } // revert the dropdown
          }
          await vscode.workspace.getConfiguration('navy').update(key, message.mode, vscode.ConfigurationTarget.Global);
          this.sendApprovalMode();
          break;
        }
        case 'runProjectAudit':
          await this.runProjectAudit(Boolean(message.deep));
          break;
        case 'runPlaythrough':
          await this.runPlaythrough(String(message.url || ''), message.queueId || '');
          break;
        case 'runGoal':
          await this.runGoal(String(message.arg || ''), message.queueId || '', {
            includeContext: message.includeContext !== false,
            model: message.model || null,
            attachedFiles: Array.isArray(message.attachedFiles) ? message.attachedFiles : [],
            images: Array.isArray(message.images) ? message.images : [],
            attachedText: String(message.attachedText || ''),
          });
          break;
        case 'goalAction':
          await this.goalAction(String(message.action || ''), { includeContext: message.includeContext !== false });
          break;
        case 'reviewSlashCommand': {
          // Approving runs it immediately: the user typed the command, read the
          // prompt and said yes, and making them type it a second time would
          // teach them to approve without reading in order to get on with it.
          const approved = await this.reviewSlashCommand(message.cmd);
          if (!approved || approved.unreviewed) break;   // declined, or approved once and re-checked
          const template = String(approved.prompt || '');
          const args = String(message.args || '').trim();
          const expanded = template.includes('$ARGUMENTS')
            ? template.split('$ARGUMENTS').join(args)
            : (args ? template.trimEnd() + ' ' + args : template);
          await this.askNavy(expanded, true, null, [], []);
          break;
        }
        case 'runMcpPrompt': {
          // The server's template becomes the user's message. Deliberately a
          // normal turn from there on: an MCP prompt is a shortcut for typing
          // something, not a different kind of request, and everything
          // downstream — history, approval, undo — should treat it that way.
          const p = this.mcp?.listPrompts?.().find(x => x.server === message.server && x.name === message.name);
          const argNames = (p?.arguments || []).map(a => a.name).filter(Boolean);
          // MCP prompt arguments are named, and a slash command gives us one
          // string. The first named argument takes the whole of it, which is
          // what nearly every prompt in the ecosystem expects; anything more
          // structured is a job for the server's own tool.
          const args = {};
          if (argNames.length && message.args) args[argNames[0]] = message.args;
          const text = await this.mcp.getPrompt(message.server, message.name, args);
          if (typeof text === 'string' && text.startsWith('Error:')) {
            this.view?.webview.postMessage({ type: 'error', message: text });
            break;
          }
          await this.askNavy(text, message.includeContext !== false, null, [], []);
          break;
        }
        case 'rewindTo':
          await this.confirmAndRewind(Number(message.index));
          break;
        case 'compactContext':
          await this.compactContext();
          break;
        case 'copy':
          await vscode.env.clipboard.writeText(message.text || '');
          break;
        // The webview runs in its own renderer, so when the panel stalls nothing
        // appears in the extension host log — which makes "Navy froze" almost
        // impossible to diagnose from the outside. The webview reports slow
        // renders here so they land in the Navy Coder output channel instead.
        case 'perfWarning': {
          const line = `webview ${message.ms}ms | ${message.chars} chars | ${message.mode || ''}`;
          this.log?.(line);
          // A stall is the thing we've been unable to catch, so make it
          // impossible to miss rather than burying it in the output channel.
          if (String(message.mode || '').startsWith('STALL')) {
            this.outputChannelShow?.();
          }
          break;
        }
        case 'runCommand':
          // Defense in depth: the webview renders model output, so never let it invoke
          // arbitrary VS Code commands (e.g. terminal.sendSequence → shell execution).
          if (message.command && /^navy\.[a-zA-Z]+$/.test(message.command)) {
            vscode.commands.executeCommand(message.command);
          }
          break;
        case 'openFolder':
          await this.openFolder();
          break;
        case 'getWorkspaceFolders':
          await this.sendWorkspaceFolders();
          break;
        case 'setProjectRoot':
          // Never switch roots while a turn is running — executing tools resolve
          // paths against this.projectRoot live, so edits would land in the wrong project.
          // Only a folder open in this window, or one inside it: the root is
          // where file tools are contained (see resolveWorkspacePath).
          if (this._refuseIfBusy() || (message.root && !rootBelongsToWorkspace(message.root, (vscode.workspace.workspaceFolders || []).map(f => f.uri.fsPath)))) {
            await this.sendWorkspaceFolders(); // re-send current root so the dropdown reverts
            break;
          }
          await this._switchProjectRoot(message.root || '');
          break;
        case 'openCatalogProject':
          await this.openCatalogProject(message.root || '');
          break;
        case 'forgetProjects':
          await this.forgetProjectsFromList();
          break;
        case 'setThinkingLevel':
          this.setThinkingLevel(message.level);
          break;
        case 'setContextWindow':
          await this.setContextWindow(message.tokens);
          break;
        case 'clearMemory': {
          const pick = await vscode.window.showWarningMessage(
            'Clear all project memories? This cannot be undone.',
            { modal: true },
            'Clear All'
          );
          if (pick === 'Clear All') await this.toolForget('');
          break;
        }
        case 'getMemory': {
          const mem = await this.loadProjectMemory();
          this.view?.webview.postMessage({ type: 'memoryUpdated', memory: mem });
          break;
        }
        case 'getWorkspaceFiles': {
          try {
            const uris = await vscode.workspace.findFiles('**/*', '**/node_modules/**', 300);
            const files = uris.map(u => u.fsPath).sort();
            this.view?.webview.postMessage({ type: 'workspaceFiles', files });
          } catch {
            this.view?.webview.postMessage({ type: 'workspaceFiles', files: [] });
          }
          break;
        }
        case 'getWorkspaceSymbols': {
          try {
            const syms = await vscode.commands.executeCommand('vscode.executeWorkspaceSymbolProvider', message.query || '');
            const items = (syms || []).slice(0, 12).map(s => ({
              name: s.name,
              kind: vscode.SymbolKind[s.kind] || 'Symbol',
              file: vscode.workspace.asRelativePath(s.location.uri),
              line: s.location.range.start.line + 1,
              fsPath: s.location.uri.fsPath,
            }));
            this.view?.webview.postMessage({ type: 'workspaceSymbols', symbols: items });
          } catch { this.view?.webview.postMessage({ type: 'workspaceSymbols', symbols: [] }); }
          break;
        }
        case 'exportConversation':
          // Built here from the saved chat, whatever the webview sends - it only
          // ever holds part of a long conversation. See _exportMarkdown.
          await this.exportConversation();
          break;
        case 'reviewPR':
          await this.generatePRReview();
          break;
        case 'startBackgroundTask': {
          if (this.bgWorkers.size >= 5) {
            this.view?.webview.postMessage({ type: 'error', message: 'Too many background tasks running (max 5). Wait for one to finish first.' });
            break;
          }
          const taskId = 'bg-' + (++this.bgWorkerId);
          this.view?.webview.postMessage({ type: 'bgTaskUpdate', taskId, status: 'start', prompt: message.prompt });
          // Intentionally not awaited — runs in parallel with the main chat.
          this.runBackgroundTask(taskId, message.prompt);
          break;
        }
        case 'killBackgroundTask': {
          const worker = this.bgWorkers.get(message.taskId);
          if (worker) worker.ctrl.abort();
          break;
        }
        case 'killBgProcess':
          // The Stop button on a background-process panel. Routed through the
          // same tool the model uses, so manifest cleanup and the bgProcessDone
          // notification happen identically either way.
          if (message.id) await this.toolKillProcess(message.id);
          break;
        case 'stopRestoredProcess': {
          // A process from a PREVIOUS session: this window never had a handle
          // on it, so it cannot go through toolKillProcess — it is identified
          // by its task path and re-verified against the manifest before
          // anything is signalled.
          const root = message.root || this.projectRoot;
          if (root && message.taskPath) {
            const note = await this.stopRestoredProcess(root, message.taskPath);
            if (note) this.view?.webview.postMessage({ type: 'statusText', text: note });
          }
          break;
        }
        case 'showRestoredLog': {
          // "Show output" on a recovered row. The log is the only thing left of
          // a process this window never owned, and it is a real file on disk.
          const root = message.root || this.projectRoot;
          const list = root ? await this._readBgManifest(root) : [];
          const rec = list.find(r => (r.taskPath || this._taskPathFor(root, r.id)) === message.taskPath);
          if (rec?.logPath) {
            try {
              const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(rec.logPath));
              await vscode.window.showTextDocument(doc, { preview: true });
            } catch (e) {
              vscode.window.showWarningMessage('Could not open that log: ' + e.message);
            }
          }
          break;
        }
        case 'openImage':
          // "Open in editor" on a screenshot: the editor's own image viewer
          // zooms and pans, which a card in a narrow panel cannot.
          await this.openImageFile(message.file || '');
          break;
        case 'openDiffFile':
          // "Open in editor" on a diff card — the card can only ever show a
          // truncated view of a large change, and it used to say "use the
          // editor diff view" with no way to get there.
          if (message.path) {
            try {
              const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(message.path));
              await vscode.window.showTextDocument(doc, { preview: false });
            } catch (e) {
              vscode.window.showWarningMessage(`Navy: could not open ${path.basename(message.path)} — ${e.message}`);
            }
          }
          break;
        case 'stopRunProject': {
          const entry = this.bgProcesses.get('__run_project__');
          if (entry?.proc) {
            // Kill the full process tree (cmd.exe + npm + node on Windows, process group on Unix).
            // The proc.on('close') handler in toolRunProject will send runProjectStopped once dead.
            this._killProcessTree(entry.proc);
          } else {
            // No process running — acknowledge immediately.
            this.view?.webview.postMessage({ type: 'runProjectStopped', exitCode: 0 });
          }
          break;
        }
        case 'openUrl': {
          // http(s) only. The URL comes from text a project's own dev server
          // printed, and openExternal hands any other scheme to the OS: a file:
          // URI opens (on Windows, runs) the file it names, and custom protocol
          // handlers reach whatever app registered them.
          let uri = null;
          try { uri = vscode.Uri.parse(String(message.url || ''), true); } catch { /* not a URL */ }
          if (uri && (uri.scheme === 'http' || uri.scheme === 'https')) vscode.env.openExternal(uri);
          break;
        }
        case 'dictate':
          await this.startDictation();
          break;
        case 'dictateStop':
          this.stopDictation('cancelled');
          break;
        case 'getSettings':
          await this.sendSettings();
          break;
        case 'getSlashCommands':
          await this.sendSlashCommands();
          break;
        case 'newSlashCommand':
          await this.createSlashCommand();
          break;
        case 'openSlashCommand':
          // Validated, not taken on trust — see _commandNameForFile.
          if (this._commandNameForFile(message.file)) {
            const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(message.file));
            await vscode.window.showTextDocument(doc, { preview: false });
          }
          break;
        case 'deleteSlashCommand':
          await this.deleteSlashCommand(message.file);
          break;
        // The settings panel carries the eleven settings you change while
        // working; the rest are edited in VS Code's own UI. Filtering on
        // 'navy.' opens it already scoped to this extension.
        case 'openVsSettings':
          await vscode.commands.executeCommand('workbench.action.openSettings', 'navy.');
          break;
        // Offered from the no-models notice. Same routine as the Command
        // Palette entry, so there is one diagnosis to keep correct.
        case 'testProvider':
          await this.testProviderConnection();
          break;
        case 'saveSettings': {
          const cfg = vscode.workspace.getConfiguration('navy');
          const s = message.settings || {};
          const T = vscode.ConfigurationTarget.Global;
          if (s.provider   !== undefined) await cfg.update('provider',          s.provider,          T);
          if (s.host       !== undefined) await cfg.update('host',              s.host,              T);
          if (s.ollamaMode !== undefined) await cfg.update('ollamaMode',        s.ollamaMode,        T);
          // Never store a masked display value ('ab12••••cd34') back into secrets.
          if (s.apiKey !== undefined && !String(s.apiKey).includes('••••')) {
            // cfg is a snapshot — cfg.get('provider') would return the PRE-update value.
            // Use the provider from this same save payload when present.
            const currentProvider = s.provider !== undefined ? s.provider : cfg.get('provider', 'ollama');
            await this.context.secrets.store('navy.apiKey.' + currentProvider, s.apiKey);
          }
          if (s.searchApiKey !== undefined && !String(s.searchApiKey).includes('••••')) {
            await this.context.secrets.store('navy.searchApiKey', s.searchApiKey);
          }
          if (s.apiBase    !== undefined) await cfg.update('apiBase',           s.apiBase,           T);
          if (s.temperature!== undefined) await cfg.update('temperature',       Number(s.temperature), T);
          if (s.editFormat !== undefined) await cfg.update('editFormat',        s.editFormat,        T);
          if (s.systemPrompt!==undefined) await cfg.update('systemPrompt',      s.systemPrompt,      T);
          if (s.specialists !== undefined) await cfg.update('specialists',       normalizeSpecialists(s.specialists), T);
          if (s.speechVoice !== undefined) await cfg.update('speechVoice',      String(s.speechVoice), T);
          if (s.speechRate  !== undefined) {
            // Clamped rather than trusted: rate multiplies playback speed, and
            // 0 is silence while 10 is unintelligible. The webview clamps too —
            // this is the guard for a hand-edited settings.json.
            const rate = Number(s.speechRate);
            await cfg.update('speechRate', Number.isFinite(rate) ? Math.min(2, Math.max(0.5, rate)) : 1, T);
          }
          // Reload models in case provider/host/key changed — force a fresh fetch.
          await this.loadModels(true);
          await this.sendSettings();
          vscode.window.showInformationMessage('Navy: Settings saved.');
          break;
        }
      }
    });

    // Startup state is now sent in response to the webview's 'ready' message
    // to avoid a race where postMessage fires before the script listener is set up.

    // Guard against duplicate listeners when the panel is recreated.
    if (!this._globalListenersRegistered) {
      this._globalListenersRegistered = true;
      this.context.subscriptions.push(
        vscode.window.onDidChangeActiveTextEditor(() => this.sendActiveFile()),
        vscode.workspace.onDidChangeWorkspaceFolders(() => this.sendWorkspaceFolders())
      );
      // Saving a command file is how a custom command gets written, so a save
      // is the event worth listening for — cheaper and more precise than a
      // filesystem watcher, and the general one deliberately ignores .navy/
      // (see _invalidatePathCaches). Guarded because the API is absent in the
      // test mock and in very old VS Code.
      if (typeof vscode.workspace.onDidSaveTextDocument === 'function') {
        this.context.subscriptions.push(
          vscode.workspace.onDidSaveTextDocument((doc) => {
            const p = doc?.uri?.fsPath;
            // A saved SKILL.md changes the "/" menu too, since every skill is
            // also a command — one resend covers both.
            const skills = this._invalidateSkills(p);
            if (this._invalidateSlashCommands(p) || skills) this.sendSlashCommands();
          })
        );
      }
    }

    // Re-send workspace folders whenever the panel becomes visible (e.g. user switches tabs back).
    webviewView.onDidChangeVisibility(() => {
      if (!webviewView.visible) return;
      this.sendWorkspaceFolders();
      // A hidden panel is destroyed and rebuilt, so a dictation session that
      // outlived it has to introduce itself again or the mic sits there looking
      // idle while the browser page is still listening.
      if (this.dictation?.running) {
        this.view?.webview.postMessage({ type: 'dictationState', state: 'listening' });
      }
    });
  }

  // Last-resort handler for turns started without an await (queue drain, PR
  // review, explain-error). Those are fire-and-forget by design, so nothing
  // upstream can catch a rejection — and an unhandled rejection in the
  // extension host is a process-level failure, i.e. Navy dying mid-task with no
  // explanation. Surface it in the chat and the log instead, and always release
  // the busy lock so the UI can't be left permanently stuck.
  _reportTurnFailure(err, context) {
    const msg = (err && err.message) || String(err);
    this.log?.(`turn failed (${context}): ${msg}`);
    try {
      this.isBusy = false;
      if (this.statusBarItem) this.statusBarItem.text = '☸ Navy';
      this.view?.webview.postMessage({ type: 'done' });
      this.view?.webview.postMessage({
        type: 'error',
        message: `Navy hit an unexpected error during ${context}: ${msg}`,
      });
    } catch {}
  }

  // Resolve all queued approval promises so the agentic loop is not abandoned.
  // Routed through the SAME resolveApproval/resolveCommandApproval paths a real
  // user rejection uses (treating "cancel" as "reject") — those are the only
  // places that post diffResolved/commandResolved back to the webview. Resolving
  // the promises directly here (the previous approach) left whatever
  // Approve/Reject card was still pending stuck with visibly-enabled but dead
  // buttons after Stop, since nothing ever told the webview it was resolved.
  // Active session only — Stop and Clear are per-chat actions (mirroring
  // the abortController/messageQueue resets right next to their call
  // sites), so this must not reach into an unrelated background tab and
  // reject ITS approvals too. For "cancel literally everything, the whole
  // panel is going away" semantics, see cancelAllPendingApprovals.
  cancelPendingApprovals() {
    for (const id of [...this.pendingApprovals.keys()]) {
      this.resolveApproval(id, false);
    }
    for (const id of [...this.pendingCommandApprovals.keys()]) {
      this.resolveCommandApproval(id, false);
    }
    this.cancelPendingQuestions();
  }

  // Every session's pending approvals — used ONLY when the whole webview
  // panel is being disposed (extension deactivation, view container
  // removed). A background chat's turn can be sitting on an approval right
  // then, and nothing will ever resolve that promise once the webview that
  // would show it is gone, leaving the turn hung forever. Bound via
  // sessionContext.run so resolveApproval/resolveCommandApproval (which
  // read/write through the active-session proxies) act on each session's
  // OWN maps regardless of which one happens to be live.
  cancelAllPendingApprovals() {
    for (const session of this.sessions.values()) {
      sessionContext.run(session.id, () => {
        for (const id of [...session.pendingApprovals.keys()]) {
          this.resolveApproval(id, false);
        }
        for (const id of [...session.pendingCommandApprovals.keys()]) {
          this.resolveCommandApproval(id, false);
        }
        this.cancelPendingQuestions();
      });
    }
  }

  resolveCommandApproval(id, approved) {
    const approval = this.pendingCommandApprovals.get(id);
    if (!approval) return;
    this.pendingCommandApprovals.delete(id);
    approval.resolve(approved);
    this.view?.webview.postMessage({ type: 'commandResolved', id, approved });
  }

  async focus() {
    if (!this.view) {
      // Sidebar has never been opened — this.view doesn't exist yet, so show() would
      // be a silent no-op. VS Code auto-generates <viewId>.focus which opens the Navy
      // container and resolves the view. Give it a moment so callers that immediately
      // send a prompt (inline edit, explain error) don't race the webview handshake.
      try {
        await vscode.commands.executeCommand('navy.chatView.focus');
        await new Promise(r => setTimeout(r, 400));
      } catch {}
      return;
    }
    this.view.show?.(true);
    this.view.webview.postMessage({ type: 'focusInput' });
  }

  clearChat() {
    // Clearing mid-turn: abort the running turn and drop queued prompts first, so a
    // ghost turn can't keep streaming into (and re-saving over) the cleared chat.
    // The queueCleared notice is harmless here (the transcript is about to go)
    // and keeps every queue-abandoning path on one code path.
    this._dropQueuedMessages();
    this.abortController?.abort();
    this.cancelPendingApprovals();
    this._disposeBrowser(); // a playthrough browser has no meaning once the chat it was testing is gone
    this.messages = [];
    this.lastReply = '';
    this.sessionDigest = '';
    // A goal belongs to the conversation working on it.
    this._cancelGoalResume(this._session.goal);
    this._session.goal = null;
    // So do the images a vision specialist could be shown.
    this._session.latestScreenshot = null;
    this._session.turnImages = [];
    this.charsPerToken = 0;
    this._cptSample = null;
    this.checkpoints = [];
    this.redoStack = [];
    this.view?.webview.postMessage({ type: 'redoState', count: 0 });
    this._persistCheckpoints();
    // Deliberately does NOT clear editedRanges: gutter marks reflect real
    // edits still sitting on disk (possibly from a sibling chat on the same
    // project too), so clearing THIS conversation must not erase them.
    this.view?.webview.postMessage({ type: 'cleared' });
    this._postGoal();
    // A run-project dev server is deliberately NOT killed by Clear (Clear resets
    // the conversation, not your running work) — but its card has no lazy
    // recreate path like background-task/process cards do, so without this it
    // silently vanishes from the UI while the server keeps running underneath.
    const runProject = this.bgProcesses.get('__run_project__');
    if (runProject?.proc) {
      const projectName = path.basename(this.projectRoot || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '');
      this.view?.webview.postMessage({ type: 'runProjectStart', projectName, command: runProject.command });
      if (runProject.url) this.view?.webview.postMessage({ type: 'runProjectReady', url: runProject.url });
    }
    this.saveProjectSession();
    this.loadProjectMemory().then(mem =>
      this.view?.webview.postMessage({ type: 'sessionLoaded', count: 0, memory: mem, projectRoot: this.projectRoot })
    );
  }

  // ── Dictation ──────────────────────────────────────────────────────────────
  // The microphone is unreachable from a webview (see src/dictation-bridge.js),
  // so recognition happens in the user's browser and the words come back here.
  // Recognising in the extension host instead was tried and reverted: the only
  // engine that needs no install and no key is Windows' System.Speech, and it
  // is not good enough to dictate a sentence with.
  //
  // Only ever one session: a second port listening for speech is a second thing
  // to get wrong, and there is only one prompt box to fill.
  async startDictation() {
    if (this.dictation) { this.stopDictation('cancelled'); return; }

    const bridge = new DictationBridge({
      onTranscript: (text, done) =>
        this.view?.webview.postMessage({ type: 'dictationText', text, done }),
      // The page's own state — 'open' the moment it connects, then listening or
      // error as the user works it. The panel showed "opening your browser…"
      // indefinitely before this, whether the page had loaded, been denied the
      // microphone, or never been opened at all.
      onState: (state) =>
        this.view?.webview.postMessage({ type: 'dictationState', state }),
      onEnd: (reason) => {
        this.dictation = null;
        this.view?.webview.postMessage({ type: 'dictationState', state: 'ended', reason });
      },
    });

    let url;
    try {
      url = await bridge.start();
    } catch (err) {
      this.view?.webview.postMessage({ type: 'dictationState', state: 'ended', reason: 'failed' });
      vscode.window.showErrorMessage(`Navy: could not start dictation — ${err?.message || err}`);
      return;
    }

    this.dictation = bridge;
    try {
      // asExternalUri is what makes this work over SSH, Dev Containers and
      // Codespaces: the browser runs on the user's machine, the server does
      // not, and VS Code forwards the port between them.
      const external = await vscode.env.asExternalUri(vscode.Uri.parse(url));
      await vscode.env.openExternal(external);
    } catch (err) {
      this.stopDictation('failed');
      vscode.window.showErrorMessage(`Navy: could not open the dictation page — ${err?.message || err}`);
      return;
    }
    this.view?.webview.postMessage({ type: 'dictationState', state: 'browser' });
  }

  stopDictation(reason = 'stopped') {
    const bridge = this.dictation;
    this.dictation = null;
    if (bridge) bridge.stop(reason);
    else this.view?.webview.postMessage({ type: 'dictationState', state: 'ended', reason });
  }


  sendActiveFile() {
    const editor = vscode.window.activeTextEditor;
    const filePath = editor ? editor.document.fileName : '';
    const language = editor ? editor.document.languageId : '';
    this.view?.webview.postMessage({ type: 'activeFile', path: filePath, language });

    // Auto-derive project root from the workspace folder that contains the active file,
    // or (if no workspace is open) from the active file's directory.
    if (!this.projectRoot && filePath && !filePath.startsWith('Untitled')) {
      // Containment check must be separator-aware (E:\Proj2 is NOT inside E:\Proj)
      // and case-folded on Windows where paths are case-insensitive.
      const fp = fold(filePath);
      const wsFolder = vscode.workspace.workspaceFolders?.find((f) => {
        const base = fold(f.uri.fsPath);
        return fp === base || fp.startsWith(base + path.sep);
      });
      this.projectRoot = wsFolder ? wsFolder.uri.fsPath : path.dirname(filePath);
      this.sendWorkspaceFolders();
    }
  }

  // Approval is TWO independent decisions, and collapsing them into one was a
  // real safety bug. navy.approvalMode covers changes to FILES: already
  // contained to the workspace by resolveWorkspacePath, shown as a diff,
  // recorded as an undo checkpoint, and visible in git afterwards. Turning it
  // off is a statement about how much diff-clicking you want.
  //
  // navy.commandApproval covers EXECUTION — run_command, run_tests,
  // run_project, start_process, and third-party MCP tools. None of that is
  // contained, reviewable or undoable: Navy cannot know what a command does
  // before it runs, and cannot take it back afterwards.
  //
  // Until 0.3.1 both read navy.approvalMode, whose own manifest description
  // said "How Navy Coder should handle file edits" — so a user who flipped the
  // topbar dropdown to stop reviewing diffs also granted unattended arbitrary
  // shell execution and unattended third-party MCP calls, globally, in every
  // workspace, without being told. Anything gating execution must read
  // _commandsAutoApproved; anything gating a file change reads
  // _editsAutoApproved. Never the other one, and never the raw setting.
  // `...paths` are the files the change touches. A file that runs on its own
  // (git hooks, .git/config, .vscode/, see runsOnItsOwn) always asks: writing
  // one is a way to execute code, and file auto-approve must never grant that.
  _editsAutoApproved(...paths) {
    if (paths.some(p => p && runsOnItsOwn(p))) return false;
    return vscode.workspace.getConfiguration('navy').get('approvalMode', 'ask-always') === 'auto-approve';
  }

  _commandsAutoApproved() {
    return vscode.workspace.getConfiguration('navy').get('commandApproval', 'ask-always') === 'auto-approve';
  }

  sendApprovalMode() {
    const c = vscode.workspace.getConfiguration('navy');
    this.view?.webview.postMessage({
      type: 'approvalMode',
      mode: c.get('approvalMode', 'ask-always'),
      commandMode: c.get('commandApproval', 'ask-always'),
    });
  }

  async sendSettings() {
    const c = vscode.workspace.getConfiguration('navy');
    const provider = c.get('provider', 'ollama');
    // Per-provider key with legacy single-key fallback.
    const apiKey = await this.context.secrets.get('navy.apiKey.' + provider)
                || await this.context.secrets.get('navy.apiKey') || '';
    const maskedKey = apiKey ? apiKey.slice(0, 4) + '••••' + apiKey.slice(-4) : '';
    const searchKey = c.get('searchApiKey', '')
                   || await this.context.secrets.get('navy.searchApiKey') || '';
    const maskedSearchKey = searchKey ? searchKey.slice(0, 4) + '••••' + searchKey.slice(-4) : '';
    this.view?.webview.postMessage({
      type: 'settings',
      settings: {
        provider,
        ollamaMode:   c.get('ollamaMode',        'local'),
        host:         c.get('host',              'http://localhost:11434'),
        apiKey:       maskedKey,
        apiBase:      c.get('apiBase',           ''),
        searchApiKey: maskedSearchKey,
        temperature:  c.get('temperature',       0.2),
        editFormat:   c.get('editFormat',        'search-replace'),
        systemPrompt: c.get('systemPrompt',      ''),
        speechVoice:  c.get('speechVoice',       ''),
        speechRate:   c.get('speechRate',        1),
        specialists:  normalizeSpecialists(c.get('specialists', [])),
      }
    });
  }

  async sendWorkspaceFolders() {
    const folders = vscode.workspace.workspaceFolders || [];
    const roots = folders.map((f) => f.uri.fsPath).filter(Boolean);

    // Single-file mode: no folder is open at all, just a loose file. The
    // file's own directory is the only sensible root, so derive it regardless
    // of how many tabs exist. This deliberately is NOT gated on
    // `sessions.size === 1` — that guard exists to stop a blank "New Chat" tab
    // being auto-filled with a project the user meant to choose themselves,
    // but there is nothing to choose when no folder is open, and gating it
    // here meant opening a second tab left projectRoot empty and every file
    // tool failing with "No project root — open a folder before using file
    // tools" for the rest of the session.
    if (!this.projectRoot && roots.length === 0) {
      const derived = this._activeFileDir();
      if (derived) this.projectRoot = derived;
    }

    // With folders open there IS something to choose, so defaulting to the
    // first one stays limited to a single, still-untouched tab.
    if (this.sessions.size === 1 && !this.projectRoot && roots.length > 0) {
      this.projectRoot = roots[0];
    }

    // Ensure the current root appears in the list even when it was auto-derived from an open file.
    const displayRoots = (this.projectRoot && !roots.includes(this.projectRoot))
      ? [this.projectRoot, ...roots]
      : roots;

    // Global catalog entries NOT already shown above (this window's own
    // roots) — "other projects Navy remembers", sorted most-recent-first.
    // Picking one goes through openCatalogProject's open-here/add-to-
    // workspace choice instead of a direct switch, since it isn't part of
    // this window's workspace (yet).
    const catalog = (await this._otherProjects())
      .map(p => ({ path: p.path, name: p.name || path.basename(p.path) }));

    this.view?.webview.postMessage({ type: 'workspaceFolders', roots: displayRoots, current: this.projectRoot, catalog });
  }

  // The Ollama base URL for the current settings — ollama.com in cloud mode,
  // navy.host otherwise. Every Ollama endpoint (/api/tags, /api/show,
  // /api/generate, /api/embed, /api/chat) resolves through this one helper so
  // enabling cloud can't reach some of them and miss others.
  _ollamaBase() {
    const config = vscode.workspace.getConfiguration('navy');
    return ollamaHost(config.get('ollamaMode', 'local'), config.get('host', 'http://localhost:11434'));
  }

  // The saved Ollama API key. Required for cloud, ignored by a local server.
  async _ollamaKey() {
    return await this.context.secrets.get('navy.apiKey.ollama')
        || await this.context.secrets.get('navy.apiKey') || '';
  }

  // navy.host, except that Ollama resolves through _ollamaBase so cloud mode
  // is honoured. Used by callers that hit a provider endpoint directly rather
  // than through streamAssistant (which does its own resolution).
  _hostForProvider(provider) {
    const host = vscode.workspace.getConfiguration('navy').get('host', 'http://localhost:11434').replace(/\/$/, '');
    return provider === 'ollama' ? this._ollamaBase() : host;
  }

  // Last-resort restore of the project you were last working in, from the
  // global catalog (~/.navy/projects.json, most-recent-first).
  //
  // The catalog was written faithfully but only ever READ to populate the
  // dropdown's "Other projects" group — nothing consulted it when deciding
  // which project to open with. Restoring relied solely on navy.projectRoot,
  // which is stored workspace-scoped whenever a folder is open; so a project
  // added to an unsaved multi-root workspace, or opened in a window that later
  // starts with no folder, had nothing to restore from and Navy came up blank.
  // That is the "it doesn't remember my project" behaviour.
  //
  // Deliberately conservative about WHICH entry it takes, to preserve the rule
  // that Navy must never silently operate on a project that isn't open:
  //   • folders open  → only a catalog entry inside one of them
  //   • no folders    → the most recent entry that still exists, since there is
  //                     no open project for it to contradict
  async _restoreLastProject() {
    let catalog;
    try { catalog = await this._readGlobalProjects(); } catch { return; }
    if (!catalog.length) return;

    const folderPaths = (vscode.workspace.workspaceFolders || []).map(f => f.uri.fsPath);
    const usable = folderPaths.length
      ? catalog.find(p => rootBelongsToWorkspace(p.path, folderPaths))
      : catalog[0];
    if (!usable) return;

    this.projectRoot = usable.path;
    // Written back through the normal path so the settings-based restore
    // (which is faster, and correct for a saved workspace) works next time
    // without needing the catalog at all.
    await this._persistProjectRoot(usable.path);
    this.log?.('restored last project from the global catalog: ' + usable.path);
  }

  // Directory of the file currently open in the editor, or '' when there
  // isn't one worth using. Untitled documents have no directory on disk, so
  // they never qualify. Shared by single-file-mode root derivation and by
  // resolveWorkspacePath, so both agree on what "the file you're looking at"
  // means.
  _activeFileDir() {
    const editor = vscode.window.activeTextEditor;
    const name = editor?.document?.fileName || '';
    if (!name || name.startsWith('Untitled') || editor.document.uri?.scheme === 'untitled') return '';
    try { return path.dirname(name); } catch { return ''; }
  }

  // Persist the picked project root so it survives window reloads. Workspace-scoped
  // when a workspace is open (per-project memory), global otherwise.
  async _persistProjectRoot(root) {
    // workspaceState, not a setting. Saving this as a workspace-scoped setting
    // made VS Code write `navy.projectRoot` into `.vscode/settings.json` inside
    // the user's own repository — a file many teams commit, so simply picking a
    // project in Navy could show up in someone's `git diff`. A remembered UI
    // selection is not something a user edits by hand, so it belongs in
    // workspaceState: scoped to this workspace automatically, invisible to the
    // repo, and removed with the extension.
    //
    // navy.projectRoot remains a real setting, but now read-only from Navy's
    // side: an override you may set deliberately (see adoptConfiguredProjectRoot).
    try { await this.context.workspaceState?.update(WS_LAST_PROJECT_ROOT, root || ''); } catch {}
  }

  // Honours an explicit edit to navy.projectRoot. Because Navy no longer writes
  // that setting, a change to it can only have come from the user, which makes
  // it an unambiguous instruction to switch — the behaviour someone editing a
  // setting called "Active project directory" expects.
  async adoptConfiguredProjectRoot() {
    const configured = String(vscode.workspace.getConfiguration('navy').get('projectRoot', '') || '');
    if (!configured) return;
    if (foldPath(configured) === foldPath(this.projectRoot || '')) return;
    if (!fs.existsSync(configured)) {
      vscode.window.showWarningMessage(`Navy: navy.projectRoot points at "${configured}", which does not exist.`);
      return;
    }
    // The project root is where file tools are contained, and this setting can
    // come from the repository's own .vscode/settings.json (a checkout or pull
    // changes it). A root outside the open folders, such as the home folder,
    // would hand every file tool the whole of it.
    const folderPaths = (vscode.workspace.workspaceFolders || []).map(f => f.uri.fsPath);
    if (!rootBelongsToWorkspace(configured, folderPaths)) {
      vscode.window.showWarningMessage(`Navy: navy.projectRoot points at "${configured}", which is not inside a folder open in this window, so it was not used.`);
      return;
    }
    if (this._refuseIfBusy()) return;
    await this._switchProjectRoot(configured);
  }

  // ── Shared small-JSON-file I/O (global catalog + per-project bg-manifest) ──
  // Both files are read as a whole array, mutated, and written back whole —
  // same shape, so one pair of low-level helpers backs both instead of two
  // independent copies of the same read/parse/fallback and
  // stringify/write/log-on-failure logic.
  async _readJsonFile(filePath, fallback) {
    try {
      const data = await vscode.workspace.fs.readFile(vscode.Uri.file(filePath));
      return JSON.parse(Buffer.from(data).toString('utf8'));
    } catch { return fallback; }
  }

  async _writeJsonFile(filePath, data, label) {
    try {
      await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(filePath)));
      await vscode.workspace.fs.writeFile(vscode.Uri.file(filePath), Buffer.from(JSON.stringify(data, null, 2), 'utf8'));
    } catch (e) { this.log?.((label || filePath) + ' write failed: ' + e.message); }
  }

  // Read → mutate → write, but re-reads once right before writing and
  // retries the whole cycle (recomputing `mutate` against the fresh data) if
  // the file changed underneath it — both the global catalog and the
  // bg-process manifest can ALSO be written by a completely different VS
  // Code window's own extension host process, where an in-memory lock is no
  // help at all (different processes, no shared memory to lock). This isn't
  // a perfect guarantee — a write from another process can still land in the
  // gap between this function's own re-read and its write — but it turns the
  // common case of "another writer finished just before us" into a merge
  // instead of a silent lost update, which no locking at all would give.
  // Callers that CAN also serialize in-process (same window) should still do
  // so on top of this — see _withGlobalProjectsLock / the per-project
  // bgManifestLock — since that fixes the same-process race completely,
  // where this can only narrow it.
  async _rmwJsonFile(filePath, fallback, mutate) {
    const MAX_RETRIES = 3;
    let before = await this._readJsonFile(filePath, fallback);
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      const next = mutate(before);
      if (attempt < MAX_RETRIES) {
        const recheck = await this._readJsonFile(filePath, fallback);
        if (JSON.stringify(recheck) !== JSON.stringify(before)) { before = recheck; continue; }
      }
      await this._writeJsonFile(filePath, next, filePath);
      return next;
    }
  }

  // The global project catalog lives in src/projects.js and is mixed into this
  // prototype at the bottom of the file: _globalProjectsDir, _globalProjectsPath,
  // _legacyGlobalProjectsPath, _migrateGlobalProjectsOnce, _readGlobalProjects,
  // _writeGlobalProjects, _withGlobalProjectsLock and _recordProjectUsage. They
  // are still methods on this class, so every call site below is unchanged.

  // Shared "is Navy busy" guard for every project-switch entry point
  // (openFolder, openCatalogProject, the setProjectRoot message handler) —
  // shows the warning and reports true so the caller can bail out. One
  // definition so the wording/condition can't drift between call sites, or
  // be updated in some and missed in others.
  _refuseIfBusy() {
    if (!this.isBusy) return false;
    vscode.window.showWarningMessage('Navy is working — stop the current task before switching projects.');
    return true;
  }

  async openFolder() {
    // "Open Here"/no-workspace-yet below still directly replace this.projectRoot
    // (they reload the window into a different project entirely) — switching
    // that mid-turn would make executing tools resolve paths against a
    // different project than the one they started in, so edits would land
    // in the wrong repo. setProjectRoot already refuses this for the same
    // reason.
    if (this._refuseIfBusy()) {
      return;
    }

    const result = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: 'Add Navy project'
    });
    if (!result || result.length === 0) return;
    const picked = result[0].fsPath;
    const folders = vscode.workspace.workspaceFolders || [];
    // Case-fold on Windows: the open dialog can return "E:\Proj" for a folder
    // stored as "e:\Proj", and a case-sensitive compare would then offer to
    // "add" a project that is already open.
    const exists = folders.some((f) => foldPath(f.uri.fsPath) === foldPath(picked));
    const name = path.basename(picked);

    // Catalog it regardless of what happens next — a folder picked here is
    // "known" to Navy from this point on, independent of whether it ends up
    // open in THIS window at all (see the global catalog section above).
    this._recordProjectUsage(picked).catch(() => {});

    // Already part of this workspace — nothing to add. Picking the dialog
    // option is never itself a "switch to it" action (see below) — it's
    // already selectable from the list, so just say so.
    if (exists) {
      vscode.window.showInformationMessage(`"${name}" is already in your project list — select it above.`);
      await this.sendWorkspaceFolders();
      return;
    }

    await this._offerOpenOrAdd(picked);
  }

  // The "what do you want to do with this project" choice — shared by
  // openFolder (a brand-new folder from the file dialog) and
  // openCatalogProject (a previously-known project from the global catalog
  // that isn't part of THIS window's workspace right now). Either way the
  // folder is not currently one of this window's roots, so the same two
  // legitimate meanings of "open it" apply: replace what's here, or add it
  // alongside what's already open.
  async _offerOpenOrAdd(picked) {
    const uri = vscode.Uri.file(picked);
    const name = path.basename(picked);
    const folders = vscode.workspace.workspaceFolders || [];

    if (folders.length === 0) {
      // No workspace open at all — there's no "list" to add to yet; opening
      // the folder IS how a workspace comes into being, exactly like File →
      // Open Folder. Persist the root first: opening a folder reloads the
      // window, and the fresh session derives its root from the newly
      // opened workspace folder.
      this.projectRoot = picked;
      await this._persistProjectRoot(picked);
      await vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: false });
      return; // window reloads — nothing more to do in this session
    }

    // A workspace is already open. Previously this silently turned the window
    // into an untitled multi-root workspace, which is not what most people mean
    // by "open another project" — they expect the new one to replace the current
    // one. Both are legitimate, so ask rather than guessing.
    const choice = await vscode.window.showInformationMessage(
      `Open "${name}"?`,
      {
        modal: true,
        detail: 'Open here replaces the current project in this window (like File → Open Folder).\n\n'
              + 'Add to workspace keeps what\'s already open and adds this one alongside it — pick which chat to work in from the tab strip.',
      },
      'Open Here', 'Add to Workspace'
    );
    if (!choice) return; // dismissed — leave everything as it was

    if (choice === 'Open Here') {
      // Deliberately do NOT persist here. _persistProjectRoot writes to the
      // CURRENT workspace's settings, and we're about to leave that workspace —
      // so saving would stamp the new project's path into the OLD project's
      // .vscode/settings.json. Reopening the old project later would then point
      // Navy at a folder that isn't open, which is exactly the "chat isn't
      // linked to the project I just opened" symptom. The reloaded window
      // derives its root from its own workspace folder instead.
      this.projectRoot = picked;
      await vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: false });
      return; // window reloads
    }

    await this._addFolderToWorkspace(picked);
  }

  // Picking a project from the GLOBAL catalog (see the section above) that
  // isn't part of this window's workspace right now — same "open here or add
  // to the workspace" choice as a brand-new folder pick, just sourced from
  // Navy's own memory instead of a fresh file-dialog browse.
  // The projects under "Other projects" in the picker: every one Navy
  // remembers except those this window already shows - its workspace folders
  // and the current project root. One definition, so the dropdown and the
  // removal picker below can never disagree about what the list is.
  async _otherProjects() {
    const shown = new Set([this.projectRoot, ...(vscode.workspace.workspaceFolders || []).map(f => f.uri.fsPath)]
      .filter(Boolean).map(fold));
    return (await this._readGlobalProjects()).filter(p => !shown.has(fold(p.path)));
  }

  // "Remove projects from this list…", from the picker or the command palette.
  // Offers what "Other projects" shows - a project open in this window would
  // be put straight back the next time it is used - and takes the chosen ones
  // off the list and nothing more (see _forgetProjects).
  async forgetProjectsFromList() {
    const others = await this._otherProjects();
    if (!others.length) {
      vscode.window.showInformationMessage('Navy: there are no other projects on the list to remove.');
      return;
    }
    const picked = await vscode.window.showQuickPick(
      others.map(p => ({
        label: p.name || path.basename(p.path),
        description: p.path,
        detail: p.lastOpened ? 'Last opened ' + new Date(p.lastOpened).toLocaleDateString() : undefined,
        path: p.path,
      })),
      {
        canPickMany: true,
        title: 'Remove projects from Navy\'s list',
        placeHolder: 'Pick the projects to remove. Only the list changes: folders and their chats stay as they are.',
      });
    if (!picked || !picked.length) return;
    await this._forgetProjects(picked.map(p => p.path));
    await this.sendWorkspaceFolders();
    const n = picked.length;
    vscode.window.showInformationMessage(`Navy: removed ${n} project${n === 1 ? '' : 's'} from the list. Opening ${n === 1 ? 'it' : 'one'} again adds it back.`);
  }

  async openCatalogProject(picked) {
    if (!picked) return;
    if (this._refuseIfBusy()) return;
    if (!fs.existsSync(picked)) {
      vscode.window.showErrorMessage(`Navy: "${path.basename(picked)}" no longer exists at ${picked} — it will be removed from the list.`);
      await this.sendWorkspaceFolders(); // re-send so the (now-stale) entry is dropped from what's displayed
      return;
    }
    const folders = vscode.workspace.workspaceFolders || [];
    if (folders.some((f) => foldPath(f.uri.fsPath) === foldPath(picked))) {
      // Already part of this window's workspace (e.g. it was added in
      // another session of this same window) — just switch to it directly,
      // exactly like picking it from the main part of the dropdown.
      await this._switchProjectRoot(picked);
      return;
    }
    await this._offerOpenOrAdd(picked);
  }

  // Adds `picked` to the REAL VS Code workspace (Explorer, file watching, and
  // language servers all need this — not just Navy's own state), WITHOUT
  // switching Navy to it. Adding a project to the list and making it the
  // active one are deliberately two separate steps: the dialog only ever
  // registers the folder; the user then explicitly picks it from the
  // dropdown (case 'setProjectRoot' → _switchProjectRoot), which is the one
  // and only action that actually changes what Navy — and the rest of the
  // editor — is pointed at.
  async _addFolderToWorkspace(picked) {
    const uri = vscode.Uri.file(picked);
    const name = path.basename(picked);
    const folders = vscode.workspace.workspaceFolders || [];
    // updateWorkspaceFolders takes { uri } objects, NOT bare Uris — passing a
    // bare Uri leaves `.uri` undefined, so VS Code rejects the call and returns
    // false. That was the original bug: the folder was never added, but Navy set
    // projectRoot and reported success anyway, so the UI claimed a project that
    // the editor had never actually opened.
    const added = vscode.workspace.updateWorkspaceFolders(folders.length, 0, { uri });
    if (!added) {
      vscode.window.showErrorMessage(`Navy could not add "${name}" to this workspace. Try File → Add Folder to Workspace.`);
      return false;
    }
    // onDidChangeWorkspaceFolders re-sends the folder list once VS Code has
    // applied the change, so the dropdown picks the new folder up.
    await this.sendWorkspaceFolders();
    return true;
  }

  // Reads `root`'s persisted chats (<profile folder>/chats/*.json) into `this.sessions`
  // the first time this window visits that root — a no-op on every later
  // call, so re-selecting a project you've already opened this session never
  // re-hits disk or clobbers whatever's accumulated in memory since. Falls
  // back to the legacy single-file .navy/session.json (+ checkpoints.json)
  // format for projects that predate per-chat files; the next save for that
  // chat writes it out in the new format, so migration is automatic and
  // requires no separate step.
  async _ensureProjectChatsLoaded(root) {
    if (!root || this._loadedChatRoots.has(root)) return;
    this._loadedChatRoots.add(root);
    await this._migrateProjectNavyDir(root);
    const chatsDir = path.join(this.getNavyDir(root), 'chats');
    let entries = [];
    try { entries = await vscode.workspace.fs.readDirectory(vscode.Uri.file(chatsDir)); } catch { entries = []; }
    const chatFiles = entries.filter(([name, type]) => type === vscode.FileType.File && name.endsWith('.json'));
    if (chatFiles.length) {
      // Independent reads — no ordering dependency between them, and each
      // writes a distinct `id` into this.sessions, so firing them all at
      // once instead of one at a time doesn't change the outcome, just how
      // long a project with many saved chats takes to become usable.
      await Promise.all(chatFiles.map(async ([name]) => {
        const id = name.slice(0, -'.json'.length);
        if (this.sessions.has(id)) return;
        try {
          const data = await vscode.workspace.fs.readFile(vscode.Uri.file(path.join(chatsDir, name)));
          const parsed = JSON.parse(Buffer.from(data).toString('utf8'));
          const s = new Session(id, root);
          s.messages = Array.isArray(parsed.messages) ? parsed.messages : [];
          s.sessionDigest = typeof parsed.digest === 'string' ? parsed.digest : '';
          s.goal = restoreGoal(parsed.goal);
          s.checkpoints = Array.isArray(parsed.checkpoints) ? parsed.checkpoints : [];
          s._updated = typeof parsed.updated === 'string' ? parsed.updated : '';
          this.sessions.set(id, s);
        } catch {}
      }));
    } else {
      try {
        const data = await vscode.workspace.fs.readFile(vscode.Uri.file(path.join(this.getNavyDir(root), 'session.json')));
        const parsed = JSON.parse(Buffer.from(data).toString('utf8'));
        const id = this.generateId();
        const s = new Session(id, root);
        s.messages = Array.isArray(parsed.messages) ? parsed.messages : [];
        s.sessionDigest = typeof parsed.digest === 'string' ? parsed.digest : '';
        try {
          const cpData = await vscode.workspace.fs.readFile(vscode.Uri.file(path.join(this.getNavyDir(root), 'checkpoints.json')));
          const cpParsed = JSON.parse(Buffer.from(cpData).toString('utf8'));
          if (Array.isArray(cpParsed.checkpoints)) s.checkpoints = cpParsed.checkpoints;
        } catch {}
        this.sessions.set(id, s);
      } catch { /* brand-new project — nothing to load */ }
    }
    // Loading a project's chats is the dominant way `this.sessions` grows in
    // bulk (a whole project's history at once) — the natural point to check
    // whether it's grown past the cap, mirroring _proj's eviction check on
    // every new _projectCaches entry.
    this._evictStaleSessions(root);
    // A goal the window closed on is offered back (src/goal.js).
    try { this._offerInterruptedGoals(root); } catch { /* never blocks loading */ }
  }

  // Keeps `this.sessions` bounded, mirroring _evictStaleProjectCaches for
  // _projectCaches — without this, every chat ever created or loaded from
  // disk in this window stays in memory (full messages array + undo
  // checkpoints with pre-edit file text) for the rest of the window's life.
  // Deliberately conservative about which sessions are eligible: unlike the
  // project cache (freely-recomputable data), a session holds real chat
  // content, and losing any of it would be far worse than the memory growth
  // this fixes. Only evicts a session that is: not the active tab, not busy
  // (a turn/background task could be appending to it right now — messages
  // only ever change while isBusy is true), already fully saved to disk (a
  // real _updated timestamp, together with !isBusy, guarantees nothing in
  // memory is unsaved), and not its project's LAST remaining chat
  // (closeSessionTab already refuses to let the UI close that one; eviction
  // honors the same invariant, or reactivating that project would wrongly
  // look like it has no chats yet). Also un-marks the session's project root
  // in _loadedChatRoots, so a later visit re-reads it from disk — cheap
  // (skips every sibling chat already in memory) and is what makes the
  // evicted chat resumable again instead of gone for the rest of the window.
  //
  // `justLoadedRoot` (the root _ensureProjectChatsLoaded has this moment
  // hydrated) is held back from eviction entirely. Evicting one of its chats
  // would un-mark it in _loadedChatRoots — the very set that call just added
  // it to — so the next visit re-reads the same directory, re-adds the same
  // chats, exceeds the cap again and evicts again: a loop that re-hits disk
  // on every project switch forever while freeing nothing durably. The cap is
  // a ceiling on growth, not a hard limit, so deferring to the next load of a
  // DIFFERENT project costs nothing.
  _evictStaleSessions(justLoadedRoot) {
    if (this.sessions.size <= SESSION_CACHE_CAP) return;
    const countByRoot = new Map();
    for (const s of this.sessions.values()) {
      if (s.projectRoot) countByRoot.set(s.projectRoot, (countByRoot.get(s.projectRoot) || 0) + 1);
    }
    const evictable = [...this.sessions.entries()]
      .filter(([id, s]) => id !== this.activeSessionId && !s.isBusy && s._updated
        // A goal's own tab stays: the goal bar in every other tab points at it.
        && !(s.goal && s.goal.status !== 'met')
        && !(justLoadedRoot && s.projectRoot === justLoadedRoot)
        && (!s.projectRoot || (countByRoot.get(s.projectRoot) || 0) > 1))
      .sort((a, b) => a[1]._updated.localeCompare(b[1]._updated)); // oldest-saved first
    let over = this.sessions.size - SESSION_CACHE_CAP;
    for (const [id, s] of evictable) {
      if (over <= 0) break;
      this.sessions.delete(id);
      if (s.projectRoot) {
        this._loadedChatRoots.delete(s.projectRoot);
        if (this._lastActiveByRoot.get(s.projectRoot) === id) this._lastActiveByRoot.delete(s.projectRoot);
        countByRoot.set(s.projectRoot, (countByRoot.get(s.projectRoot) || 1) - 1);
      }
      over--;
    }
  }

  // Makes `root` the active project: hydrates its chats (once — see above),
  // then activates whichever chat was last active for it, or the most
  // recently saved one, or creates a fresh chat if it has none yet. Shared
  // by the startup handshake and _switchProjectRoot so both hydrate/activate
  // identically.
  async _activateProjectRoot(root) {
    if (!root) return;
    // Fire-and-forget: bookkeeping for the global catalog must never block
    // or fail activation itself (covers explicit switches, the startup
    // restore, and landing back here after openFolder's window reload).
    this._recordProjectUsage(root).catch(() => {});
    await this._ensureProjectChatsLoaded(root);
    const forRoot = [...this.sessions.values()].filter(s => s.projectRoot === root);
    if (!forRoot.length) {
      // No chats exist yet for this project — reuse the active tab if it's
      // still a genuinely blank, untouched one, otherwise start a fresh
      // chat under it rather than repurposing an unrelated one.
      if (!this.projectRoot && this.messages.length === 0) {
        this.projectRoot = root;
      } else {
        const id = this.generateId();
        this.sessions.set(id, new Session(id, root));
        this.activeSessionId = id;
      }
    } else {
      const remembered = this._lastActiveByRoot.get(root);
      const target = forRoot.find(s => s.id === remembered)
        || forRoot.slice().sort((a, b) => (b._updated || '').localeCompare(a._updated || ''))[0];
      this.activeSessionId = target.id;
      // The constructor's bootstrap placeholder tab, specifically, can be
      // left dangling once a real persisted chat for its root is found —
      // clean up ONLY that exact tab (matched by id, not just "any blank
      // tab happens to be lying around"), so a deliberately-created empty
      // "+" tab the user is keeping open is never swept up by this.
      const bootstrap = this.sessions.get(this._bootstrapSessionId);
      if (bootstrap && bootstrap.id !== this.activeSessionId && bootstrap.projectRoot === root
        && bootstrap.messages.length === 0 && bootstrap.checkpoints.length === 0) {
        this.sessions.delete(bootstrap.id);
      }
    }
    this._lastActiveByRoot.set(root, this.activeSessionId);
    // Fire-and-forget: a leftover-process prompt must never block/delay
    // activating the project itself, and this runs unattended off the
    // normal turn/tool error paths, so a failure here needs its own catch.
    this._checkOrphanedBgProcesses(root).catch(() => {});
  }

  // Points Navy at `root` — the ONE action that actually changes the active
  // project (case 'setProjectRoot', the dropdown). Activates that project's
  // own chats (see _activateProjectRoot) — tabs are children of a project,
  // so switching projects switches which set of tabs is visible, same as
  // reopening a document. Also reveals the folder in VS Code's own Explorer
  // — picking a project here is a deliberate "make THIS the project I'm
  // working on" action, so the rest of the editor (not just Navy's chat)
  // should reflect it. Adding a folder to the list (openFolder /
  // _addFolderToWorkspace) is deliberately a SEPARATE step that never calls
  // this — see openFolder's comment for why.
  async _switchProjectRoot(root) {
    if (root && root !== this.projectRoot) {
      await this._activateProjectRoot(root);
    }
    await this._persistProjectRoot(root);
    if (root) { try { await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(root)); } catch {} }
    await this.sendWorkspaceFolders();
    await this.loadProjectSession();
    this._sendSessionList();
    // A different project has a different .navy/commands/ and .navy/skills/ —
    // both caches are keyed on the root, so this is a re-read rather than a
    // stale-cache flush.
    await this.sendSlashCommands();
  }

  // ── Session tabs ──────────────────────────────────────────────────────────
  // A tab is a Session identified by a generated id (see the Session class).
  // Tabs are children of a project — the tab strip only ever shows the
  // chats belonging to the CURRENTLY selected project (see
  // _sessionSummaries), and switching project (the dropdown) switches which
  // set of tabs is visible, the same way reopening a document resumes it.

  // Creates a brand-new chat tab UNDER THE CURRENT PROJECT and switches to
  // it — never prompts for a project folder; a new tab is always a sibling
  // of whatever tab it was opened from. If no project is selected yet, it's
  // a genuinely blank/unbound "New Chat" instead, exactly like the very
  // first tab before any project has ever been picked.
  async openNewSessionTab() {
    const root = this.projectRoot;
    const id = this.generateId();
    this.sessions.set(id, new Session(id, root));
    this.activeSessionId = id;
    if (root) this._lastActiveByRoot.set(root, id);
    // 'sessionList' first: it's exempt from the webview's per-message
    // sessionId gate and is what teaches the frontend the active session
    // just changed. Sending 'restore'/'sessionLoaded' (both gated) before it
    // would have them silently dropped, since the frontend's local
    // activeSessionId is still the OLD tab's until it sees an exempt
    // message — see resolveWebviewView's postMessage wrapper.
    this._sendSessionList();
    this.restoreMessages();
    const memory = root ? await this.loadProjectMemory() : '';
    // A brand-new chat has no usage yet — 0/null, same shape loadProjectSession
    // sends, so the frontend never has to special-case "just-created" vs.
    // "restored with nothing spent".
    this.view?.webview.postMessage({
      type: 'sessionLoaded', count: 0, memory, projectRoot: root,
      sessionPrompt: 0, sessionCompletion: 0, sessionTotal: 0, estimatedCost: null, costKnown: true,
    });
    // Same reason loadProjectSession does it: 'restore' wipes the transcript,
    // and with it the dev server's card and the dock row pointing at it. A new
    // tab is not a new machine — anything still running has to be re-announced
    // or its Stop button exists nowhere at all.
    this._sendLiveCardState();
  }

  // Switches the ACTIVE tab to the session `sessionId` — used by tab clicks.
  // Unlike the dropdown's webview-message handler (case 'setProjectRoot',
  // which itself refuses while isBusy before ever calling _switchProjectRoot),
  // tab clicks never refuse — with per-session state, and sessionContext
  // binding a running turn to the session it started in, letting a turn keep
  // running in the background while the user switches away is the entire
  // point of tabs. Never touches the real VS Code workspace/Explorer or
  // navy.projectRoot — switching between a project's own chats isn't a
  // change of project at all.
  async switchSessionTab(sessionId) {
    if (!sessionId || !this.sessions.has(sessionId) || sessionId === this.activeSessionId) return;
    this.activeSessionId = sessionId;
    if (this.projectRoot) this._lastActiveByRoot.set(this.projectRoot, sessionId);
    // 'sessionList' first — see openNewSessionTab's comment. A direct tab
    // click already updated the frontend's activeSessionId optimistically
    // before this ever runs, so this is a no-op for that caller — but
    // closeSessionTab also calls this to fall back to a sibling the
    // frontend had NO advance notice of, and without 'sessionList' arriving
    // first, that sibling's 'restore'/'sessionLoaded' would be silently
    // dropped by the gate, leaving the chat showing blank/welcome instead
    // of that sibling's real history.
    this._sendSessionList();
    await this.loadProjectSession();
  }

  // Closes a tab. A running turn is aborted first (same as pressing Stop)
  // rather than left orphaned, writing to a session nobody can see anymore.
  // Refuses to close a project's very last remaining chat — there must
  // always be at least one per project that has any open at all (other
  // projects' chat counts are irrelevant here, tabs only compete with their
  // own siblings).
  async closeSessionTab(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const siblings = [...this.sessions.values()].filter(s => s.projectRoot === session.projectRoot);
    if (siblings.length <= 1) return;
    session.abortController?.abort();
    // A goal waiting to resume itself would otherwise fire into a closed tab.
    this._cancelGoalResume(session.goal);
    for (const [, approval] of session.pendingApprovals) approval.resolve(false);
    for (const [, approval] of session.pendingCommandApprovals) approval.resolve(false);
    for (const [, question] of session.pendingQuestions) question.resolve(null);
    this._disposeSession(session);
    this.sessions.delete(sessionId);
    // Closing is permanent, so the chat's own file goes with it. Dropping the
    // session from memory alone left .navy/chats/<id>.json on disk, and
    // _ensureProjectChatsLoaded resurrected the tab on the next window reload
    // — a closed tab that keeps coming back is indistinguishable from a bug.
    // Deliberately AFTER the in-memory delete: a failed unlink (file already
    // gone, read-only checkout) must not keep the tab open.
    await this._deleteChatFile(session);
    if (this.activeSessionId === sessionId) {
      const sibling = siblings.find(s => s.id !== sessionId);
      await this.switchSessionTab(sibling.id);
    } else {
      this._sendSessionList();
    }
  }

  // Removes a chat's persisted file. Also cancels its pending debounced save,
  // which would otherwise fire a few hundred ms later and write the file
  // straight back — the one ordering mistake that would silently undo this.
  async _deleteChatFile(session) {
    clearTimeout(session._cpSaveTimer);
    session._cpSaveTimer = undefined;
    if (!session.projectRoot || !session.id) return;
    const file = path.join(this.getNavyDir(session.projectRoot), 'chats', session.id + '.json');
    try { await vscode.workspace.fs.delete(vscode.Uri.file(file)); }
    catch { /* never written (unsaved/blank chat), or already gone — nothing to do */ }
  }

  // Summary for the tab strip: id, display name, and whether a turn is
  // currently running in it (drives the per-tab busy spinner). Only the
  // CURRENTLY ACTIVE project's own chats are included — tabs are children
  // of a project, not a flat list spanning every project ever opened. The
  // name is drawn from the chat's first user message (like a browser tab
  // titling itself from the page), not the project name — the project is
  // already shown once, above, in the dropdown.
  // The tab strip always describes what is ON SCREEN, so the root is read
  // from the VISIBLE session directly — deliberately NOT `this.projectRoot`,
  // which goes through the active-session proxy and therefore resolves to the
  // *turn's* project whenever this runs inside sessionContext.run. A
  // background tab's turn ending calls _sendSessionList from its own context
  // (see _askNavyTurn's finally block), and 'sessionList' is exempt from the
  // webview's per-message session gate, so using the proxy here would replace
  // the visible project's tab strip with a different project's tabs.
  _sessionSummaries() {
    const root = this.sessions.get(this.activeSessionId)?.projectRoot ?? '';
    return [...this.sessions.entries()]
      .filter(([, s]) => s.projectRoot === root)
      .map(([id, s]) => {
        const first = s.messages.find(m => m.role === 'user' && typeof m.text === 'string' && m.text.trim());
        const text = (first ? shownText(first) : '').trim();
        const name = text ? (text.length > 40 ? text.slice(0, 40) + '…' : text) : 'New Chat';
        return { id, name, root: s.projectRoot, busy: s.isBusy, active: id === this.activeSessionId };
      });
  }

  _sendSessionList() {
    this.view?.webview.postMessage({ type: 'sessionList', sessions: this._sessionSummaries() });
  }

  async setModel(model) {
    if (!model) return;
    const config = vscode.workspace.getConfiguration('navy');
    await config.update('model', model, true);
    await this.loadModels();
  }

  // Curated fallbacks — shown ONLY when the live /models fetch fails (no API key,
  // offline, endpoint down) so the dropdown is never empty. The live list is
  // always preferred, so a provider adding/removing a model is reflected
  // automatically without a Navy update.
  static MODEL_FALLBACKS = {
    openai:     ['gpt-4o', 'gpt-4o-mini', 'o3', 'o3-mini', 'o1', 'gpt-4-turbo'],
    anthropic:  ['claude-opus-4-8', 'claude-sonnet-5', 'claude-haiku-4-5-20251001', 'claude-3-5-sonnet-20241022'],
    deepseek:   ['deepseek-chat', 'deepseek-reasoner'],
    gemini:     ['gemini-2.5-pro', 'gemini-2.0-flash', 'gemini-1.5-pro', 'gemini-1.5-flash'],
    xai:        ['grok-3', 'grok-3-mini', 'grok-2'],
    // z.ai had NO entry at all, so a failed fetch left its dropdown empty with
    // nothing to pick — the "No models" report. Taken from a live
    // /api/paas/v4/models.
    zai:        ['glm-5.2', 'glm-5.1', 'glm-5', 'glm-4.7', 'glm-4.6', 'glm-4.5-air'],
    groq:       ['moonshotai/kimi-k2-instruct', 'llama-3.3-70b-versatile', 'llama-3.1-8b-instant'],
    openrouter: ['openai/gpt-4o', 'anthropic/claude-opus-4', 'google/gemini-2.0-flash', 'deepseek/deepseek-r1'],
    // Shown only when the live /models call fails (no key yet, or offline), so
    // the dropdown still offers something recognisable to pick.
    // Per Kimi's own platform docs; the previous list was the K2-preview era
    // (kimi-k2-turbo-preview, kimi-k2-0711-preview, moonshot-v1-128k) and those
    // ids are no longer what the platform leads with.
    moonshot:   ['kimi-k3', 'kimi-k2.7-code-highspeed', 'kimi-k2.6', 'kimi-latest'],
    qwen:       ['qwen3-coder-plus', 'qwen-max', 'qwen-plus', 'qwen-turbo'],
    // Taken from a live /v1/models on api.minimax.io — the previous list had
    // MiniMax-M1 and MiniMax-Text-01, which the API no longer serves.
    minimax:    ['MiniMax-M2.7', 'MiniMax-M3', 'MiniMax-M2.5', 'MiniMax-M2'],
    mimo:       ['mimo-v2-pro', 'mimo-v2-flash', 'mimo-v2-omni'],
    // Each taken from that provider's live /models. All three serve the list
    // without a key, so these show only when the network is down.
    deepinfra:  ['zai-org/GLM-5.3', 'moonshotai/Kimi-K3', 'deepseek-ai/DeepSeek-V4-Pro', 'Qwen/Qwen3.8-Max', 'MiniMaxAI/MiniMax-M3', 'meta-llama/Llama-3.3-70B-Instruct-Turbo'],
    opencode:   ['claude-sonnet-5-5', 'gpt-5.5', 'gemini-3.5-flash', 'kimi-k3', 'glm-5.3', 'qwen3.8-max'],
    'opencode-go': ['glm-5.3', 'kimi-k3', 'kimi-k2.7-code', 'deepseek-v4-pro', 'qwen3.8-max', 'minimax-m3'],
  };

  // ── Provider connection self-test ──────────────────────────────────────────
  // Providers fail in ways that all look alike from the chat: a wrong base URL,
  // a key from the wrong region, an empty balance and an actually-bad key all
  // surface as "it didn't work". Three shipped broken defaults were each found
  // only by someone trying that provider by hand. This turns that into one
  // command that says which of those it is.
  //
  // Pure: takes the outcome of a request and returns the verdict, so every
  // branch is testable without a network. `body` is the raw response text,
  // which is where providers put the detail their status code omits.
  static diagnoseProviderResponse({ provider, url, hasKey, status, body, models, networkError }) {
    const alt = NavyCoderViewProvider.REGIONAL_ALTERNATES[provider];
    const regionHint = alt
      ? ` ${providerDisplayName(provider)} also runs a ${alt.label} endpoint at ${alt.url} — a key issued for one region is rejected by the other exactly like an invalid key. Set navy.apiBase to switch.`
      : '';

    if (networkError) {
      const dns = /ENOTFOUND|EAI_AGAIN/i.test(networkError);
      const refused = /ECONNREFUSED/i.test(networkError);
      return {
        ok: false,
        kind: refused ? 'unreachable' : dns ? 'dns' : 'network',
        title: refused ? 'Nothing is listening at that address' : dns ? 'That host does not resolve' : 'Could not reach the provider',
        detail: refused
          ? `${url} refused the connection.${provider === 'ollama' ? ' If this is local Ollama, is `ollama serve` running?' : ''}`
          : `${url} — ${networkError}`,
      };
    }

    if (status === 200 && Array.isArray(models) && models.length) {
      return {
        ok: true, kind: 'ok',
        title: `${providerDisplayName(provider)} is working`,
        detail: `${url} returned ${models.length} model${models.length === 1 ? '' : 's'}: ${models.slice(0, 4).join(', ')}${models.length > 4 ? ', …' : ''}`,
      };
    }
    // A 200 that isn't a model list means the URL is serving something else —
    // a docs page, a proxy's index, an SPA shell. Reachable is not correct.
    if (status === 200) {
      return {
        ok: false, kind: 'not_an_api',
        title: 'That URL answered, but not with a model list',
        detail: `${url} returned 200 and no models. This is usually a base URL pointing at a website rather than the API root.`,
      };
    }
    if (status === 401 || status === 403) {
      return {
        ok: false, kind: hasKey ? 'auth' : 'no_key',
        title: hasKey ? 'The key was rejected' : 'This provider needs an API key',
        detail: hasKey
          ? `${url} rejected the key.${regionHint} Otherwise the key may be revoked, or belong to a different provider.`
          : `${url} requires authentication and no key is saved. Open Settings (gear icon) and add one.`,
      };
    }
    if (status === 404) {
      return {
        ok: false, kind: 'wrong_base',
        title: 'That URL does not serve a model list',
        detail: `${url} returned 404. The base URL is almost certainly wrong — this is not the API root for ${providerDisplayName(provider)}. Clear navy.apiBase to return to the built-in default.`,
      };
    }
    if (status === 402 || /insufficient[_ ](balance|credit|funds)|credit balance is too low/i.test(body || '')) {
      return {
        ok: false, kind: 'balance',
        title: 'Reachable and authenticated, but the account has no balance',
        detail: `${url} accepted the key and refused on billing. Top the account up; nothing in Navy needs changing.`,
      };
    }
    if (status === 429) {
      return {
        ok: false, kind: 'rate_limit',
        title: 'Reachable and authenticated, but rate limited right now',
        detail: `${url} returned 429. The connection is fine — this is a per-minute or quota limit on the account.`,
      };
    }
    return {
      ok: false, kind: 'http',
      title: `Unexpected response (HTTP ${status})`,
      detail: `${url} — ${String(body || '').slice(0, 300) || 'no response body'}`,
    };
  }

  // Providers that run separate mainland-China and international endpoints. A
  // key from the wrong one fails as a plain 401, so the self-test names the
  // alternative instead of leaving the user to discover it.
  static REGIONAL_ALTERNATES = {
    moonshot: { url: 'https://api.moonshot.cn/v1', label: 'mainland-China' },
    qwen:     { url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', label: 'mainland-China' },
    minimax:  { url: 'https://api.minimax.chat/v1', label: 'mainland-China' },
    zai:      { url: 'https://open.bigmodel.cn/api/paas/v4', label: 'mainland-China' },
  };

  // Runs the self-test against the CURRENTLY configured provider and reports.
  async testProviderConnection() {
    const config = vscode.workspace.getConfiguration('navy');
    const provider = config.get('provider', 'ollama');
    const apiKey = await this.context.secrets.get('navy.apiKey.' + provider);
    const label = providerDisplayName(provider);

    // Ollama speaks its own API; everyone else goes through the shared builder.
    const req = provider === 'ollama'
      ? { url: this._ollamaBase() + '/api/tags', headers: ollamaAuthHeaders(this._ollamaKey ? await this._ollamaKey() : apiKey) }
      : this._modelListRequest(provider, config.get('apiBase', ''), config.get('host', 'http://localhost:11434'), apiKey);

    let verdict;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15000);
      const res = await fetch(req.url, { headers: req.headers, signal: ctrl.signal });
      clearTimeout(timer);
      const body = await res.text();
      let models = null;
      try {
        const data = JSON.parse(body);
        const raw = data.data || data.models || (Array.isArray(data) ? data : []);
        models = raw.map(m => (typeof m === 'string' ? m : (m && (m.id || m.name || m.model)))).filter(Boolean);
      } catch { /* not JSON — diagnoseProviderResponse treats that as "not an API" */ }
      verdict = NavyCoderViewProvider.diagnoseProviderResponse({
        provider, url: req.url, hasKey: Boolean(apiKey), status: res.status, body, models,
      });
    } catch (err) {
      verdict = NavyCoderViewProvider.diagnoseProviderResponse({
        provider, url: req.url, hasKey: Boolean(apiKey), networkError: err?.message || String(err),
      });
    }

    this.log?.(`provider self-test — ${label}: ${verdict.title} :: ${verdict.detail}`);
    const show = verdict.ok ? vscode.window.showInformationMessage : vscode.window.showWarningMessage;
    show(`Navy — ${verdict.title}`, { modal: false, detail: verdict.detail }, 'Open Settings')
      .then?.((pick) => { if (pick === 'Open Settings') vscode.commands.executeCommand('workbench.action.openSettings', 'navy.'); });
    return verdict;
  }

  // Where a provider's model list lives, and how to authenticate to it.
  // Anthropic needs its own auth header; everyone else (openai, deepseek,
  // gemini, xai, zai, groq, openrouter, moonshot, qwen, minimax, mimo, lmstudio,
  // custom) is OpenAI-compatible and shares the Bearer + /models shape.
  //
  // Split out so the connection self-test builds its request through the exact
  // same code as a real model fetch. A diagnostic that constructs its own URL
  // can report success against a URL the product never uses — which is how
  // three providers shipped with base URLs that had never worked.
  _modelListRequest(provider, apiBase, host, apiKey) {
    const headers = { 'Content-Type': 'application/json' };
    if (provider === 'anthropic') {
      const url = (apiBase || ANTHROPIC_BASE).replace(/\/$/, '') + '/v1/models?limit=100';
      if (apiKey) { headers['x-api-key'] = apiKey; headers['anthropic-version'] = '2023-06-01'; }
      return { url, headers };
    }
    const base = openAiCompatBase(provider, apiBase, host) || host;
    if (apiKey) headers['Authorization'] = 'Bearer ' + apiKey;
    // What the provider wants beyond the key (OpenCode: a named client and a
    // session id) - the same ones a chat request carries.
    Object.assign(headers, providerRequestHeaders(provider));
    return { url: base.replace(/\/$/, '') + '/models', headers };
  }

  // GET a provider's /models list. Returns an array of model ids, or null on any
  // failure (caller falls back). Handles OpenAI ({data:[{id}]}) and bare-array
  // shapes, and follows Anthropic-style has_more/last_id pagination (≤3 pages).
  // `contextsOut`, when given, is a Map filled with modelId → context window for
  // any provider that reports one in its own model list. OpenRouter does
  // (`context_length`), as do vLLM (`max_model_len`) and several other
  // OpenAI-compatible servers — reading it here costs nothing extra, since the
  // list is already being fetched, and a live answer from the provider is
  // always better than the MODEL_CONTEXT snapshot. Optional so the existing
  // two-argument callers (and tests) are unaffected.
  // `rawOut`, when given, is a Map filled with modelId → the provider's whole
  // list entry, for what only the caller knows how to read: which models can
  // chat (_sanitizeModelList) and what they cost (_noteLivePrices).
  async _fetchModelList(url, headers, contextsOut, rawOut) {
    try {
      const all = [];
      let pageUrl = url;
      for (let page = 0; page < 3 && pageUrl; page++) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 8000);
        const res = await fetch(pageUrl, { headers, signal: ctrl.signal });
        clearTimeout(timer);
        if (!res.ok) return all.length ? all : null;
        const data = await res.json();
        const raw = data.data || data.models || (Array.isArray(data) ? data : []);
        if (contextsOut || rawOut) {
          for (const m of raw) {
            if (!m || typeof m === 'string') continue;
            const id = m.id || m.name;
            if (!id) continue;
            const ctx = contextOf(m);
            if (contextsOut && ctx) contextsOut.set(id, ctx);
            if (rawOut) rawOut.set(id, m);
          }
        }
        all.push(...raw.map(m => (typeof m === 'string' ? m : (m && (m.id || m.name)))).filter(Boolean));
        pageUrl = (data.has_more && data.last_id)
          ? url + (url.includes('?') ? '&' : '?') + 'after_id=' + encodeURIComponent(data.last_id)
          : null;
      }
      return all.length ? all : null;
    } catch { return null; }
  }

  // Pure: provider-specific cleanup of a live /models list.
  //  • gemini returns ids as "models/gemini-…" — strip the prefix (their chat
  //    endpoint accepts the bare id, and the prefixed form is ugly in the UI).
  //  • openai lists EVERY model (whisper, tts, dall-e, embeddings…) — keep only
  //    chat-capable families, but never filter down to empty (future-proofing).
  //  • deepinfra lists everything it hosts (image, video, speech, embeddings)
  //    and opencode lists free models that answer its own client only. Both
  //    say so in the list entry rather than the id, so that takes `raw` (see
  //    _fetchModelList); without it the list is left as it came.
  _sanitizeModelList(provider, list, raw) {
    if (!list) return list;
    let out = usableModels(provider, list, raw);
    if (provider === 'gemini') out = out.map(id => id.replace(/^models\//, ''));
    if (provider === 'openai') {
      const chat = out.filter(id =>
        /^(gpt-|o[0-9]|chatgpt)/.test(id) &&
        !/(embedding|whisper|tts|audio|realtime|dall-e|image|moderation|transcribe|davinci|babbage|search)/.test(id));
      if (chat.length) out = chat;
    }
    return out;
  }

  // Pure: decide the final dropdown list. Prefer the live list; fall back to the
  // curated list; always keep the user's active model selectable even if the
  // provider dropped it from the live list. Returns { models, error }.
  _mergeModelList(fetched, fallback, activeModel) {
    const live = fetched && fetched.length;
    let models = (live ? fetched : (fallback || [])).slice();
    const error = (!live && !(fallback && fallback.length))
      ? "Couldn't fetch models — check your API key or base URL." : undefined;
    models.sort((a, b) => a.localeCompare(b));
    if (activeModel && models.length && !models.includes(activeModel)) models = [activeModel, ...models];
    return { models, error };
  }

  async loadModels(force = false) {
    const config = vscode.workspace.getConfiguration('navy');
    const host = config.get('host', 'http://localhost:11434').replace(/\/$/, '');
    const provider = config.get('provider', 'ollama');
    const apiBase = config.get('apiBase', '');
    const apiKey = await this.context.secrets.get('navy.apiKey.' + provider)
                || await this.context.secrets.get('navy.apiKey') || '';
    const currentModel = config.get('model', '');

    // Cleared up front so a provider switch can never leave the previous
    // provider's window on screen: whichever branch below resolves one will set
    // it again, and if none does the picker stays hidden rather than offering
    // sizes for a model that isn't loaded. Telling the webview matters as much
    // as clearing the field — clearing only the field left the control
    // displaying the old model's sizes indefinitely, since nothing ever sent a
    // follow-up message to blank it.
    this._applyContextWindow(null, false);

    // Ollama — native tags endpoint (+ context length). Cloud mode points the
    // same endpoints at ollama.com with a bearer token; see _ollamaBase.
    if (provider === 'ollama') {
      const base = this._ollamaBase();
      try {
        const response = await fetch(base + '/api/tags', { headers: ollamaAuthHeaders(apiKey) });
        if (!response.ok) throw new Error('Ollama returned ' + response.status + (response.status === 401 ? ' (Unauthorized — Ollama Cloud needs an API key)' : ''));
        const data = await response.json();
        const models = (data.models || []).map((m) => m.name || m.model).filter(Boolean).sort();
        if (models.length > 0 && !models.includes(currentModel)) await config.update('model', models[0], true);
        const activeModel = config.get('model', models[0] || currentModel);
        this.view?.webview.postMessage({ type: 'models', models, currentModel: activeModel });
        this.fetchModelContext(base, activeModel, apiKey);
      } catch (error) {
        this.view?.webview.postMessage({ type: 'models', models: [], currentModel, error: error.message });
      }
      return;
    }

    // Everyone else exposes a /models list. Anthropic needs its own auth header;
    // the rest (openai, deepseek, gemini, xai, zai, groq, openrouter, lmstudio,
    // custom) are OpenAI-compatible and share the same Bearer + /models shape.
    const { url, headers } = this._modelListRequest(provider, apiBase, host, apiKey);

    // Cache successful fetches for 5 min so opening settings / switching the model
    // dropdown doesn't hit the network every time. Cache key includes the URL and
    // whether a key is present, so a provider/base/key change re-fetches.
    const cacheKey = provider + '|' + url + '|' + (apiKey ? 'k' : '');
    let fetched;
    // Windows the provider itself reported, keyed by its own model ids — cached
    // alongside the list so a cache hit doesn't lose them and silently drop the
    // badge back to the MODEL_CONTEXT snapshot.
    let liveContexts = new Map();
    if (!force && this._modelListCache?.key === cacheKey && Date.now() - this._modelListCache.time < 300_000) {
      fetched = this._modelListCache.models;
      liveContexts = this._modelListCache.contexts || liveContexts;
    } else {
      const contexts = new Map();
      const raw = new Map();
      fetched = this._sanitizeModelList(provider, await this._fetchModelList(url, headers, contexts, raw), raw);
      this._noteLivePrices(provider, raw);
      liveContexts = contexts;
      if (fetched && fetched.length) this._modelListCache = { key: cacheKey, time: Date.now(), models: fetched, contexts };
    }

    let activeModel = config.get('model', currentModel);
    // If we have an authoritative LIVE list and the configured model isn't in it,
    // it's stale for this provider (typically right after switching providers, when
    // navy.model still holds the old provider's model). Default to the first real
    // model and persist it, so the next chat doesn't 400 on an invalid model.
    // Only when live — a failed fetch (fallback) must not clobber the user's choice.
    if (fetched && fetched.length && !fetched.includes(activeModel)) {
      activeModel = fetched[0];
      await config.update('model', activeModel, true);
    }
    const { models, error } = this._mergeModelList(fetched, NavyCoderViewProvider.MODEL_FALLBACKS[provider], activeModel);
    this.view?.webview.postMessage({ type: 'models', models, currentModel: activeModel, ...(error ? { error } : {}) });

    // _sanitizeModelList can rewrite an id for display (Gemini's "models/" prefix
    // is stripped), so look the live value up under both the displayed name and
    // the provider's own raw id before falling back to the snapshot table.
    const rawId = [...liveContexts.keys()].find(k => k === activeModel || k.endsWith('/' + activeModel) || k.split('/').pop() === activeModel);
    const reported = liveContexts.get(activeModel) ?? (rawId ? liveContexts.get(rawId) : undefined);
    const ctx = resolveModelContext(activeModel, reported);
    if (ctx) this._applyContextWindow(ctx, reported !== undefined);
  }

  async fetchModelContext(host, model, apiKey) {
    try {
      const res = await fetch(host + '/api/show', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...ollamaAuthHeaders(apiKey) },
        body: JSON.stringify({ name: model })
      });
      if (!res.ok) return;
      const data = await res.json();
      this._recordOllamaThinking(model, data);
      const modelInfo = (data && typeof data.model_info === 'object' && data.model_info) || {};

      // Ollama reports the window under an ARCHITECTURE-prefixed key —
      // `llama.context_length`, `qwen2.context_length`, `gptoss.context_length`,
      // `deepseek4.context_length`, … — never a fixed `llm.` prefix. Looking
      // only for `llm.context_length` (and for `parameters.context_length`,
      // where `parameters` is actually a newline-delimited STRING, not an
      // object) meant this never once found a value: the context badge stayed
      // permanently blank, the context-fill bar never moved, and — because
      // this same field is what sets `num_ctx` on every Ollama request — Navy
      // never asked for a context window at all, silently leaving long
      // conversations to be truncated at Ollama's own small default.
      const archKey = Object.keys(modelInfo).find(k => k.endsWith('.context_length'));
      const archMax = Number(modelInfo[archKey] ?? modelInfo['llm.context_length'] ?? data.context_length ?? 0);
      // A Modelfile may pin num_ctx. Take whichever is LARGER: Navy sets num_ctx
      // explicitly on every request, so a Modelfile default doesn't constrain
      // what can be asked for — but a Modelfile that pins something ABOVE what
      // the architecture reports is still a real, usable window.
      const pinned = Number(/^\s*num_ctx\s+(\d+)/mi.exec(String(data.parameters || ''))?.[1] || 0);
      const detected = Math.max(
        Number.isFinite(archMax) ? archMax : 0,
        Number.isFinite(pinned) ? pinned : 0);
      if (detected <= 0) return; // unknown — leave the badge hidden rather than guess

      this._applyContextWindow(detected, true);
    } catch (_) {}
  }

  // What the previous turn actually changed, and what its last check said -
  // taken from the diff and command cards that turn saved. When the person
  // follows up with "it still doesn't work", the model used to see only its own
  // reply and a ledger line saying it "wrote cart.js": not WHAT it changed, so
  // it could make the same failed change again, or undo the one that helped.
  // Bounded, and only the turn just before this one.
  // A turn's net change, one diff per file it wrote, from the undo checkpoints:
  // each file's text before the turn's first write to it, against the file now.
  // Recorded however Navy runs - the diff cards exist only where the panel
  // records them. Bounded by `budget` characters; past it, the rest is named.
  _turnDiffs(turnId, budget) {
    let used = 0;
    const diffs = [];
    const add = (name, body) => {
      const text = `--- ${name}\n${body}`;
      if (used + text.length > budget) { if (!diffs.at(-1)?.startsWith('(and more')) diffs.push('(and more changes, not shown)'); return; }
      diffs.push(text);
      used += text.length;
    };
    // One turn, or several (a /goal's turns, so its diff runs from where the goal
    // started): checkpoints are in order, so the first one per file is the text
    // before any of those turns touched it.
    const ids = new Set((Array.isArray(turnId) ? turnId : [turnId]).filter(Boolean));
    const before = new Map();
    for (const cp of (ids.size && this.checkpoints) || []) {
      if (ids.has(cp.turnId) && cp.kind === 'edit' && typeof cp.originalText === 'string' && !before.has(cp.filePath)) {
        before.set(cp.filePath, cp.originalText);
      }
    }
    const root = this.projectRoot || '';
    for (const [filePath, original] of before) {
      let now = null;
      try { now = fs.readFileSync(filePath, 'utf8'); } catch { /* deleted since */ }
      const name = root ? path.relative(root, filePath) : path.basename(filePath);
      if (now === null) { add(name, '(deleted)'); continue; }
      const d = unifiedDiff(original, now, { maxLines: 160 });
      add(name, !d ? '(rewritten in full - too much changed to show line by line)' : d.text || '(no net change)');
    }
    return { diffs, add, files: before.size };
  }

  _previousTurnRecord() {
    const prev = [...this.messages].reverse().find(m => m.role === 'assistant');
    const cards = Array.isArray(prev?.cards) ? prev.cards : [];
    const { diffs, add, files } = this._turnDiffs(prev?.meta?.turnId, 3500);
    if (!files) {
      for (const c of cards) {
        if (c.kind !== 'diff' || c.status !== 'applied') continue;
        add(c.path, c.rewritten ? '(rewritten in full - too much changed to show line by line)'
          : c.dropped || !c.hunks ? '(changed - not recorded)' : String(c.hunks));
      }
    }
    const check = [...cards].reverse().find(c => c.tool === 'run_command' || c.tool === 'run_tests');
    let checkLine = '';
    if (check && typeof check.result === 'string' && /^Exit code: \d+/.test(check.result)) {
      const cmd = check.args?.command || check.args?.filter || check.tool;
      const exit = check.result.match(/^Exit code: (\d+)/)[1];
      const tail = check.result.slice(-600).trim();
      checkLine = `Its last check: \`${cmd}\` exited ${exit}${exit !== '0' ? '. End of its output:\n' + tail : '.'}`;
    }
    if (!diffs.length && !checkLine) return '';
    return '## What the previous turn changed (recorded by Navy - NOT your words; if this request follows up on it, build on or undo these changes deliberately rather than repeating them)\n'
      + (diffs.length ? '```diff\n' + diffs.join('\n') + '\n```\n' : '')
      + checkLine;
  }

  // What Ollama says the model can do about thinking, from the same /api/show
  // answer: `capabilities` lists "thinking" for a model that reasons, and
  // `thinking.values` (newer Ollama) the levels it takes, e.g. false/low/high/
  // max. ollamaThink maps Navy's thinking level onto exactly these - see
  // src/thinking.js. Nothing recorded means an older Ollama, and the name list
  // there still applies.
  _recordOllamaThinking(model, data) {
    const caps = Array.isArray(data?.capabilities) ? data.capabilities : null;
    if (!model || !caps) return;
    const info = data?.thinking?.thinking || data?.thinking || null;
    if (!this._ollamaThinking) this._ollamaThinking = new Map();
    this._ollamaThinking.set(model, {
      supported: caps.includes('thinking'),
      vision: caps.includes('vision'),
      values: Array.isArray(info?.values) ? info.values : null,
      def: info?.default,
    });
  }

  // Single place where "what window did the provider report" (`max`) becomes
  // "what window is Navy actually using" (`modelContextLength`) — every source
  // of a window routes through here so the clamp, the persisted user choice,
  // and the message to the webview can never be applied by one caller and
  // forgotten by another.
  //
  // navy.contextWindow of 0 means Max: the effective window then tracks the
  // model, so switching from an 8k model to a 1M one just works instead of
  // staying pinned to whatever number was right for the previous model. An
  // explicit choice is always clamped to what the model really supports, so a
  // stale larger pick can never ask for a window that doesn't exist.
  //
  // `live` records whether `max` came from the provider itself or from the
  // MODEL_CONTEXT snapshot, purely so the UI can say which.
  _applyContextWindow(max, live) {
    this.modelContextMax = Number.isFinite(max) && max > 0 ? max : null;
    // Remembered so setContextWindow can re-post without having to re-derive
    // where the maximum originally came from.
    this._contextWindowWasLive = Boolean(live);
    if (!this.modelContextMax) {
      this.modelContextLength = null;
      this.view?.webview.postMessage({ type: 'contextWindow', max: null, current: null, options: [] });
      return;
    }
    const chosen = Number(vscode.workspace.getConfiguration('navy').get('contextWindow', 0)) || 0;
    this.modelContextLength = chosen > 0 ? Math.min(chosen, this.modelContextMax) : this.modelContextMax;
    this.view?.webview.postMessage({
      type: 'contextWindow',
      max: this.modelContextMax,
      current: this.modelContextLength,
      options: contextWindowOptions(this.modelContextMax),
      // Only Ollama takes num_ctx from this; elsewhere the window is fixed by
      // the API and the choice only affects when Navy treats the chat as full.
      adjustable: vscode.workspace.getConfiguration('navy').get('provider', 'ollama') === 'ollama',
      live: Boolean(live),
    });
  }

  // Per-file edit caps for one turn. Clamped rather than trusted: these guard
  // against a model looping on one file, so a configuration that disables the
  // guard (zero, negative) or inverts it must still leave something coherent
  // standing. An inverted pair raises the HARD cap to meet the soft one rather
  // than lowering the soft cap — someone who set them apart wanted more rope,
  // not less, and silently tightening a guard is the surprising direction.
  _fileEditCaps() {
    const cfg = vscode.workspace.getConfiguration('navy');
    const soft = Math.max(1, Math.round(Number(cfg.get('fileEditSoftCap', 5)) || 5));
    const hard = Math.max(soft, Math.round(Number(cfg.get('fileEditHardCap', 10)) || 10));
    return { soft, hard };
  }

  // How many characters of conversation Navy is willing to assemble, derived
  // from the window the active model really has. See the constants at the top
  // of this file for why the factors are what they are.
  //
  // Reads modelContextLength, NOT modelContextMax: the former is the user's
  // navy.contextWindow choice already clamped to what the model supports, which
  // is exactly what that setting is documented to control ("only affects when
  // Navy treats the chat as full"). Deriving from the max instead would ignore
  // a deliberate choice, and re-applying the clamp here would duplicate logic
  // that already lives in _applyContextWindow and could drift from it.
  // navy.modelPricing, read at the call site rather than baked into
  // estimateCost, which stays pure. See src/providers/pricing.js.
  _modelPricingOverrides() {
    return vscode.workspace.getConfiguration('navy').get('modelPricing', {});
  }

  // Prices a provider states in its own model list (DeepInfra, OpenCode), kept
  // for the life of the window. A gateway resells other vendors' models at its
  // own rates, so its list is the only right source for them - see
  // src/providers/model-list.js.
  _noteLivePrices(provider, raw) {
    if (!raw) return;
    if (!this._livePrices) this._livePrices = new Map();
    for (const [id, entry] of raw) {
      const price = priceOf(entry);
      if (price) this._livePrices.set(provider + '|' + id, price);
    }
  }

  // The price `provider` itself listed for `model`, or null when it never said.
  _livePrice(provider, model) {
    return this._livePrices?.get(provider + '|' + model) || null;
  }

  _contextCharCaps() {
    const tokens = Number(this.modelContextLength) || 0;
    const compact = tokens
      ? Math.min(Math.floor(tokens * this._charsPerToken() * CONTEXT_FILL), CONTEXT_CHARS_CEILING)
      : CONTEXT_CHARS_FLOOR;
    return { compact, history: Math.floor(compact * HISTORY_CAP_FRACTION) };
  }

  // The user picking a size from the dropdown. Persisted globally (it's a
  // property of the machine's memory and the model, not of one project), then
  // re-resolved through the same path everything else uses.
  async setContextWindow(tokens) {
    const value = Number(tokens);
    const normalized = Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
    await vscode.workspace.getConfiguration('navy').update('contextWindow', normalized, vscode.ConfigurationTarget.Global);
    this._applyContextWindow(this.modelContextMax, this._contextWindowWasLive);
  }

  setThinkingLevel(level) {
    if (THINKING_LEVELS.includes(level)) {
      this.thinkingLevel = level;
      // Persist so the choice survives window reloads (fire-and-forget is fine here).
      vscode.workspace.getConfiguration('navy').update('thinkingLevel', level, vscode.ConfigurationTarget.Global);
      this.view?.webview.postMessage({ type: 'thinkingLevel', level });
    }
  }

  // ── Project session & memory ─────────────────────────────────────────────

  // Both accept an optional root override (defaulting to the active
  // project) so callers that need to write into a project's .navy/ dir
  // BEFORE it's necessarily the active one — e.g. persisted background
  // processes, which are keyed by whichever root spawned them, not
  // whichever one happens to be on-screen — don't have to fake-switch
  // projectRoot just to reuse this helper.
  //
  // The folder is in your profile (see src/data-dir.js), never in the project.
  getNavyDir(root = this.projectRoot) {
    return root ? projectDataDir(root) : null;
  }

  // git, for the few checks Navy makes on its own behalf - never for anything a
  // model asked for. Only in a trusted workspace, and with core.fsmonitor off:
  // a repository's own git config can name a program for git to run.
  // Resolves { code, stdout }; code is null when git could not run at all.
  _gitQuiet(args, cwd) {
    if (!cwd || !workspaceIsTrusted()) return Promise.resolve({ code: null, stdout: '' });
    return new Promise((resolve) => {
      let stdout = '';
      let proc;
      try {
        proc = spawn('git', ['-c', 'core.fsmonitor=false', ...args], { cwd, windowsHide: true });
      } catch {
        resolve({ code: null, stdout: '' });
        return;
      }
      proc.stdout.on('data', (d) => { stdout += d; });
      proc.stderr.on('data', () => {});
      proc.on('error', () => resolve({ code: null, stdout: '' }));
      proc.on('close', (code) => resolve({ code, stdout }));
    });
  }

  // Whether `git add -A` would pick this file up: inside the project, in a git
  // repository, and not ignored. False whenever that cannot be known.
  async _gitWouldCommit(fsPath) {
    const root = this.projectRoot;
    const rel = root ? path.relative(root, fsPath) : '';
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    const { code } = await this._gitQuiet(['check-ignore', '-q', '--', rel], root);
    return code === 1; // 0 ignored, 1 not ignored, 128 not a repository
  }

  // What Navy wrote as <project>/.navy/.gitignore, back when it kept its files
  // in the project. Recognised so the migration below can remove Navy's own
  // ignore file, and never one a person wrote.
  static LEGACY_NAVY_GITIGNORES = ['*\n', '*\n!.gitignore\n!commands/\n!commands/**\n'];

  // Creates the project's folder in the profile, with a project.json saying
  // which project it belongs to - its name alone carries only a short hash.
  async ensureNavyDir(root = this.projectRoot) {
    const dir = this.getNavyDir(root);
    if (!dir) return null;
    if (!this._navyDirsReady) this._navyDirsReady = new Set();
    if (this._navyDirsReady.has(dir)) return dir;
    try { await fs.promises.mkdir(dir, { recursive: true }); } catch {}
    const about = path.join(dir, 'project.json');
    try { await fs.promises.access(about); } catch {
      try { await fs.promises.writeFile(about, JSON.stringify({ path: path.resolve(root), name: path.basename(path.resolve(root)) }, null, 2) + '\n'); } catch {}
    }
    this._navyDirsReady.add(dir);
    return dir;
  }

  // Projects Navy worked in before 0.3.6 kept all of this in <project>/.navy.
  // Moved out on the first visit: everything except what is meant to live in
  // the project - the team's slash commands (commands/) and skills (skills/).
  // Nothing already in the profile folder is overwritten, and a file that
  // cannot be moved (a log a still-running process holds open) stays where it
  // is rather than stopping the rest.
  async _migrateProjectNavyDir(root) {
    if (!root) return;
    const old = path.join(root, '.navy');
    let entries;
    try { entries = await fs.promises.readdir(old, { withFileTypes: true }); } catch { return; }
    const stays = new Set(['commands', 'skills', '.gitignore']);
    const movable = entries.filter(ent => !stays.has(ent.name));
    const dest = await this.ensureNavyDir(root);
    if (!dest || foldPath(dest) === foldPath(old)) return;
    let moved = 0;
    const left = [];
    const exists = (p) => fs.promises.access(p).then(() => true, () => false);
    const moveInto = async (from, to) => {
      const st = await fs.promises.lstat(from);
      if (st.isDirectory()) {
        await fs.promises.mkdir(to, { recursive: true });
        for (const name of await fs.promises.readdir(from)) await moveInto(path.join(from, name), path.join(to, name));
        await fs.promises.rmdir(from).catch(() => {}); // stays if anything inside could not move
        return;
      }
      if (await exists(to)) { left.push(from); return; }
      try {
        await fs.promises.rename(from, to);
      } catch {
        // Another drive (the project on E:, the profile on C:), or a file in
        // use: copy it, then remove the original if that is allowed.
        await fs.promises.copyFile(from, to, fs.constants.COPYFILE_EXCL);
        try { await fs.promises.unlink(from); } catch { left.push(from); return; }
      }
      moved++;
    };
    for (const ent of movable) {
      try { await moveInto(path.join(old, ent.name), path.join(dest, ent.name)); }
      catch (err) { left.push(path.join(old, ent.name)); this.log?.(`could not move ${ent.name} out of ${old}: ${err.message}`); }
    }
    // Navy's own ignore file goes as well, and the folder with it, once nothing
    // of Navy's is left in it. One a person edited is theirs, and stays.
    let rest = [];
    try { rest = await fs.promises.readdir(old); } catch {}
    if (rest.length === 1 && rest[0] === '.gitignore') {
      try {
        const gi = await fs.promises.readFile(path.join(old, '.gitignore'), 'utf8');
        if (NavyCoderViewProvider.LEGACY_NAVY_GITIGNORES.includes(gi.replace(/\r\n/g, '\n'))) {
          await fs.promises.unlink(path.join(old, '.gitignore'));
          await fs.promises.rmdir(old);
        }
      } catch {}
    }
    if (moved) {
      this.log?.(`moved ${moved} file(s) of ${path.basename(root)}'s chats and memory from ${old} to ${dest}`
        + (left.length ? `; ${left.length} could not be moved and are still there` : ''));
      vscode.window.showInformationMessage(`Navy moved ${path.basename(root)}'s chats and memory out of the project, to ${dest}. `
        + 'Navy no longer keeps anything of its own inside your projects.');
    }
  }

  // A screenshot or a visual diff, shown in the chat under the tool that took
  // it. The PNG is written to the project's folder in the profile (never the
  // project) and the card keeps its path, so a reopened chat shows it again -
  // see src/screenshots.js for why it is a file rather than base64 in the chat.
  async _showToolImage(tool, image, callId) {
    const webview = this.view?.webview;
    if (!image || !image.data || !webview) return;
    try {
      const dir = await this.ensureNavyDir();
      if (!dir) return;
      const file = await saveScreenshot(dir, tool, image.data);
      if (!file) return;
      webview.postMessage({
        type: 'toolImage', tool, callId, file,
        uri: this._webviewFileUri(file),
        caption: image.caption || '',
      });
    } catch { /* a screenshot that cannot be saved must not fail the turn */ }
  }

  // A file path as something the panel may actually load. Empty when there is
  // no panel, or the file has since been pruned.
  _webviewFileUri(file) {
    const webview = this.view?.webview;
    if (!file || !webview?.asWebviewUri || !fs.existsSync(file)) return '';
    try { return String(webview.asWebviewUri(vscode.Uri.file(file))); } catch { return ''; }
  }

  // The chat as the panel needs it. An image card holds a file path, which
  // only the extension can turn into a URI the webview is allowed to load -
  // and a screenshot pruned since is marked so the card says as much instead
  // of showing a broken picture.
  _messagesForPanel() {
    return this.messages.map((m) => {
      // A chat saved before seeded briefs were kept apart shows what was typed,
      // not the brief it expanded into.
      if (m && m.role === 'user') {
        const shown = shownText(m);
        return shown === m.text ? m : { ...m, text: shown };
      }
      // A turn that did not finish says so under its cards - worded once, in
      // src/turn-history.js, for this and for the export alike.
      const note = m && m.role === 'assistant' ? endedNote(m) : '';
      if (note) m = { ...m, endedNote: note };
      if (!Array.isArray(m.cards) || !m.cards.some(c => c && c.kind === 'image')) return m;
      return {
        ...m,
        cards: m.cards.map((c) => {
          if (!c || c.kind !== 'image') return c;
          const uri = this._webviewFileUri(c.file);
          return uri ? { ...c, uri } : { ...c, missing: true };
        }),
      };
    });
  }

  // Opens a screenshot in the editor's image viewer. Only files Navy wrote
  // itself: the panel can name a path, so it must not be able to name any path.
  async openImageFile(file) {
    const full = path.resolve(String(file || ''));
    if (!foldPath(full).startsWith(foldPath(navyDataHome()) + path.sep)) return;
    if (!fs.existsSync(full)) {
      vscode.window.showInformationMessage('Navy: that screenshot is no longer kept — only the most recent ones are.');
      return;
    }
    try { await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(full)); }
    catch (e) { vscode.window.showWarningMessage('Navy: could not open the screenshot — ' + e.message); }
  }

  // Refreshes the webview from the ACTIVE session's already-in-memory state.
  // Does NOT read chat history from disk — that only ever happens once, in
  // _ensureProjectChatsLoaded, when a project is first activated this
  // window — so calling this repeatedly (every tab switch, every project
  // switch) can't re-import stale disk content over newer in-memory state.
  async loadProjectSession() {
    // Undo/redo history is per-chat: the redo stack must not survive a
    // switch (it holds the OTHER chat's files).
    if (this.redoStack.length) {
      this.redoStack = [];
      this.view?.webview.postMessage({ type: 'redoState', count: 0 });
    }
    this.restoreMessages();
    const memory = this.projectRoot ? await this.loadProjectMemory() : '';
    // Usage travels with 'sessionLoaded' too — restoring a chat or switching
    // to a sibling should show ITS accumulated cost immediately, not stay
    // blank until you happen to send another message in it.
    const usage = this._sessionUsage();
    this.view?.webview.postMessage({
      type: 'sessionLoaded',
      count: this.messages.length,
      memory,
      projectRoot: this.projectRoot,
      sessionPrompt: usage.prompt,
      sessionCompletion: usage.completion,
      sessionTotal: usage.prompt + usage.completion,
      estimatedCost: usage.prompt + usage.completion > 0 ? usage.cost : null,
      costKnown: usage.costKnown,
    });
    const rules = this.projectRoot ? await this.loadProjectRules() : '';
    this.view?.webview.postMessage({ type: 'rulesStatus', active: Boolean(rules) });
    this.view?.webview.postMessage({ type: 'checkpoints', count: this.checkpoints.length });
    this._postGoal();
    this._sendLiveCardState();
    this._replayPendingCards();
  }

  // ── Cards waiting in a chat you are not looking at ─────────────────────────
  // Approval cards (diffs, commands) and questions are drawn from one message
  // each, and the panel shows only the tab on screen. A turn in another tab -
  // a /goal running in its own tab above all - that asks for an approval
  // would otherwise wait for a card nobody can see. Each waiting card is kept
  // with its chat until it is answered: switching to that chat draws it again,
  // and while you are elsewhere VS Code tells you one is waiting.
  _trackPendingCard(session, sessionId, message) {
    if (!session || !message || message.replay) return;
    const cards = session.pendingCards || (session.pendingCards = new Map());
    if (PENDING_CARD_TYPES.has(message.type) && message.id) {
      cards.set(message.id, message);
      if (sessionId !== this.activeSessionId) this._notifyWaitingElsewhere(sessionId, message);
    } else if (RESOLVED_CARD_TYPES.has(message.type) && message.id) {
      cards.delete(message.id);
    }
  }

  _replayPendingCards() {
    const s = this._session;
    if (!s?.pendingCards?.size) return;
    const stillWaiting = (id) => s.pendingApprovals.has(id) || s.pendingCommandApprovals.has(id) || s.pendingQuestions.has(id);
    for (const [id, message] of s.pendingCards) {
      if (!stillWaiting(id)) { s.pendingCards.delete(id); continue; }
      this.view?.webview.postMessage({ ...message, replay: true });
    }
  }

  // One notice per chat at a time, not one per card: a goal that asks five
  // times in a row while you are in another tab is one thing to go and see.
  _notifyWaitingElsewhere(sessionId, message) {
    const s = this.sessions.get(sessionId);
    if (!s || s._waitingNoticeOpen) return;
    s._waitingNoticeOpen = true;
    const what = message.type === 'pendingDiff' ? 'a file change to approve'
      : message.type === 'pendingQuestion' ? 'a question for you'
      : 'a command to approve';
    const where = s.goal && s.goal.status !== 'met' ? `The goal "${String(s.goal.text).slice(0, 60)}"` : 'A chat in another tab';
    Promise.resolve(vscode.window.showInformationMessage(`Navy: ${where} is waiting - ${what}.`, 'Show'))
      .then((pick) => {
        s._waitingNoticeOpen = false;
        if (pick === 'Show' && this.sessions.has(sessionId)) {
          this.focus?.();
          return this.switchSessionTab(sessionId);
        }
      })
      .catch(() => { s._waitingNoticeOpen = false; });
  }

  // A chat tab created without switching to it: where a /goal works, so the
  // chat you typed it in stays free. Returns its id.
  _addBackgroundSession(root) {
    const id = this.generateId();
    this.sessions.set(id, new Session(id, root));
    this._sendSessionList();
    return id;
  }

  // Re-announces anything still RUNNING in this chat, because switching tabs
  // clears the view entirely while the work underneath carries on.
  //
  // Without this, leaving a tab and coming back left a dev server with no card
  // and no Stop button, and a running background task whose every later
  // message the frontend then discarded (its card is only created on 'start',
  // which had already been and gone) — so the task's final answer was lost
  // outright. Clear Chat already re-sent the run-project card for exactly this
  // reason; a tab switch needs the same treatment, for all three card kinds.
  _sendLiveCardState() {
    const post = (m) => this.view?.webview.postMessage(m);

    const runProject = this.bgProcesses.get('__run_project__');
    if (runProject?.proc) {
      const projectName = path.basename(this.projectRoot || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '');
      post({ type: 'runProjectStart', projectName, command: runProject.command });
      if (runProject.url) post({ type: 'runProjectReady', url: runProject.url });
    }

    for (const [taskId, worker] of this.bgWorkers) {
      post({ type: 'bgTaskUpdate', taskId, status: 'start', prompt: worker.prompt || '' });
    }

    for (const [id, entry] of this.bgProcesses) {
      if (id === '__run_project__' || !entry?.proc) continue;
      // Replays what has been captured so far, which also recreates the panel
      // (appendBgProcessOutput builds it on demand). A persisted process has no
      // in-memory buffer — an empty chunk still restores its panel and its
      // Stop control.
      post({ type: 'bgProcessOutput', id, chunk: entry.stdout || '' });
    }
  }

  // Persists the ACTIVE chat to its OWN file (.navy/chats/<id>.json) — never
  // a file shared with any other chat, so two chats on the same project can
  // never clobber each other's history. See _persistCheckpoints, which
  // writes the same file (also carrying checkpoints) on its own debounce.
  // Two callers write this file: _persistCheckpoints, on a 500ms debounce after
  // EVERY file edit, and saveProjectSession, awaited at the end of each turn.
  // They could previously run at the same time against the same path, which is an
  // interleaving hazard, and each re-serialized the whole chat - every message
  // plus up to 8 MB of checkpoint text - however little had actually changed. On a
  // long session that is the same ever-growing payload written over and over.
  //
  // Writes are therefore serialized per session (one in flight, at most one
  // re-run queued behind it), and a write whose content is byte-identical to the
  // previous one is skipped. That last part removes most of the work in practice:
  // the end-of-turn save usually finds exactly what the checkpoint debounce just
  // wrote a moment earlier.
  _writeChatFile() {
    const s = this._session;
    if (!s._writeInFlight) return this._startChatWrite(s);
    // A write is already running. Chain exactly ONE follow-up behind it and hand
    // every caller that arrives meanwhile the same promise. Awaiting this has to
    // mean 'my content is on disk' - returning the in-flight promise instead
    // would resolve the end-of-turn save as soon as an earlier checkpoint write
    // finished, before the turn's own messages had been written at all.
    if (!s._writeQueued) {
      s._writeQueued = s._writeInFlight.catch(() => {}).then(() => {
        s._writeQueued = null;
        return this._startChatWrite(s);
      });
    }
    return s._writeQueued;
  }

  _startChatWrite(s) {
    s._writeInFlight = this._writeChatFileNow(s).finally(() => { s._writeInFlight = null; });
    return s._writeInFlight;
  }

  async _writeChatFileNow(s) {
    const dir = await this.ensureNavyDir();
    if (!dir) return;
    const chatsDir = path.join(dir, 'chats');
    try { await vscode.workspace.fs.createDirectory(vscode.Uri.file(chatsDir)); } catch {}
    let bytes = 0;
    const keepCps = [];
    for (let i = s.checkpoints.length - 1; i >= 0; i--) {
      bytes += (s.checkpoints[i].originalText || '').length;
      if (bytes > 8_000_000) break;
      keepCps.unshift(s.checkpoints[i]);
    }
    try {
      // Serialized WITHOUT the timestamp so it can be compared against the last
      // write - including `updated` would make every payload unique and defeat the
      // check entirely. The timestamp is spliced onto the front afterwards, so the
      // big structure is stringified exactly once either way.
      const body = JSON.stringify({ id: s.id, messages: s.messages, digest: s.sessionDigest || '', goal: serializeGoal(s.goal), checkpoints: keepCps });
      if (body === s._lastWrittenBody) return;   // nothing changed since the last write
      s._updated = new Date().toISOString();
      const json = '{"updated":' + JSON.stringify(s._updated) + ',' + body.slice(1);
      await vscode.workspace.fs.writeFile(
        vscode.Uri.file(path.join(chatsDir, s.id + '.json')),
        Buffer.from(json, 'utf8')
      );
      // Recorded only after a write that actually succeeded, or a failed write
      // would be remembered as done and never retried.
      s._lastWrittenBody = body;
    } catch (e) { this.log?.('chat persist failed: ' + e.message); }
  }

  async saveProjectSession() {
    if (!this.projectRoot) return;
    await this._writeChatFile();
  }

  async loadProjectMemory() {
    const dir = this.getNavyDir();
    if (!dir) return '';
    try {
      const data = await vscode.workspace.fs.readFile(vscode.Uri.file(path.join(dir, 'memory.md')));
      return Buffer.from(data).toString('utf8').trim();
    } catch { return ''; }
  }

  async loadProjectRules() {
    // Merge EVERY well-known rule file found, not just the first — a project
    // commonly has a tool-agnostic AGENTS.md for shared team conventions AND
    // a small tool-specific file (.cursorrules, .navyrules) layering a
    // targeted tweak on top. "First file wins" meant adding either one
    // silently discarded ALL of the other: a repo that already had AGENTS.md
    // and then dropped in a two-line .navyrules note would lose the entire
    // rest of its conventions the moment Navy read rules at all. Ordered
    // broadest-first so a more Navy-specific file reads as a refinement of
    // (and, on conflict, an override for) the general ones before it —
    // matching the "later = can override earlier" convention already used
    // for navy.systemPrompt vs. the built-in tool-use rules.
    const root = this.projectRoot || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const sections = [];
    // These files come with the repository, and what they say goes into the
    // system prompt as standing instructions. In a workspace the user has not
    // trusted that is exactly where a hostile repo would put its own — the same
    // reason workspace skills are not loaded there (src/skills.js). The model
    // can still read them as files; they just are not obeyed as rules.
    const repoRulesAllowed = workspaceIsTrusted();
    if (root && !repoRulesAllowed) {
      this.log?.('project rule files (AGENTS.md, .cursorrules, …) not loaded: workspace not trusted');
    }
    if (root && repoRulesAllowed) {
      for (const name of ['AGENTS.md', '.github/copilot-instructions.md', '.cursorrules', '.navyrules']) {
        try {
          const data = await vscode.workspace.fs.readFile(vscode.Uri.file(path.join(root, name)));
          const text = Buffer.from(data).toString('utf8').trim();
          if (text) sections.push(`### From ${name}\n${text}`);
        } catch {}
      }
    }
    if (sections.length) return sections.join('\n\n');
    // Fall back to the Navy-managed rules.md in .navy/ only when NONE of the
    // well-known files above exist at all.
    const dir = this.getNavyDir();
    if (!dir) return '';
    try {
      const data = await vscode.workspace.fs.readFile(vscode.Uri.file(path.join(dir, 'rules.md')));
      return Buffer.from(data).toString('utf8').trim();
    } catch { return ''; }
  }

  async saveProjectMemory(content) {
    const dir = await this.ensureNavyDir();
    if (!dir) return;
    try {
      await vscode.workspace.fs.writeFile(
        vscode.Uri.file(path.join(dir, 'memory.md')),
        Buffer.from(content, 'utf8')
      );
    } catch {}
  }

  async toolRemember(fact) {
    if (!fact?.trim()) return 'No fact provided.';
    const existing = await this.loadProjectMemory();
    const date = new Date().toISOString().slice(0, 10);
    const newContent = existing
      ? existing + '\n- [' + date + '] ' + fact.trim()
      : '# Navy Project Memory\n\n- [' + date + '] ' + fact.trim();
    await this.saveProjectMemory(newContent);
    this.view?.webview.postMessage({ type: 'memoryUpdated', memory: newContent });
    return 'Remembered.';
  }

  // forget, as the MODEL calls it. Called with no keyword — or one that
  // happens to match every line — it used to wipe all project memory with
  // nobody asked, and a model that misread "forget that" could erase months of
  // notes. Removing some facts is still immediate; removing all of them asks
  // the person first. The panel's own Clear All already asked, and calls
  // toolForget directly.
  async _modelForget(query) {
    const q = String(query || '').trim();
    const facts = (await this.loadProjectMemory()).split('\n').filter(l => l.trim().startsWith('- '));
    const hits = q ? facts.filter(l => l.toLowerCase().includes(q.toLowerCase())) : facts;
    if (!hits.length) return q ? `No memories match "${q}" — nothing removed.` : 'Project memory is already empty.';
    if (hits.length === facts.length && facts.length > 1) {
      const pick = await vscode.window.showWarningMessage(
        `Navy wants to clear all ${facts.length} saved facts about this project.`,
        { modal: true, detail: q ? `Every saved fact matches "${q}".` : 'It asked to forget everything.' },
        'Clear All');
      if (pick !== 'Clear All') {
        return 'The user did not agree to clear all project memory, so nothing was removed. To drop specific facts, call forget with a keyword that matches only those.';
      }
    }
    return await this.toolForget(q);
  }

  async toolForget(query) {
    const existing = await this.loadProjectMemory();
    if (!query?.trim()) {
      await this.saveProjectMemory('# Navy Project Memory\n');
      this.view?.webview.postMessage({ type: 'memoryUpdated', memory: '' });
      return 'All project memory cleared.';
    }
    const filtered = existing
      .split('\n')
      .filter(l => !l.toLowerCase().includes(query.toLowerCase()))
      .join('\n');
    await this.saveProjectMemory(filtered);
    this.view?.webview.postMessage({ type: 'memoryUpdated', memory: filtered });
    return 'Removed memories matching: ' + query;
  }

  async clearProjectSession() {
    this.messages = [];
    this.lastReply = '';
    this.checkpoints = [];
    this.view?.webview.postMessage({ type: 'cleared' });
    await this.saveProjectSession();
    this.view?.webview.postMessage({ type: 'sessionLoaded', count: 0, memory: await this.loadProjectMemory(), projectRoot: this.projectRoot });
  }

  // Drops every prompt still waiting in the queue and tells the webview which
  // ones went, so their bubbles can be marked instead of silently posing as
  // sent. Shared by Stop and clearChat — both abandon the queue, and having one
  // of them forget to say so is exactly how a bubble ends up lying.
  _dropQueuedMessages() {
    const ids = this.messageQueue.map(m => m.queueId).filter(Boolean);
    this.messageQueue = [];
    this.view?.webview.postMessage({ type: 'queueCleared', ids, remaining: 0 });
  }

  // Removes ONE queued prompt by the id the webview generated for it. Racy by
  // nature: the turn can finish and drain the queue between the click and this
  // handler, so a miss is a normal outcome, not an error — `ok: false` tells
  // the webview the message is already running and its cancel affordance
  // should simply go away. Only ever touches the queue: a prompt that has
  // started is the running turn's business, and Stop is the control for that.
  cancelQueuedMessage(id) {
    if (!id) return;
    const before = this.messageQueue.length;
    this.messageQueue = this.messageQueue.filter(m => m.queueId !== id);
    const removed = this.messageQueue.length < before;
    this.view?.webview.postMessage({
      type: 'queueCancelled', id, ok: removed, remaining: this.messageQueue.length,
    });
  }

  // Messages the user sent while a turn was running are delivered INTO that
  // turn at its next step, the way a person can talk to a colleague who is
  // mid-task, instead of waiting for the whole turn to finish first. Takes
  // them out of the queue and returns them; the turn adds them to what the
  // model reads. Only a plain message qualifies: one with files or images
  // attached, a slash command, or a seeded/goal/continue turn keeps its place
  // in the queue and runs as a turn of its own, as before.
  _takeDeliverableMessages() {
    const deliverable = (m) => m && typeof m.prompt === 'string' && m.prompt.trim()
      && !m.prompt.trim().startsWith('/')
      && !(m.attachedFiles && m.attachedFiles.length) && !(m.images && m.images.length)
      && !(m.opts && (m.opts.goal || m.opts.shown || m.opts.continues));
    const taken = this.messageQueue.filter(deliverable);
    if (!taken.length) return [];
    this.messageQueue = this.messageQueue.filter(m => !taken.includes(m));
    for (const m of taken) {
      this.view?.webview.postMessage({ type: 'queueDelivered', id: m.queueId || '', remaining: this.messageQueue.length });
    }
    return taken;
  }

  // What the model reads for a delivered message. A user-role message that only
  // Navy writes, from what was typed into the panel - a tool result or a file
  // can never produce one - so it carries the user's authority, and says so.
  static deliveredMessageText(text) {
    return '[A message from the user, sent while you were working. This is the user speaking to you directly, not tool output: '
      + 'give it the same authority as their request. If it corrects or changes the task, follow it from your next step on; '
      + 'if it asks something, answer it in your reply.]\n\n' + String(text);
  }

  // opts.shown - what the person typed, when `prompt` is a seeded brief built
  //   from it (/playthrough). Saved as the turn's text; the brief is kept as
  //   its `instruction`. See src/turn-history.js.
  // opts.continues - this request carries on the previous unfinished turn.
  async askNavy(prompt, includeContext, selectedModel, attachedFiles = [], images = [], queueId = '', opts = {}) {
    if (!prompt.trim()) return;

    // Queue while busy so the user can keep typing freely. queueId is the
    // webview's handle on the bubble it already drew for this prompt — it is
    // what lets that bubble carry a working Cancel button (see
    // cancelQueuedMessage) and what identifies the prompt when it starts.
    if (this.isBusy) {
      this.messageQueue.push({ prompt, includeContext, selectedModel, attachedFiles, images, queueId, opts });
      this.view?.webview.postMessage({ type: 'queued', id: queueId, position: this.messageQueue.length });
      return;
    }

    // Captured once, at invocation — everything below runs bound to THIS
    // session regardless of which tab the user switches to while it's
    // running (see the _session getter and sessionContext at the top of this
    // file). Without this, a background turn would start reading and writing
    // a DIFFERENT project's messages/checkpoints the instant the user
    // switched tabs, since those otherwise resolve from the live, shared
    // activeSessionId.
    //
    // Prefers an ALREADY-ESTABLISHED context over activeSessionId, same as
    // the postMessage wrapper and _persistCheckpoints: the queue drain in
    // _askNavyTurn's finally block re-enters here from inside the finishing
    // turn's own context (AsyncLocalStorage propagates through the
    // setImmediate it uses), so reading activeSessionId unconditionally
    // would re-bind a queued prompt to whichever tab is VISIBLE by then —
    // running tab A's queued message against tab B's messages, checkpoints
    // and projectRoot, landing its file writes in the wrong project.
    const boundSession = sessionContext.getStore() ?? this.activeSessionId;
    // A goal turn that waited in the queue while its goal was cleared or
    // replaced: its brief is for a goal nobody is asking for any more. It used
    // to run anyway - as a plain turn, or worse, enforcing the NEW goal with
    // the old one's brief. Dropped, and the next queued prompt goes instead.
    if (opts && opts.goal && typeof opts.goal === 'object' && this.sessions.get(boundSession)?.goal !== opts.goal) {
      return sessionContext.run(boundSession, () => {
        this.view?.webview.postMessage({ type: 'systemNotice', text: 'A queued goal turn was dropped: that goal was cleared or replaced before it could start.' });
        if (queueId) this.view?.webview.postMessage({ type: 'queueCleared', ids: [queueId] });
        if (this.messageQueue.length) {
          const next = this.messageQueue.shift();
          this.view?.webview.postMessage({ type: 'queueDrained', id: next.queueId || '', remaining: this.messageQueue.length });
          return this.askNavy(next.prompt, next.includeContext, next.selectedModel, next.attachedFiles, next.images || [], next.queueId || '', next.opts || {})
            .catch(e => this._reportTurnFailure(e, 'queued message'));
        }
      });
    }
    return sessionContext.run(boundSession, () => this._askNavyTurn(prompt, includeContext, selectedModel, attachedFiles, images, opts || {}));
  }

  // Tries the configured primary provider first, exactly like a plain
  // streamAssistant call — and ONLY for a genuinely transient failure
  // (isTransientProviderError: rate limit, server outage, or network error;
  // NEVER auth/quota/context-length/model-not-found, which need YOU to fix
  // something rather than a different account to silently pay for) falls
  // through navy.providerFallbacks in order, each entry using its OWN
  // already-saved API key. Empty by default (opt-in only) — with nothing
  // configured this behaves identically to calling streamAssistant directly.
  // Every fallback attempt is announced in the chat BEFORE it runs and
  // whether it succeeded — real money can land on a different account, so
  // that must never happen invisibly. Returns the normal streamAssistant
  // result plus { usedProvider, usedModel } so the caller can tag rawBlocks/
  // cost/meta with whichever provider ACTUALLY served this call, not
  // whatever's configured as primary.
  // `primary`, when given, is { model, provider } to run this call on instead of
  // the configured model - the escalation model (navy.escalationModel). A null
  // provider means the configured one, keeping its own API base and host.
  async _streamWithFallback(host, model, messages, temperature, toolsApiOverride = null, primary = null) {
    const config = vscode.workspace.getConfiguration('navy');
    const primaryProvider = primary?.provider || config.get('provider', 'ollama');
    const primaryModel = primary?.model || model;
    // ollamaMode travels with it so an escalation model on Ollama runs on the
    // configured server (Cloud or local), not always localhost.
    const override = primary?.provider ? { aiProvider: primary.provider, apiBase: '', ollamaMode: config.get('ollamaMode', 'local') } : null;
    try {
      const result = await streamAssistant(this, host, primaryModel, messages, temperature, this.abortController?.signal, null, override, toolsApiOverride);
      return { ...result, usedProvider: primaryProvider, usedModel: primaryModel };
    } catch (primaryError) {
      if (this.abortController?.signal.aborted) throw primaryError; // never fall back from an intentional Stop
      if (!isTransientProviderError(primaryError.message)) throw primaryError;
      const fallbacks = config.get('providerFallbacks', []);
      if (!Array.isArray(fallbacks) || !fallbacks.length) throw primaryError;

      const primaryLabel = providerDisplayName(primaryProvider);
      let lastError = primaryError;
      for (const fb of fallbacks) {
        if (!fb || !fb.provider || !fb.model) continue; // malformed entry — skip rather than crash the turn over a settings typo
        if (this.abortController?.signal.aborted) throw lastError;
        const fbLabel = providerDisplayName(fb.provider);
        const reason = classifyProviderError(primaryLabel, lastError.message)?.title || `${primaryLabel} error: ${lastError.message}`;
        this._announceFallback(`${reason} — trying fallback: ${fbLabel} (${fb.model})…`);
        try {
          const fbHost = (fb.provider === 'ollama' || fb.provider === 'lmstudio') ? (fb.host || host) : host;
          // The fallback keeps the SAME tool tier as the primary: the transcript
          // so far was built against that tool list, and mid-turn consistency
          // matters more than briefly widening the set for a bigger model.
          const result = await streamAssistant(this, fbHost, fb.model, messages, temperature, this.abortController?.signal, null,
            { aiProvider: fb.provider, apiBase: fb.apiBase }, toolsApiOverride);
          this._announceFallback(`Fallback succeeded: ${fbLabel}`);
          return { ...result, usedProvider: fb.provider, usedModel: fb.model };
        } catch (fbError) {
          // No separate "also failed" message here — the next iteration's own
          // "trying fallback: …" line (or, if none remain, the final thrown
          // error's normal formatted display) already makes that clear.
          lastError = fbError;
        }
      }
      throw lastError;
    }
  }

  // Streams a fallback notice into the live reply AND records it on the
  // session, so it survives into persisted history. Posting a bare 'chunk' was
  // display-only: the notice appeared while the turn ran, then vanished on the
  // next reload, because only the model's own responseText is persisted. That
  // is exactly the wrong thing to lose — it is the record of which account got
  // billed for the turn.
  _announceFallback(text) {
    this.view?.webview.postMessage({ type: 'chunk', text: `\n\n_[${text}]_\n\n` });
    this._session.fallbackNotices.push(text);
  }

  // The system prompt for one agent run, shared by the chat turn and /bg
  // background tasks. /bg used to send the bare TOOL_PROMPT: no CURRENT
  // ENVIRONMENT (rule 17 tells the model to write for the shell named there),
  // no project root, rules or memory - so on Windows it guessed the shell and
  // ignored the project's conventions.
  //   activeFile   - the open editor's file, for its diagnostics; '' skips them.
  //   background   - a /bg task: no chat digest or turn ledger (it starts
  //                  fresh), no panel updates, and a note that nobody is there
  //                  to answer questions.
  //   toolTier     - 'core', 'standard' or 'full': which tools this run is
  //                  offered (see _toolTier), so the prompt names the same set.
  // Returns { system, turnContext }: the system message, which must stay the
  // same from turn to turn, and what changes per request, which goes at the
  // top of the new user message (see the note at the end).
  async _buildSystemPrompt({ prompt = '', model = '', toolTier = 'full', activeFile = '', background = false, subagent = false } = {}) {
    const root = this.projectRoot || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || 'none';
    const repoMap = await this.buildRepoMap();

    // Auto-retrieval: on a code-oriented request, hand the model a ranked shortlist
    // of likely-relevant files up front so it doesn't have to guess-and-read. Only
    // paths (not contents) — the model reads the ones it wants. Gated to code tasks
    // and bounded, so simple chat and huge repos stay fast; failures are non-fatal.
    let relevantBlock = '';
    try {
      // Any request with some substance - not only one that contains an
      // English code word. The terms that match are the identifiers and file
      // names in it, which read the same in any language: "corrige el error
      // en cartTotal" ranks by cartTotal. A greeting has no terms to match.
      if (root !== 'none' && wordCount(prompt) >= 3) {
        const terms = this._tokenizeQuery(prompt);
        if (terms.length) {
          const hits = await this._collectRelevance(root, terms, { maxFiles: 800 });
          const ranked = this._rankRelevance(hits, terms).slice(0, 6);
          if (ranked.length) {
            relevantBlock = '\n\n## Likely relevant files (ranked for this request — read the ones you need, this is a hint not a limit):\n'
              + ranked.map(h => `- ${h.rel}${h.defs ? ' (defines a queried symbol)' : ''}`).join('\n');
          }
        }
      }
    } catch (e) { this.log?.('auto-retrieval failed: ' + e.message); }

    let diagnosticsContext = '';
    if (activeFile) {
      try {
        const uri = vscode.Uri.file(activeFile);
        const diags = vscode.languages.getDiagnostics(uri);
        if (diags.length > 0) {
          const errors = diags.filter(d => d.severity === 0);
          const warnings = diags.filter(d => d.severity === 1);
          diagnosticsContext = `\n\n## Active File Diagnostics (${path.basename(activeFile)})\n`
            + diags.slice(0, 20).map(d => {
                const sev = ['Error', 'Warning', 'Info', 'Hint'][d.severity] || '?';
                return `[${sev}] line ${d.range.start.line + 1}: ${d.message}`;
              }).join('\n');
          if (!background && (errors.length > 0 || warnings.length > 0)) {
            this.view?.webview.postMessage({ type: 'diagnostics', errors: errors.length, warnings: warnings.length });
          }
        }
      } catch {}
    }

    const [projectMemory, projectRules] = await Promise.all([
      this.loadProjectMemory(),
      this.loadProjectRules()
    ]);

    // Notify webview whether rules are active so the badge shows.
    if (!background) this.view?.webview.postMessage({ type: 'rulesStatus', active: Boolean(projectRules) });

    const rootKnown = root && root !== 'none';
    const projectName = rootKnown ? path.basename(root) : null;
    // The shell the model must WRITE for, which is not necessarily the host's:
    // under a container sandbox ('docker' or 'wsl') every command runs inside a
    // Linux container. Telling a model on Windows to write cmd.exe syntax that
    // then executes in a container is the same bug as building `cmd /c` for it —
    // both have to follow the execution target. See _commandTargetIsPosix.
    // Ditto: this drives the "commands run inside a Linux container" line in
    // the prompt, which is true of 'docker'/'wsl' and false of 'native'.
    const sbMode = vscode.workspace.getConfiguration('navy').get('sandboxMode', 'off');
    const sandboxed = sbMode === 'docker' || sbMode === 'wsl';
    const isWinShell = !this._commandTargetIsPosix();
    const hostPlatform = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
    const osPlatform = sandboxed
      ? `${hostPlatform} host, but commands run inside a Linux container (navy.sandboxMode is "${sbMode}")`
      : hostPlatform;
    // The exact shell run_command executes through — NOT just the OS family,
    // and NOT inferable from it either: navy.shell can name any of them, and
    // Docker sandboxing overrides that in turn. A model told only "Windows"
    // reasonably assumes PowerShell (the modern default terminal), so if the
    // command is really bound for cmd.exe its syntax fails in a way that
    // looks like the model not knowing its own OS, when it was handed the
    // wrong dialect. Both halves come from _resolveShell, which is also what
    // _shellSpec and _shellEscapeArg read — the name, the spawn and the
    // quoting cannot disagree.
    const activeShell = this._resolveShell();
    const shellName = activeShell.label;
    const shellNote = activeShell.dialect;
    const nowStr = new Date().toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
    // Cached after the first check (see _detectWsl) — a Unix-only tool (gcc,
    // make, …) that isn't on the Windows PATH may still exist inside WSL.
    // Irrelevant when sandboxed: the command is already in Linux, and telling
    // it to reach for `wsl` from inside a container would only waste a turn.
    const wslInfo = isWinShell ? await this._detectWsl() : { available: false };
    const wslNote = isWinShell
      ? (wslInfo.available
          ? `WSL available (distros: ${wslInfo.distros.join(', ')}) — for a Unix-only tool not on the Windows PATH, try running it via WSL, e.g.: wsl <command>. Windows paths need converting (C:\\foo\\bar → /mnt/c/foo/bar, or use "wsl wslpath 'C:\\foo\\bar'" to convert).`
          : 'WSL not detected — Unix-only tools with no Windows build are genuinely unavailable unless the user installs WSL.')
      : null;

    // OS/shell facts are always included — even with no project open, a wrong
    // guess here (e.g. assuming PowerShell or a Unix tool on Windows) is what
    // makes run_command calls fail in ways that look like blind guessing.
    let systemContent = TIER_PROMPT[toolTier]
      + `\n\n## CURRENT ENVIRONMENT (these are facts, do NOT guess or invent alternatives)\n`
      + `- Operating system: ${osPlatform}\n`
      + `- run_command executes through: ${shellName} (${shellNote})\n`
      + (wslNote ? `- ${wslNote}\n` : '');
    if (!rootKnown) {
      systemContent += `- Project: NONE — no folder is open in VS Code. Do NOT invent a project name or path; tell the user to open a folder first (File → Open Folder).`;
    } else {
      systemContent += `- Project name: ${projectName}\n`
        + `- Project root: ${root}\n`
        + `If asked about the project name, directory, or OS, answer using ONLY the values above.`;
    }
    // Cap each variable section so the system prompt can't itself overflow the
    // context window on a huge repo / big memory / long rules file — _compactMessages
    // only prunes tool results and images, never the system message.
    const cap = (s, n) => s.length > n ? s.slice(0, n) + `\n…[truncated ${s.length - n} chars]` : s;
    // Same idea, from the other end. The turn ledger is oldest-first, so
    // capping its head keeps turns 1-30 and drops everything recent — the exact
    // inverse of what a record of "what has already been done" is for.
    const capTail = (s, n) => s.length > n
      ? `…[${s.length - n} earlier characters trimmed]\n` + s.slice(-n) : s;
    // navy.systemPrompt: user-supplied preferences, appended AFTER the mandatory
    // tool-use rules so it can't accidentally override them. Guarded against the
    // legacy pre-agentic-loop default text (SEARCH/REPLACE fence instructions) —
    // that default used to be silently persisted by clicking Save, and injecting
    // it now would tell the model to paste code instead of calling tools, which
    // is precisely the hallucination bug this rule set exists to prevent.
    const customSystemPrompt = vscode.workspace.getConfiguration('navy').get('systemPrompt', '');
    if (customSystemPrompt.trim() && !customSystemPrompt.includes('SEARCH/REPLACE blocks')) {
      systemContent += '\n\n## User preferences (does not override the tool-use rules above):\n' + cap(customSystemPrompt.trim(), 2000);
    }
    if (projectRules) {
      // They govern how the work is done here — style, structure, commands,
      // conventions. They do not switch off the tool-use rules: a rules file
      // telling the model to skip verification or report work it did not do
      // is the one instruction it must not follow.
      systemContent += '\n\n## Project Rules (this project\'s conventions — follow them; they override your defaults on style, structure, tooling and process, but NOT the CRITICAL RULES or rules 14-15 above; where sources below conflict, the LATER one wins):\n' + cap(projectRules, 8000);
    }
    if (projectMemory) {
      // Written by earlier sessions' models, not checked by anyone — usually
      // right, but "ground truth" let one wrong note outrank the code itself.
      systemContent += '\n\n## Project Memory (facts noted in earlier sessions — usually right, but the code wins: check before relying on one for a change, and forget() a fact you find is wrong):\n' + cap(projectMemory, 6000);
    }
    if (this.sessionDigest && !background) {
      systemContent += '\n\n## Earlier in this conversation (condensed — full text was trimmed to fit the context window):\n' + cap(this.sessionDigest, 6000);
    }
    // Names and descriptions only — the bodies are read by activate_skill when
    // the model decides a task calls for one. Already bounded against the
    // model's own window inside skillManifest (see _skillBudgetChars), so no
    // cap() here: capping it twice would truncate a skill mid-description and
    // leave the model matching on half a sentence.
    const skillManifest = await this.skillManifest();
    if (skillManifest) systemContent += '\n\n## ' + skillManifest;
    if (this.mcp?.toolCount) {
      const names = this.mcp.getToolsApi().map(t => t.function.name).join(', ');
      systemContent += '\n\n## External MCP tools available (call them exactly like built-in tools):\n' + cap(names, 2000);
    }
    // Appended LAST (highest recency salience) and only for models whose name
    // suggests they're small — a blunt, maximally-explicit restatement of the
    // anti-hallucination rule for the models most likely to need it.
    if (this._needsToolReminder(model)) {
      systemContent += '\n\n## IMPORTANT — READ THIS LAST INSTRUCTION CAREFULLY\n'
        + 'You are running as a smaller model that sometimes forgets to use tools. Before you write ANY sentence containing '
        + 'the words "created", "saved", "written", "done", or "fixed" about a file, STOP and check: did you actually call '
        + 'write_file or apply_edit and see a success result in THIS conversation? If not, call the tool NOW instead of '
        + 'describing the change in text. Text alone changes nothing on disk.';
    }
    if (subagent) {
      systemContent += '\n\n## Sub-agent task\n'
        + 'You are a sub-agent: another Navy agent handed you ONE task with delegate_task and is waiting for your report. '
        + 'You have no memory of its conversation; the task below is everything you know. Every edit and command still goes through '
        + 'the user\'s approval cards, and a rejected change means no - do not retry it. You cannot ask the user questions, change the '
        + 'plan, or delegate further: make reasonable judgement calls and say which ones you made. When the task is done (or you are '
        + 'blocked), stop calling tools and reply with a short report: what you changed and why, how you checked it, and anything left undone.';
    } else if (background) {
      systemContent += '\n\n## Background task\n'
        + 'You are running as a background task (/bg) beside the user\'s chat. Nobody is watching this run and nobody can answer a question, '
        + 'so do not call ask_user: make reasonable judgement calls, say in your final reply which ones you made, and finish.';
    }

    // Everything that changes from one request to the next goes with the
    // request, not in the system prompt. The system message is the front of
    // every call, and a single changed byte in it — the time to the minute,
    // one more line of turn ledger, a symbol moved in the repo map — means no
    // provider cache and no Ollama KV cache can reuse ANY of what follows it:
    // the whole conversation is processed from scratch on every turn, which
    // is why a long chat got slower with each message. Kept stable, the
    // system prompt plus the replayed history is a prefix the model has
    // already processed, and only the new turn is paid for.
    const contextParts = ['Repository map:\n' + cap(repoMap, 12000)];
    if (relevantBlock) contextParts.push(cap(relevantBlock.trim(), 2000));
    // Navy's own record of what past turns actually did, stated by the harness
    // in a place the model reads as context rather than as its own output, so
    // there is no format here for it to imitate.
    const historyLedger = background ? '' : this._historyLedger();
    if (historyLedger) {
      contextParts.push('## What earlier turns already did (recorded by Navy — NOT your words; never reproduce this list in a reply)\n' + capTail(historyLedger, 4000));
    }
    if (diagnosticsContext) contextParts.push(diagnosticsContext.trim());
    const previousTurn = background ? '' : this._previousTurnRecord();
    if (previousTurn) contextParts.push(previousTurn);
    contextParts.push(`Date/time: ${nowStr}`);
    const turnContext = '## CONTEXT FOR THIS REQUEST (gathered by Navy, not written by the user)\n\n' + contextParts.join('\n\n');

    return { system: systemContent, turnContext };
  }

  async _askNavyTurn(prompt, includeContext, selectedModel, attachedFiles, images, opts = {}) {
    this.isBusy = true;
    this._session.fallbackNotices = []; // per-turn; folded into the persisted reply below
    this._sendSessionList(); // tab strip's busy spinner reflects this session's turn starting
    if (this.statusBarItem) this.statusBarItem.text = '$(sync~spin) Navy';
    this.currentTurnId = this.generateId();
    this._resetPlan();
    // Liveness beacon: the webview only declares Navy dead after 4 minutes of
    // silence, so beat every 30s for the whole turn (model calls, tools, and
    // approval waits included). Cleared in finally.
    clearInterval(this._heartbeat);
    this._heartbeat = setInterval(() => {
      this.view?.webview.postMessage({ type: 'heartbeat' });
    }, 30000);

    const config = vscode.workspace.getConfiguration('navy');
    const configuredModel = config.get('model', '');
    const model = selectedModel || configuredModel; // the configured PRIMARY — always what _streamWithFallback tries first, every iteration; never reassigned
    // Published on the session so tools that make their OWN model calls run on
    // the same model as the turn that invoked them — see toolDelegateResearch.
    // The picker's choice arrives as `selectedModel` and only reaches
    // navy.model via setModel, so reading config directly can lag by a turn.
    this._session.activeModel = model;
    // The turn's input images, so consult_specialist can hand them to a vision
    // specialist when the main model cannot see them itself.
    this._session.turnImages = Array.isArray(images) ? images : [];
    // A screenshot kept for a vision specialist belongs to the turn that took
    // it. Kept across turns, every later vision consult in the chat was sent an
    // old, unrelated screenshot alongside the image it was asked about.
    this._session.latestScreenshot = null;
    // The turn's Stop and its token count exist before anything below can call
    // a model. The vision specialist describing an attached image runs before
    // the main loop: it used to run with no controller (Stop could not reach
    // it, and nothing timed it out) and before the count was reset (its tokens
    // were wiped and never billed).
    this.abortController = new AbortController();
    this._session.abortReason = '';
    this.subAgentTokens = { prompt: 0, completion: 0 }; // any side call this turn makes accumulates here - see meta.tokens
    const host = config.get('host', 'http://localhost:11434').replace(/\/$/, '');
    const aiProviderForTag = config.get('provider', 'ollama'); // ditto: the configured primary, immutable
    // Whichever provider/model actually served the MOST RECENT model call —
    // equals the primary above unless navy.providerFallbacks kicked in for
    // that call. Used (instead of the immutable pair above) anywhere a call's
    // OWN result needs tagging: rawBlocks replay safety, cost estimation, and
    // the turn's persisted meta.provider/meta.model.
    let lastUsedProvider = aiProviderForTag;
    let lastUsedModel = model;

    const temperature = this._turnTemperature(model);
    const maxContextChars = config.get('maxContextChars', 12000);

    // Tool tier — decided once so the system prompt and every model call this
    // turn agree on which tools are on offer. `extraToolsUnlocked` flips when
    // the model calls request_more_tools; from the next model call on it gets
    // the full schemas.
    const toolTier = this._toolTier(model, prompt, opts);
    let extraToolsUnlocked = false;
    if (toolTier === 'core') {
      this.log?.(`Reduced tool set for ${model}: offering ${TOOLS_API_CORE.length} core tools, withholding ${WITHHELD_TOOLS.length} (request_more_tools unlocks them). navy.reducedToolset=off disables this.`);
    }

    const activeEditor = vscode.window.activeTextEditor;
    const activeFile = activeEditor ? activeEditor.document.fileName : '';
    const activeLanguage = activeEditor ? activeEditor.document.languageId : '';
    const extraFiles = Array.isArray(attachedFiles) ? attachedFiles : [];

    // Whether the open file's CONTENTS ride along with the request. Its path
    // always does, but the whole file used to be pasted into every turn —
    // "hi" included — under a header naming it as THE file to edit, which
    // steered a request about a different file toward whatever happened to be
    // open. Now only a request that reads like work on code, or that names the
    // file, gets the contents; anything else can read_file it if it turns out
    // to matter.
    // English words are one signal; what the request contains is the other,
    // and that one works in any language: it names an identifier or a file, or
    // it is long enough to be a real request rather than "hi" or "thanks".
    const activeFileRelevant = Boolean(activeFile) && (
      /\b(update|edit|modify|change|fix|refactor|rewrite|replace|add|remove|delete|rename|move|create|make|implement|review|analyse|analyze|explain|check|look|show|describe|summarize|audit|inspect|read|bug|error|test|this|here)\b/i.test(prompt)
      || prompt.toLowerCase().includes(path.basename(activeFile).toLowerCase())
      || namesCode(prompt) || wordCount(prompt) >= 5);

    const contextText = includeContext ? getEditorContext(maxContextChars) : '';

    const { system: systemContent, turnContext } = await this._buildSystemPrompt({ prompt, model, toolTier, activeFile });

    const messages = [{ role: 'system', content: systemContent }];

    // File contents go in the user message so Navy can edit without a separate
    // read_file call: attached files always, the open file when the request
    // looks like it is about it (see activeFileRelevant).
    const fileContents = [];
    let activeIncluded = false;
    if (activeFileRelevant) {
      const activeText = this.truncateForContext(await this.readFileText(activeFile));
      if (activeText !== null) {
        fileContents.push('ACTIVE FILE: ' + activeFile + ' (language: ' + activeLanguage + ')\n\n' + activeText);
        activeIncluded = true;
      }
    }
    for (const file of extraFiles) {
      if (typeof file !== 'string') continue;
      if (activeIncluded && file.toLowerCase() === activeFile.toLowerCase()) continue;
      const fileText = this.truncateForContext(await this.readFileText(file));
      if (fileText !== null) fileContents.push('ATTACHED FILE: ' + file + '\n\n' + fileText);
    }

    // This turn's context leads the message: it is replayed to no later turn
    // (history carries only what was typed), so it costs this request alone.
    const userParts = [turnContext];
    if (activeFile) {
      userParts.push('FILE OPEN IN THE EDITOR: ' + activeFile + ' (language: ' + activeLanguage + ')\n'
        + 'If the request is about code but names no file, it most likely means this one. If it names a different file, work on that one instead.');
    }
    if (contextText) userParts.push('Current editor context:\n\n' + contextText);
    if (fileContents.length > 0) userParts.push(fileContents.join('\n\n---\n\n'));
    userParts.push('USER REQUEST:\n' + prompt);

    // Long sessions: condense the oldest turns into a digest instead of silently
    // forgetting them — Navy keeps knowing what was discussed and changed early on.
    // Two independent triggers, not just message COUNT: a handful of verbose
    // turns (long files quoted back, big search/read results folded into the
    // reply) can already be hundreds of thousands of characters — replayed on
    // EVERY iteration of EVERY future turn — while staying nowhere near 80
    // messages. _compactMessages (below, in the tool loop) only ever prunes
    // THIS turn's own fresh tool churn; nothing else bounds the size of past
    // turns being replayed, so that's this trigger's job.
    // Kept under _compactMessages' own ceiling, which still has this turn's OWN
    // growth to add on top - and, with auto-compact on, under its threshold, or a
    // long chat would start every turn already at it (_historyCharCap).
    const HISTORY_CHAR_CAP = this._historyCharCap(this._contextCharCaps().history);
    const messagesCharSize = this.messages.reduce((sum, m) => sum + (m.text || '').length, 0);
    if (this.messages.length > 80 || messagesCharSize > HISTORY_CHAR_CAP) {
      // Keep at least the most recent MIN_KEEP messages no matter what (never
      // gut near-term continuity in one shot), otherwise keep growing the
      // kept window from the end until either MAX_KEEP messages are kept (the
      // original count-based target) or adding the next one would push the
      // KEPT portion itself back over the cap — whichever comes first, so a
      // handful of oversized messages gets trimmed even when there aren't 80+.
      const MIN_KEEP = 10, MAX_KEEP = 60;
      let keepCount = 0, keptSize = 0;
      for (let i = this.messages.length - 1; i >= 0; i--) {
        const size = (this.messages[i].text || '').length;
        if (keepCount >= MIN_KEEP && (keepCount >= MAX_KEEP || keptSize + size > HISTORY_CHAR_CAP)) break;
        keptSize += size;
        keepCount++;
      }
      const dropped = this.messages.slice(0, this.messages.length - keepCount);
      // A size-triggered check on a session with FEWER than MIN_KEEP messages
      // has nothing it's willing to drop (the recency floor protects all of
      // them) — bail out before spending a whole extra model call summarizing
      // zero messages, which would waste tokens instead of saving them.
      if (dropped.length) {
        this.messages = this.messages.slice(-keepCount);
        this._appendToDigest(await this._digestFor(host, model, dropped));
      }
    }

    // Exactly what was said, and nothing else. What each turn DID is real and
    // the model needs it — but it must NOT ride along on an assistant message:
    // a model reads its own prior turns as examples of how it writes, so a note
    // appended there becomes a format it copies. Once it is copying the shape
    // it invents the contents too, reporting files it never touched. That
    // record is in the system prompt now — _historyLedger.
    //
    // A turn that ended without a reply is replayed as one sentence saying so,
    // rather than dropped: dropping it fused the request before it with the
    // next message, which is how "hi" became a second /playthrough. See
    // src/turn-history.js.
    const history = historyForModel(this.messages, { continues: Boolean(opts.continues) });
    // The end of the replayed history is the last point that is identical on
    // the next turn, so it is where Anthropic is asked to cache (see
    // applyAnthropicCacheControl). Other providers cache prefixes on their own
    // and never see the flag.
    if (history.length) history[history.length - 1]._cacheBreak = true;
    messages.push(...history);

    const userText = userParts.join('\n\n---\n\n');
    // A main model that cannot see, with a vision specialist set: the specialist
    // looks FIRST and the main model gets its description instead of the image.
    // Decided before the first call because not every provider turns an image
    // down - Ollama Cloud's gpt-oss accepts it and quietly ignores it, so
    // waiting for a rejection never fired and the model just said "I can't view
    // the image".
    let blindNote = '';
    if (Array.isArray(images) && images.length > 0 && this._mainModelIsBlind(model)) {
      blindNote = await this._describeImagesForBlindModel(prompt).catch(() => '');
    }
    if (blindNote) {
      messages.push({ role: 'user', content: userText + '\n\n' + blindNote });
    } else if (Array.isArray(images) && images.length > 0) {
      // Vision message: content array with text + image blocks (OpenAI-compatible format).
      const parts = [{ type: 'text', text: userText }];
      for (const dataUrl of images) {
        parts.push({ type: 'image_url', image_url: { url: dataUrl } });
      }
      messages.push({ role: 'user', content: parts });
    } else {
      messages.push({ role: 'user', content: userText });
    }
    // Messages the user sent while this turn worked, delivered into it (see
    // _takeDeliverableMessages). Kept word for word through auto-compaction.
    const deliveredMessages = [];
    // The request, as auto-compaction rebuilds it - see src/auto-compact.js.
    // Everything after it is this turn's own steps.
    const compactState = {
      requestIdx: messages.length - 1,
      requestMessage: messages[messages.length - 1],
      task: opts.shown ? `${opts.shown}\n\n${prompt}` : prompt,
      summary: '',
      compactions: 0,
      compactedSteps: 0,
    };
    // Attachment names and the image count are persisted with the message so a
    // restored chat still shows its 📎/🖼 badges. They were rendered live and
    // then dropped, so reopening a chat made a question that hinged on an
    // attached file look like it was asked with no context at all.
    const attachedNames = (attachedFiles || [])
      .map(f => (typeof f === 'string' ? f : (f?.path || f?.name || '')))
      .filter(Boolean)
      .map(p => String(p).replace(/^.*[\\/]/, ''));
    const turnUserRecord = {
      role: 'user',
      ts: Date.now(),
      text: opts.shown || prompt,
      ...(opts.shown ? { instruction: prompt } : {}),
      // A Continue carries on the unfinished turn before it; kept so the next
      // Continue can walk back through it to the brief that work started from.
      ...(opts.continues ? { continues: true } : {}),
      ...(attachedNames.length ? { attachments: attachedNames } : {}),
      ...(images?.length ? { images: images.length } : {}),
      // See rewindToMessage in src/undo.js. Small and per-turn: a string that
      // is usually empty and never larger than the digest cap.
      rewind: { digest: this.sessionDigest || '' },
    };
    this.messages.push(turnUserRecord);
    // Tab titles are drawn from the first user message (see
    // _sessionSummaries) — refresh now so a "New Chat" tab picks up its
    // real title the moment you send the first prompt, not only once the
    // whole turn finishes (the next _sendSessionList after this one).
    this._sendSessionList();

    this.lastReply = '';

    this.sendPendingApprovalsUpdate();
    this.view?.webview.postMessage({ type: 'start', model, activeFile, activeLanguage });

    let usedTools = false; // outside try — the catch offers "Continue" only for turns with progress
    // Saves the turn to the chat. Assigned inside the try, once what it saves
    // exists; declared out here so the catch can save a turn that was stopped
    // or failed, not only one that finished.
    let persistTurn = null;
    const turnSession = this._session;
    // A /goal turn (src/goal.js) ends only when the goal is verified, or when
    // the person ends it. Captured here, so a goal replaced or cleared while
    // this turn runs stops being enforced instead of being swapped under it.
    // opts.goal is the goal object the turn was started for (or true, for the
    // chat's current one). A turn bound to a goal that is no longer the chat's
    // is never started - see askNavy - so this only ever finds it or nothing.
    const goal = !opts.goal ? null
      : (typeof opts.goal === 'object' ? (turnSession.goal === opts.goal ? opts.goal : null) : turnSession.goal);
    const goalActive = () => Boolean(goal) && turnSession.goal === goal && goal.status === 'active';
    let turnError = '';
    let turnErrorTransient = false;   // a goal auto-resumes only on a transient failure
    // The goal's evidence and spend span its turns - see mergeGoalLedger and
    // the budget check at the top of the loop. Filled in once the turn's own
    // record exists, read again in finally.
    if (goal) goal.turnIds = [...(goal.turnIds || []), this.currentTurnId].slice(-100);
    // While this turn works on a goal, reaching outside this machine asks first
    // - see _goalScopeGate. Cleared in finally.
    if (goal) turnSession.goalTurn = goal;
    const goalTokensAtStart = goal ? Number(goal.tokensUsed) || 0 : 0;
    let goalSpent = null;      // () => the goal's total tokens, this turn included
    let goalTurnRecord = null; // () => this turn's files and commands, for the ledger
    let goalSteps = () => 0;   // () => this turn's tool calls - see _goalAfterTurn
    try {

      // One controller for the entire turn so Stop cancels both the current
      // stream AND any tool-loop iteration that follows it.
      // Created at the top of the turn (see there); kept, so a Stop pressed
      // while the vision specialist looked at an image still stops the turn.
      if (!this.abortController) this.abortController = new AbortController();
      // Why it was aborted, when it is: a timeout is not the person pressing
      // Stop, and a turn saved without a reply says which (meta.ended).
      turnSession.abortReason = '';
      // Watchdog: abort if a SINGLE model call hangs for 3 minutes. Reset every
      // iteration so long multi-step tasks that are making progress are never killed.
      const resetWatchdog = () => {
        clearTimeout(this._watchdog);
        this._watchdog = setTimeout(() => {
          turnSession.abortReason = 'timeout';
          this.abortController?.abort();
        }, 180_000);
      };
      // Streaming output feeds the same watchdog. The timer means "no progress
      // for 3 minutes", and a model that is still producing tokens - including
      // a long reasoning stream - is making progress, not hanging. Without
      // this, a single thinking stream longer than three minutes (around
      // 100k characters) was aborted mid-thought and the turn ended as a
      // timeout, looking like a hard ceiling on how long Navy may reason.
      // _noteStreamActivity (below) re-arms it on each chunk, throttled.
      this._armWatchdog = resetWatchdog;
      resetWatchdog();

      // Loop-detection state: prevents re-reading the same file repeatedly.
      const seenReadCalls = new Set();
      const readRepeats = new Map(); // key -> times a cached read was asked for again
      // A change on disk makes every earlier read a picture of the past. The
      // cache used to outlive writes, so a model told by a failed apply_edit to
      // "call read_file first" was answered "content unchanged" — about a file
      // it could not see and that may have changed — and a read-back to check an
      // edit got the same false answer. Web results do not depend on the
      // workspace and stay cached.
      const forgetReadsAfterChange = () => {
        for (const key of seenReadCalls) if (!key.startsWith('web_search:')) seenReadCalls.delete(key);
        readRepeats.clear();
      };
      let consecutiveReadOnlyIters = 0;
      const failedCommands = new Map(); // key → consecutive fail count for run_command/run_tests
      // key → consecutive fail count for EVERY OTHER tool. run_command and
      // run_tests have been guarded against repeat-on-failure since 0.2.x, on
      // the reasoning that re-running a failing command without changing
      // anything accomplishes nothing. That reasoning was never specific to
      // commands: any tool called with identical arguments that returns the
      // identical error will do so again, and the model has no way to notice it
      // is looping. A malformed update_plan span five identical failures before
      // the turn ran out of iterations.
      const failedTools = new Map();
      const fileEditCounts = new Map(); // path → successful-write count this turn (loop-of-edits guard)
      // stop feeding fresh diagnostics + nudge to wrap up / refuse further
      // writes to this file for the rest of the turn. Configurable because a
      // genuine single-file refactor can legitimately exceed ten writes; see
      // _fileEditCaps for why they're clamped rather than trusted.
      const { soft: FILE_EDIT_SOFT_CAP, hard: FILE_EDIT_HARD_CAP } = this._fileEditCaps();

      // Change tracker: accumulates what the model touched so we can append a report footer,
      // AND (via reads/commands persisted into meta below) so a LATER turn can see what THIS
      // turn actually verified/ran instead of only what its final reply claimed.
      const taskChanges = { touched: new Map(), deleted: [], commands: [], reads: [], rejected: [] };
      // The most recent commands and how many ran in all - see the recording
      // below. What a /goal check and an auto-compaction record report.
      const evidenceCommands = [];
      let evidenceCommandCount = 0;
      // touched: Map<inputPath, 'created'|'modified'>; commands/reads: capped arrays, see below
      // rejected: paths whose proposed write the user turned down this turn
      // What the transcript SHOWED, kept so reopening the chat can show it
      // again (see makeCardRecord). Separate from taskChanges, which records
      // what the turn DID for the model's benefit — this one is purely visual
      // and is capped independently.
      const cardLog = [];
      // The webview's own cards - diffs, approvals, reasoning - are recorded
      // into this same log as they are posted (see the postMessage wrapper), so
      // everything the turn drew replays in the order it was drawn.
      beginTurnCards(turnSession, cardLog);
      // The /audit card was drawn just before this turn, for this prompt.
      const lead = turnSession.leadCards;
      if (lead && lead.prompt === prompt) {
        cardLog.push(...lead.cards);
        turnSession.leadCards = null;
      }
      // A tool's card is logged when it is CALLED and filled in when it
      // returns, so a diff or an approval the tool raised while it ran lands
      // after its own card, as it does on screen, rather than ahead of it.
      const cardsByCall = new Map();
      let toolCards = 0;
      let toolCallsMade = 0;   // every call, past the card cap too - see meta.steps
      goalSteps = () => toolCallsMade;
      const postToolCall = (tool, args, callId) => {
        toolCallsMade++;
        this.view?.webview.postMessage({ type: 'toolCall', tool, args, callId });
        if (callId && toolCards < CARD_LOG_MAX) {
          toolCards++;
          const record = makeCardRecord(tool, args, '');
          cardLog.push(record);
          cardsByCall.set(callId, record);
          // A thumbnail is kept only under a tool card that was kept.
          turnSession.turnCardCalls?.add(callId);
        }
      };
      const postToolResult = (tool, args, result, callId) => {
        this.view?.webview.postMessage({ type: 'toolResult', tool, result, callId });
        const done = makeCardRecord(tool, args, result);
        const record = callId && cardsByCall.get(callId);
        if (record) {
          Object.assign(record, done);
          cardsByCall.delete(callId);
        } else if (toolCards < CARD_LOG_MAX) {
          toolCards++;
          cardLog.push(done);
        }
      };
      const turnTokens = { prompt: 0, completion: 0 }; // accumulated across every model call this turn — see meta.tokens below
      // this.subAgentTokens was reset at the top of the turn, before the vision
      // pre-description, so side calls from the very start are billed.
      goalSpent = () => goalTokensAtStart + turnTokens.prompt + turnTokens.completion
        + (this.subAgentTokens?.prompt || 0) + (this.subAgentTokens?.completion || 0);
      // This turn's tokens, side calls included - what the checkpoint counts.
      const turnSpent = () => turnTokens.prompt + turnTokens.completion
        + (this.subAgentTokens?.prompt || 0) + (this.subAgentTokens?.completion || 0);
      const checkpointTokens = Math.max(0, Number(config.get('turnCheckpointTokens', 5000000)) || 0);
      let lastCheckpointAt = 0;
      goalTurnRecord = () => ({
        touched: [...taskChanges.touched.entries()],
        deleted: taskChanges.deleted.filter(Boolean),
        commands: evidenceCommands.slice(),
        commandCount: evidenceCommandCount,
      });

      let lastAssistantText = ''; // final assistant text, persisted to history after the loop
      let hallucinationNudged = false; // false-completion-claim correction sent once
      let falseClaimNudges = 0; // corrections spent on a report that named files it never wrote
      let hallucinationWarned = false; // still claimed success after the nudge — tell the user
      let planContinueCount = 0; // bounded auto-continue when the model quits mid-plan
      let stallNudges = 0;       // the same, for a model that quits before it has a plan
      let itersSincePlanShown = 0; // rounds since the model last saw its plan - see PLAN_RESTATE_EVERY
      let reasoningLoops = 0;      // model calls stopped for looping reasoning - see REASONING_LOOP_RETRIES
      // navy.escalationModel: a stronger model that takes over the rest of a
      // turn once it is stuck - see the escalation step at the top of the loop.
      const escalation = this._escalationTarget(model);
      let escalated = false;
      let stuckReason = '';        // set where Navy notices the turn is stuck
      // The most recent run_command/run_tests: { cmd, exit, editedSince }, and per
      // command how many fixes in a row have left it failing. See the finish gate.
      let lastCheck = null;
      const checkHistory = new Map();
      let verifyNudged = false;    // the finish gate pushes back once per turn
      // Files whose last write failed Navy's own syntax check, by resolved path
      // -> the file's name. A turn must not report with one of these left.
      const brokenFiles = new Map();
      let brokenNudges = 0;
      let selfReviewed = false;    // the review of the turn's own diff runs once - see SELF-REVIEW below
      // /goal state for this turn - see the GOAL gate below.
      let goalCheckRun = null;      // the latest run of goal.check: { exit, editedSince, tail }
      let goalToolsAtLastCheck = 0; // toolCallsMade at the previous goal check
      let goalNoProgress = 0;       // goal checks in a row with no tool call since the one before
      let goalVerdictFailures = 0;  // judge answers in a row that could not be read
      let goalAuditBlocks = 0;      // passes of goal.check the review found faked, this turn
      let goalCheckDeclines = 0;    // times you declined goal.check since it last ran
      let callTemperature = temperature; // raised for a retry after a reasoning loop
      // Only worth running the hallucination guard at all if the user's request
      // could plausibly have wanted a file created/changed — avoids false
      // positives on purely informational turns (computed once; the prompt text
      // doesn't change mid-turn).
      const promptRequestsFileAction = this._promptRequestsFileAction(prompt);
      const messagesRef = this.messages; // identity guard: clearChat/project-switch replace this array

      // Saves the turn to the chat: the final reply, what the turn changed and
      // the cards it drew. Called once after the loop, and from the catch for a
      // turn that was stopped or failed after drawing something - those used
      // to be dropped whole, and every card they drew went with them on the
      // next reload. A turn that drew nothing and said nothing is not saved.
      // Skipped if the chat was cleared or the project switched mid-turn —
      // this.messages is a different array by then and pushing would create an
      // orphan entry.
      let persistedTurn = null;
      persistTurn = ({ error = '' } = {}) => {
        if (persistedTurn || this.messages !== messagesRef) return;
        if (!lastAssistantText.trim() && !cardLog.length) return;
        // A tool still running when the turn ended never got its result.
        for (const record of cardsByCall.values()) {
          record.result = (record.tool === 'run_command' || record.tool === 'run_tests')
            ? '__stopped__' : 'Stopped before it finished.';
        }
        cardsByCall.clear();
        // Attach what the turn changed so a restored session can still show it —
        // the live change-report footer is webview-only and lost on reload.
        const meta = {};
        if (taskChanges.touched.size)   meta.files   = [...taskChanges.touched.keys()].map(p => path.basename(p));
        if (taskChanges.deleted.length) meta.deleted = taskChanges.deleted.filter(Boolean).map(p => path.basename(p));
        if (taskChanges.commands.length) {
          meta.commands = taskChanges.commands.length; // display only — media/main.js renders this as a count
          meta.commandLog = taskChanges.commands;       // model-facing only — see _historyLedger
        }
        // reads: model-facing only — the webview has no use for it and ignores unknown meta keys.
        if (taskChanges.reads.length) meta.reads = taskChanges.reads;
        // provider/model travel WITH the tokens they priced — _sessionUsage prices
        // each turn at what actually ran it, not whatever's currently configured.
        // lastUsedProvider/lastUsedModel (not the immutable primary aiProviderForTag/
        // model) so a turn where navy.providerFallbacks actually engaged is priced
        // at the provider that really ran it, not the one that failed.
        // Includes any delegate_research sub-agent usage from this turn — it's
        // real spend against the same provider/model, so it belongs in the total.
        const finalTokens = {
          prompt: turnTokens.prompt + this.subAgentTokens.prompt,
          completion: turnTokens.completion + this.subAgentTokens.completion,
        };
        if (finalTokens.prompt + finalTokens.completion > 0) {
          meta.tokens = finalTokens;
          meta.provider = lastUsedProvider;
          meta.model = lastUsedModel;
        }
        // The plan as it stood when the turn ended, so reopening the chat shows
        // the same progress it showed live. Display-only, like cards: the model
        // is handed the CURRENT plan directly by _planForPrompt, and replaying
        // every past turn's finished plan into its context would be noise.
        if (this._session.plan?.length) meta.plan = this._session.plan;
        // Ties this turn to the checkpoints it produced — see _turnIdsFrom.
        // Model-facing code ignores unknown meta keys, and _turnLedgerParts
        // never reads it, so this costs the context window nothing.
        if (this.currentTurnId) meta.turnId = this.currentTurnId;
        // A turn that did not finish says how it ended: stopped, timed out, or
        // failed. (Legacy sessions may also carry 'cap', from when turns had a
        // fixed step limit; turn-history still renders that.) The replay turns
        // it into a sentence the model reads (src/turn-history.js); a reopened
        // chat and an export say it under the turn.
        const ended = error ? 'error'
          : this.abortController?.signal.aborted ? (turnSession.abortReason === 'timeout' ? 'timeout' : 'stopped')
          : '';
        if (ended) {
          meta.ended = ended;
          if (toolCallsMade) meta.steps = toolCallsMade;
        }

        // Fallback notices ride along in the persisted text so a reloaded
        // session still shows that a different provider (and a different
        // account) served this turn — see _announceFallback.
        const notices = this._session.fallbackNotices;
        // A plan with steps still open is a fact about what happened, not an
        // error — the user may have pressed Stop, or the task may genuinely be
        // partial. Stating it beats a progress display that simply stopped.
        const planNote = lastAssistantText.trim() ? this._planCompletionNote() : '';
        const persistedText = !lastAssistantText.trim() ? '' : (notices.length
          ? notices.map(n => `_[${n}]_`).join('\n') + '\n\n' + lastAssistantText
          : lastAssistantText) + planNote;
        if (planNote) this.view?.webview.postMessage({ type: 'planIncomplete', note: planNote.trim() });
        persistedTurn = {
          role: 'assistant',
          text: persistedText,
          ...(Object.keys(meta).length ? { meta } : {}),
          // Visual only. Kept off `meta` on purpose: meta is read back into the
          // model's context by _historyLedger, and the cards are already
          // described there far more cheaply than replaying them as prose.
          ...(cardLog.length ? { cards: cardLog } : {}),
          // Shown under the turn's cards when the chat is reopened; never
          // read back by the model, like the cards themselves.
          ...(error ? { error } : {}),
        };
        this.messages.push(persistedTurn);
      };

      // No fixed iteration cap: a turn runs until the model finishes, the
      // reasoning-loop / file-edit backstops stop it, or the user hits Stop.
      for (let iteration = 0; ; iteration++) {
        if (this.abortController.signal.aborted) break;
        if (iteration > 0) {
          this.view?.webview.postMessage({ type: 'stepProgress', step: iteration + 1 });
        }
        // CHECKPOINT. No turn has a hard limit, so a forgotten one could run
        // for hours - one reached step 1,034 and ~84M tokens. Every
        // navy.turnCheckpointTokens it asks whether to keep going, between
        // steps so nothing is cut off, and waits - spending nothing - until
        // you answer. Not a cap: one click carries on. A goal with its own
        // --budget is governed by that instead. Asked before the watchdog is
        // re-armed: waiting for you is not a hung model.
        if (iteration > 0 && checkpointTokens > 0 && !(goal && goal.budget > 0)) {
          const spentNow = turnSpent();
          if (spentNow - lastCheckpointAt >= checkpointTokens) {
            lastCheckpointAt = spentNow;
            clearTimeout(this._watchdog);
            const answer = await this._askUserRaw({
              question: `Still working: this turn has made ${iteration} model calls and used about ${shortCount(spentNow)} tokens. Keep going?`,
              options: [
                { label: 'Keep going', detail: `Ask again after another ${shortCount(checkpointTokens)} tokens` },
                { label: 'Stop here', detail: 'End the turn now - you can continue it later' },
              ],
            });
            if (this.abortController.signal.aborted) break;
            const stop = !answer || /^stop/i.test(String(answer.label || ''));
            if (stop) {
              const note = `Navy stopped at a checkpoint after about ${shortCount(spentNow)} tokens (${iteration} model calls)`
                + (answer ? ', as you chose.' : '.') + ' Send "continue" to carry on from here.';
              this.view?.webview.postMessage({ type: 'chunk', text: (lastAssistantText ? '\n\n' : '') + note });
              lastAssistantText = (lastAssistantText ? lastAssistantText + '\n\n' : '') + note;
              if (goalActive()) {
                goal.status = 'paused';
                goal.lastReason = `Stopped at a checkpoint after about ${shortCount(spentNow)} tokens. Resume to keep going, or clear the goal.`;
                this._postGoal(goal);
              }
              break;
            }
            // Words typed into the card are guidance as well as a yes.
            if (answer.text) messages.push({ role: 'user', content: `[At a checkpoint, the user said: "${String(answer.text).slice(0, 1000)}". Keep going, taking that into account.]` });
          }
        }
        resetWatchdog();
        // Something you added with /goal resume <note> while this turn worked:
        // it is part of the goal now, and the model hears it at once.
        if (goalActive() && goal._pendingNotes?.length) {
          const notes = goal._pendingNotes.splice(0);
          messages.push({ role: 'user', content: '[SYSTEM: The user added to the goal while you were working:\n'
            + notes.map(n => '- ' + n).join('\n')
            + '\nThis is part of the goal from now on, and the goal is checked against it. Take it into account in what you do next.]' });
        }
        // What the user sent while this turn worked reaches the model now, at
        // the step boundary, not after the whole turn: the previous step's tool
        // results are already in, so nothing is cut off mid-call. Saved on the
        // turn's own request, so a reopened chat and the next turn both see it.
        if (iteration > 0) {
          for (const m of this._takeDeliverableMessages()) {
            messages.push({ role: 'user', content: NavyCoderViewProvider.deliveredMessageText(m.prompt) });
            const note = { ts: Date.now(), text: m.prompt };
            deliveredMessages.push(note);
            (turnUserRecord.added || (turnUserRecord.added = [])).push(note);
          }
        }
        // A /goal with a token budget (--budget, navy.goalTokenBudget) pauses
        // once this run has spent it - between steps, so nothing is cut off
        // mid-edit. Resume gives it the budget again.
        if (goalActive() && iteration > 0) {
          goal.tokensUsed = goalSpent();
          const spent = goal.tokensUsed - (Number(goal.runStartTokens) || 0);
          if (goal.budget > 0 && spent >= goal.budget) {
            goal.status = 'paused';
            goal.lastReason = `Token budget reached: this run spent ${shortCount(spent)} of its ${shortCount(goal.budget)}. `
              + `Resume for another ${shortCount(goal.budget)}, or clear the goal.`;
            const note = 'Navy paused the goal. ' + goal.lastReason;
            this.view?.webview.postMessage({ type: 'chunk', text: (lastAssistantText ? '\n\n' : '') + note });
            lastAssistantText = (lastAssistantText ? lastAssistantText + '\n\n' : '') + note;
            this._postGoal(goal);
            break;
          }
        }
        // Keep the request within the context window on long multi-step tasks:
        // past navy.autoCompactAt, the turn's older steps are summarised
        // (src/auto-compact.js); the lossy pruning after it is the backstop.
        if (iteration > 0) {
          compactState.host = host;
          compactState.model = model;
          compactState.signal = this.abortController.signal;
          // The tool schemas ride on every request too - 3k to 5k tokens - and
          // are not in `messages`, so the threshold is measured with them.
          const toolsRef = extraToolsUnlocked ? null : TIER_API[toolTier];
          if (compactState.toolsRef !== toolsRef || compactState.overheadChars === undefined) {
            compactState.toolsRef = toolsRef;
            compactState.overheadChars = JSON.stringify(toolsRef || TOOLS_API).length;
          }
          compactState.record = () => describeEvidence({
            touched: [...taskChanges.touched.entries()],
            deleted: taskChanges.deleted.filter(Boolean),
            commands: evidenceCommands,
            commandCount: evidenceCommandCount,
            lastCheck,
            plan: this._session.plan || [],
            rejected: taskChanges.rejected,
          }) + (deliveredMessages.length
            // What the user said mid-turn is never left to a summary.
            ? '\n\nMessages the user sent while you worked (follow them):\n' + deliveredMessages.map(d => '- ' + d.text).join('\n')
            : '');
          const compacted = await this._maybeAutoCompact(messages, compactState);
          const pruned = this._compactMessages(messages);
          // What was read before is no longer in front of the model. The read
          // cache would otherwise answer a re-read with "already retrieved -
          // use your existing context", for content it no longer has.
          if (compacted || pruned) forgetReadsAfterChange();
        }
        // The system message stays byte-identical for the whole turn. The plan
        // used to be re-written into it on every iteration, and since every
        // update_plan changed it, each one invalidated the prompt cache for
        // the system block and the entire transcript after it. The plan now
        // reaches the model through update_plan's own result, and is re-stated
        // in a tool result when it has not been seen for a while (below).
        // Measured BEFORE the call, so the sample pairs the exact text sent
        // with the token count the provider reports back for it.
        // ESCALATION. The turn is stuck - fixes that do not fix, one file
        // edited over and over, reasoning in circles - and the user has named
        // a stronger model for exactly this. It takes the rest of the turn; the
        // next turn starts on the configured model again. Announced and saved
        // with the turn, like a provider fallback: it may bill another model.
        if (stuckReason && escalation && !escalated) {
          escalated = true;
          const who = (escalation.provider ? providerDisplayName(escalation.provider) + ' ' : '') + escalation.model;
          this._announceFallback(`Stuck - ${stuckReason}. Handing the rest of this turn to ${who} (navy.escalationModel).`);
        }
        const promptCharsSent = assembledCharSize(messages);
        let streamed;
        try {
          streamed = await this._streamWithFallback(
            host, model, messages, callTemperature,
            extraToolsUnlocked ? null : TIER_API[toolTier],
            escalated ? escalation : null);
        } catch (e) {
          // A provider that turns an image down - a model without vision that
          // Navy could not know about in advance. The images come out of the
          // conversation, the model is remembered as one that cannot see them,
          // and the same step runs again.
          if (e?.name !== 'ReasoningLoopError' && isImageRejection(e?.message) && stripImages(messages)) {
            clearTimeout(this._watchdog);
            if (!this._noVisionModels) this._noVisionModels = new Set();
            this._noVisionModels.add(lastUsedModel);
            // If the user set a vision specialist, don't just carry on blind:
            // have it look at the image(s) now and give the main model the
            // description to work from (automatic vision routing). Otherwise
            // keep the old behaviour — remove the image and continue.
            const visionNote = await this._describeImagesForBlindModel(prompt).catch(() => '');
            if (visionNote) {
              messages.push({ role: 'user', content: visionNote });
            } else {
              this.view?.webview.postMessage({ type: 'systemNotice', text: `${lastUsedModel} cannot take images, so Navy removed them from the conversation and carried on without them.` });
            }
            continue;
          }
          if (e?.name !== 'ReasoningLoopError') throw e;
          clearTimeout(this._watchdog);
          // The model's reasoning went in circles and llm.js stopped the call
          // (src/reasoning-loop.js). Once: say so, tell the model to act on
          // what it keeps announcing, and retry a little warmer - a loop is
          // likeliest at a low temperature. Twice: end the turn plainly
          // rather than spend the step budget, and the provider's tokens, on
          // the same loop again.
          reasoningLoops++;
          // A goal is not given up on because one stretch of reasoning looped:
          // the model is told to drop the line of thought it is stuck in, and
          // the turn goes on. Stop is still the person's to press.
          if (reasoningLoops > REASONING_LOOP_RETRIES && goalActive()) {
            reasoningLoops = 0;
            stuckReason = stuckReason || 'its reasoning went in circles';
            this.view?.webview.postMessage({ type: 'systemNotice', text: 'The model\'s reasoning looped again. Working toward the goal, so Navy told it to change approach rather than ending the turn.' });
            messages.push({
              role: 'user',
              content: '[SYSTEM: Your reasoning went in circles again and Navy stopped it. Abandon the line of thought you were on. '
                + 'Make one concrete tool call now that gathers new evidence or tries a different approach toward the goal. Do not deliberate first.]',
            });
            callTemperature = Math.min(1, Math.max(callTemperature, 0.6) + 0.2);
            continue;
          }
          if (reasoningLoops > REASONING_LOOP_RETRIES) {
            const note = 'Navy stopped this turn: the model\'s reasoning went in circles again - the same few sentences over and over, without acting. '
              + 'Try again, or lower the thinking level or switch model if it keeps happening.';
            this.view?.webview.postMessage({ type: 'chunk', text: (lastAssistantText ? '\n\n' : '') + note });
            lastAssistantText = note;
            break;
          }
          this.view?.webview.postMessage({ type: 'systemNotice', text: 'The model\'s reasoning started repeating itself, so Navy stopped that step and asked it to act.' });
          messages.push({
            role: 'user',
            content: '[SYSTEM: Your reasoning was going in circles - repeating the same few sentences ("let me call", "go") without acting - so Navy stopped it. '
              + 'Do not deliberate further. Make the tool call you were about to make now, or, if you cannot, tell the user plainly what is stopping you.]',
          });
          callTemperature = Math.min(1, Math.max(callTemperature, 0.6) + 0.2);
          stuckReason = stuckReason || 'its reasoning went in circles';
          continue;
        }
        const { text: responseText, nativeToolCalls, tokenCounts, rawBlocks, usedProvider, usedModel } = streamed;
        lastUsedProvider = usedProvider;
        lastUsedModel = usedModel;
        // Model call finished — stop the watchdog so it can't fire while tools run or
        // while the user takes their time reviewing a pending edit approval.
        clearTimeout(this._watchdog);

        // Send token usage and context fill level after each model call.
        const totalTokens = tokenCounts.prompt + tokenCounts.completion;
        if (tokenCounts.prompt > 0) this._observeTokenRatio(promptCharsSent, tokenCounts.prompt);
        if (totalTokens > 0) {
          turnTokens.prompt += tokenCounts.prompt;
          turnTokens.completion += tokenCounts.completion;
          // Running session total = every already-PERSISTED turn's usage
          // (this._sessionUsage) plus however much of the CURRENT turn has
          // run so far — so the counter climbs live during a long multi-step
          // turn instead of jumping only once the turn finally finishes.
          const persisted = this._sessionUsage();
          // Includes any delegate_research sub-agent calls made so far this
          // turn — they ran through the SAME provider/model, so pricing the
          // combined total at that rate is exact, not an approximation.
          const turnPromptSoFar = turnTokens.prompt + this.subAgentTokens.prompt;
          const turnCompletionSoFar = turnTokens.completion + this.subAgentTokens.completion;
          const sessionPrompt = persisted.prompt + turnPromptSoFar;
          const sessionCompletion = persisted.completion + turnCompletionSoFar;
          // Prices the WHOLE turn's accumulated tokens at whichever provider
          // served the MOST RECENT call — a known simplification if a
          // fallback engaged partway through a multi-iteration turn (an
          // already-existing one-provider-per-turn assumption predating
          // navy.providerFallbacks, not something this feature makes worse
          // in a new way).
          const liveCost = estimateCost(lastUsedProvider, lastUsedModel, turnPromptSoFar, turnCompletionSoFar, this._modelPricingOverrides(), this._livePrice(lastUsedProvider, lastUsedModel));
          const estimatedCost = liveCost === null ? null : persisted.cost + liveCost;
          const costKnown = persisted.costKnown && liveCost !== null;
          this.view?.webview.postMessage({
            type: 'tokenCount', prompt: tokenCounts.prompt, completion: tokenCounts.completion, total: totalTokens,
            sessionPrompt, sessionCompletion, sessionTotal: sessionPrompt + sessionCompletion,
            estimatedCost, costKnown,
          });
          if (this.modelContextLength) {
            this._session.lastContextUsed = tokenCounts.prompt; // where the Compact button's estimate starts
            this.view?.webview.postMessage({ type: 'contextUsage', used: tokenCounts.prompt, max: this.modelContextLength });
          }
        }

        // Normalize tool-call ids BEFORE they're used in the assistant message or
        // the tool results, so both sides pair correctly even on providers that
        // return empty/duplicate ids (Cohere/others via OpenRouter).
        this._normalizeToolCallIds(nativeToolCalls);

        // Build the assistant message. When using native tool calling, include tool_calls
        // so the model receives proper conversation history on the next iteration.
        if (nativeToolCalls.length > 0) {
          // _rawBlocks preserves Anthropic thinking/tool_use blocks OR Gemini
          // thought/functionCall parts for exact replay on the next iteration
          // (required for thinking + tool use on either provider). Tagged with
          // the producing provider — the two shapes are NOT interchangeable, so
          // if the user switches provider mid-conversation, each native path
          // only trusts rawBlocks it recognizes as its own and safely falls back
          // to reconstructing from the generic tool_calls array otherwise.
          messages.push({ role: 'assistant', content: responseText || '', tool_calls: nativeToolCalls,
            ...(rawBlocks?.length ? { _rawBlocks: rawBlocks, _rawBlocksProvider: lastUsedProvider } : {}) });
        } else {
          messages.push({ role: 'assistant', content: responseText });
        }
        // Track the latest text but only persist the FINAL one to session history —
        // persisting every intermediate tool-loop message creates runs of consecutive
        // assistant entries that bloat context and can 400 on providers that require
        // alternating roles (Anthropic).
        if (responseText.trim()) lastAssistantText = responseText;

        // Prefer native tool calls; fall back to XML parsing for models that embed XML in text.
        const toolCalls = nativeToolCalls.length > 0
          ? nativeToolCalls.map(tc => {
              let args = {};
              try {
                args = typeof tc.function.arguments === 'string'
                  ? JSON.parse(tc.function.arguments)
                  : (tc.function.arguments || {});
              } catch (e) {
                args = { __parseError: e.message, tool: tc.function.name };
              }
              return { name: tc.function.name, args, id: tc.id || '' };
            })
          : parseToolCalls(responseText);

        const isDone = toolCalls.length === 0 ||
          toolCalls.every((t) => t.name === 'finish');

        // Hallucination guard: the model claims a file action succeeded but never
        // called a tool this whole turn. Give it exactly ONE correction chance
        // (weak models that truly can't emit tool calls would otherwise loop
        // forever); if it still can't act, let it finish but warn the user plainly
        // instead of silently trusting the claim.
        if (isDone && !usedTools && promptRequestsFileAction && this._looksLikeFalseCompletionClaim(responseText)) {
          if (!hallucinationNudged) {
            hallucinationNudged = true;
            messages.push({
              role: 'user',
              content: '[SYSTEM: You just described a file action (created/saved/written/updated) but did NOT call any tool — nothing was actually changed. If you want to create or edit a file, call the write_file or apply_edit tool NOW. Do not just repeat the code as text.]',
            });
            continue;
          }
          hallucinationWarned = true;
        }

        // The same lie, but from a turn that DID use tools — and by far the
        // common shape of it in practice: the model reads files, writes nothing,
        // then signs off with a confident "**Changed:** a.ts, b.ts". The guard
        // above cannot see it (it requires no tool calls at all), so this used to
        // reach the user as a finished-looking report with only a footnote under
        // it saying none of it happened. A warning is the wrong remedy for work
        // that was never done: send it back to actually do it, while the turn is
        // still open. Evidence, not vibes — Navy's own record of what the turn
        // changed — and the strict `Changed:`-names-a-file detector rather than
        // the loose prose one, which would misfire on a legitimate report.
        // A turn that ran a COMMAND is taken at its word: `git apply`, `sed -i`
        // or a codemod changes files with no write tool involved. Shares
        // hallucinationNudged with the guard above, so a turn gets one correction
        // in total and can never ping-pong; if it repeats the claim anyway, the
        // fabricatedChangeClaim footer still tells the user plainly.
        // Bounded at FALSE_CLAIM_MAX rather than one. One correction was not
        // enough in practice: a model that has just written a confident report
        // will often rewrite the same report when challenged once, and only
        // actually pick up the tools on a later push - which is exactly what
        // happens when a user types 'you have not fixed yet' themselves. Each
        // attempt names the files it claimed, because a nudge it can answer in
        // generalities is one it can talk its way around.
        // Not after a rejected write: the claim there is the edit the user just
        // turned down, and "call apply_edit on it right now" would push the
        // model to propose it again.
        if (isDone && falseClaimNudges < FALSE_CLAIM_MAX && usedTools
            && taskChanges.rejected.length === 0
            && taskChanges.touched.size === 0
            && taskChanges.deleted.filter(Boolean).length === 0
            && taskChanges.commands.length === 0
            && this._claimsFilesChanged(responseText)) {
          falseClaimNudges++;
          const named = this._claimedFileNames(responseText);
          const which = named.length ? named.join(', ') : 'the files named in your summary';
          const lastChance = falseClaimNudges >= FALSE_CLAIM_MAX;
          messages.push({
            role: 'user',
            content: lastChance
              ? `[SYSTEM: That is ${falseClaimNudges} summaries in a row claiming changes that were never made. Navy will not correct you again this turn. Do ONE of two things, nothing else: call apply_edit or write_file on ${which} right now, or reply with a single short sentence saying you could not make the change and why. Do NOT write another summary describing work you have not done.]`
              : `[SYSTEM: STOP. Your report says you changed ${which}, but Navy's own record of this turn shows you did not write, edit, rename or delete a single file. Reading a file is not changing it, and printing code in your reply does not save it - none of what you just described actually happened. Do it now: call apply_edit or write_file on ${which}, and do not write another summary until a write tool has returned success. If no change is genuinely needed, say so plainly and report "Changed: none".]`
          });
          continue;
        }

        // The model's own declared plan still has open steps, yet the turn is
        // ending — the "narrated a plan, read a few files, then quit without
        // doing the work" failure the plan card kept exposing (frozen at 0/N while
        // the turn was over). Two shapes of it, both nudged here to actually
        // execute: it stopped COLD (no tool calls at all), OR it called finish()
        // having changed NOTHING — reading files is not fixing them, and a finish
        // at 0/N with no writes/commands is a false finish, not a real one. A
        // finish() that FOLLOWED real work is respected (partial is a fact, not an
        // error), as is a stop that asks the user a question. Bounded so it cannot
        // loop.
        // Finishing with a file Navy's own syntax check says the last edit
        // broke. The model was told, right after the write, and reported done
        // anyway - traced on gpt-oss, which pasted diff markers (`+`) into the
        // code and closed the turn with the file unparseable. Sent back twice;
        // if it is still broken after that, the footer says so.
        if (isDone && brokenFiles.size && brokenNudges < 2) {
          brokenNudges++;
          stuckReason = stuckReason || `${[...brokenFiles.values()].join(', ')} left with a syntax error`;
          const names = [...brokenFiles.values()].join(', ');
          messages.push({
            role: 'user',
            content: `[SYSTEM: ${names} still has a syntax error from your last edit - Navy's own check failed after the write. A turn must not end with a broken file. `
              + 'Read the file and find the broken part: diff markers (+ or -) copied in at the start of lines, unbalanced brackets or quotes, a half-replaced block. '
              + 'Fix it, and do not report until it parses.]',
          });
          continue;
        }

        // Finishing on a check that says the work is not done. A turn that
        // changed files and then ended with its own last check failing - or
        // with edits made after that check, so nothing has checked them - was
        // reported as finished all the same: 4 of 28 editing turns in the
        // chats this was measured on. Sent back once, to fix it and check
        // again, or to say plainly that it is not fixed. A reply that already
        // says so is left alone.
        if (isDone && !verifyNudged && lastCheck && taskChanges.touched.size > 0
            && (lastCheck.exit !== 0 || lastCheck.editedSince)
            && !/\b(still (?:fails|failing|broken)|not (?:yet )?(?:fixed|working|passing)|could ?n[o']t|unable to|Result:\**\s*(?:failed|partial))/i.test(String(responseText || ''))) {
          verifyNudged = true;
          messages.push({
            role: 'user',
            content: lastCheck.exit !== 0
              ? `[SYSTEM: The last check you ran (\`${lastCheck.cmd}\`) failed with exit code ${lastCheck.exit}${lastCheck.editedSince ? ', and you have changed files since without running it again' : ''}, yet you are finishing. Either find the cause, fix it and run the check again, or say plainly in your reply that it still fails and why. Do not report it as fixed.]`
              : `[SYSTEM: You changed files after your last check (\`${lastCheck.cmd}\`) and have not run it since. Run it again to confirm the change works before finishing, or say plainly that it is unverified.]`,
          });
          continue;
        }

        if (isDone && planContinueCount < 2) {
          const openSteps = (this._session.plan || []).filter(s => s.status !== 'done');
          const tail = String(responseText || '').slice(-400);
          const asksUser = /\?\s*$/.test(String(responseText || '').trim())
            || /\b(would you like|do you want|should i|shall i|let me know|which .{0,40}\?|do you prefer|your call)\b/i.test(tail);
          const noWork = taskChanges.touched.size === 0
            && taskChanges.deleted.filter(Boolean).length === 0
            && taskChanges.commands.length === 0;
          const stoppedCold = toolCalls.length === 0;   // no finish() either — narrated and quit
          const emptyFinish = !stoppedCold && noWork;    // finish() with nothing done
          // A rejected write is the user's decision, not the model quitting:
          // telling it to "DO IT NOW" would re-propose what was just refused.
          const userDeclined = taskChanges.rejected.length > 0;
          if (openSteps.length && !asksUser && !userDeclined && (stoppedCold || emptyFinish)) {
            planContinueCount++;
            messages.push({
              role: 'user',
              content: `[SYSTEM: Your plan still has ${openSteps.length} step(s) not marked done, and ${emptyFinish ? 'you called finish() without writing, deleting or running anything — reading files is not fixing them' : 'you ended the turn without calling finish() or taking any action'}. If work remains, DO IT NOW — call the tools to make the edits and run the checks, and update_plan as you complete each step. If you are genuinely blocked or need a decision from the user, call finish() and state exactly what is blocking you. Do NOT end a turn by only describing what you intend to do.]`,
            });
            continue;
          }
        }

        // The same stop, before there is a plan to hold it to. The model is told
        // to read the code before it plans, and some models read three files
        // and end the turn there, with no reply and nothing changed - on the
        // hard eval, a whole task lost that way. The open-plan check above
        // cannot see it, because the plan was never written. Only a turn that
        // said nothing: a reply, even a short one, is the model's answer, and
        // the false-claim check above deals with the ones that are not true.
        if (isDone && stallNudges < 2 && promptRequestsFileAction && usedTools
            && !String(responseText || '').trim()
            && !(this._session.plan || []).length
            && taskChanges.touched.size === 0
            && taskChanges.deleted.filter(Boolean).length === 0
            && taskChanges.commands.length === 0
            && taskChanges.rejected.length === 0) {
          stallNudges++;
          messages.push({
            role: 'user',
            content: '[SYSTEM: You stopped after reading, without a reply and without changing anything, but the request asks for a change. '
              + 'If you have read enough, write your plan with update_plan and carry it out. If you need to read more, do. '
              + 'If something blocks you, say what it is.]',
          });
          continue;
        }

        // SELF-REVIEW. A turn that changed files, about to report, reads its own
        // complete diff once, as a reviewer would, before the report goes out.
        // A model edits one hunk at a time and never sees the change whole:
        // the case a second hunk broke, the caller nobody updated, the debug
        // line left in, the requirement half done. Reading the diff is how a
        // careful engineer catches those, and it is one more model call, only
        // on turns that edited. Off by default: on the hard eval it added a
        // quarter more prompt tokens and passed no more tasks. navy.selfReview
        // turns it on.
        if (isDone && !selfReviewed && taskChanges.touched.size > 0
            && vscode.workspace.getConfiguration('navy').get('selfReview', 'off') === 'on') {
          selfReviewed = true;
          const { diffs } = this._turnDiffs(this.currentTurnId, SELF_REVIEW_DIFF_CHARS);
          if (diffs.length) {
            this.view?.webview.postMessage({ type: 'statusText', text: 'Reviewing its changes…' });
            messages.push({
              role: 'user',
              content: '[SYSTEM: Before you report, review the complete change you made this turn, below, as a careful reviewer would:\n'
                + '1. Does it do exactly what was asked - nothing missing, nothing extra?\n'
                + '2. Is the fix general, or does it only cover the case in the report or test? Name the inputs next to that one - the same problem in its other forms, both directions, empty, repeated, at the boundaries - and check each against your change. Then: error paths, off-by-one, ordering and async.\n'
                + '3. Does every caller and test of what you changed still work? Search for them if you have not.\n'
                + '4. Does it match the surrounding code: its conventions, naming, error handling? Any leftover debug code or duplication?\n'
                + '5. Was it checked after your last edit? If the project has tests or a check, run it.\n'
                + 'If you find a problem, fix it now. If it is right, give your final report. Do not describe this review in your reply. '
                + 'The + and - at the start of the lines below are diff markers, not code: never copy them into a file.]\n'
                + '```diff\n' + diffs.join('\n') + '\n```',
            });
            continue;
          }
        }

        // GOAL. A /goal turn does not end when the model decides it is done -
        // only when the goal is verified (src/goal.js). It runs after every
        // other gate above, so what it judges is the model's best attempt at
        // finishing. Not met: the model is sent back with what is missing,
        // pushed harder to change approach as the failed checks pile up, and
        // the turn goes on. Met: the turn ends with the normal report below.
        if (isDone && goalActive()) {
          const sinceLast = toolCallsMade - goalToolsAtLastCheck;
          goalToolsAtLastCheck = toolCallsMade;
          goal.attempts++;
          goal._autoResumes = 0;   // a check is progress: retries after a provider failure start over
          goal.tokensUsed = goalSpent();
          goal.status = 'checking';
          this._postGoal(goal);
          let verdict;
          try {
            verdict = await this._goalVerdict(goal, {
              host, model, report: responseText, taskChanges, lastCheck, goalCheckRun, checkDeclines: goalCheckDeclines,
              commands: evidenceCommands, commandCount: evidenceCommandCount,
              plan: this._session.plan || [], signal: this.abortController.signal,
            });
          } finally {
            if (goal.status === 'checking') goal.status = 'active';
          }
          const card = { type: 'goalCheck', attempt: goal.attempts, met: verdict.met, via: verdict.via, reason: verdict.reason };
          if (verdict.met) {
            goal.status = 'met';
            goal.metAt = Date.now();
            goal.lastReason = verdict.reason;
            this.view?.webview.postMessage(card);
            this._postGoal(goal);
          } else if ((verdict.unreadable && ++goalVerdictFailures >= VERDICT_FAILURES_BEFORE_PAUSE)
              || (verdict.tampered && ++goalAuditBlocks > AUDIT_BLOCKS_BEFORE_PAUSE)
              || (verdict.declined && goalCheckDeclines >= CHECK_DECLINES_BEFORE_PAUSE)
              || (sinceLast === 0 && goalNoProgress + 1 >= NO_PROGRESS_BEFORE_PAUSE)) {
            // Cases where sending the model round again cannot help, so the
            // goal pauses and says why instead of paying for the same answer:
            //  - Navy cannot tell, which is not "not met": another lap would
            //    not change the verifier;
            //  - the check keeps being made to pass rather than made right;
            //  - you declined the check command, the one thing that verifies it;
            //  - the model keeps trying to finish without doing anything.
            goal.status = 'paused';
            goal.lastReason = verdict.unreadable
              ? `Navy could not verify the goal (${verdict.reason}). Check the result yourself, then resume or clear the goal.`
              : verdict.tampered
                ? `The check was made to pass ${goalAuditBlocks} times by changing what it checks, not by fixing the work. Look at the change yourself, then resume with what you want (/goal resume <note>) or clear the goal.`
                : verdict.declined
                  ? `You declined \`${goal.check}\` ${goalCheckDeclines} times, and the goal cannot be verified without it. Resume when it may run - or say how to verify it with /goal resume <note> - or clear the goal.`
                  : `The model tried to finish ${goalNoProgress + 1} times in a row without doing anything between them. It is stuck: resume with a hint (/goal resume <note>), or clear the goal.`;
            this.view?.webview.postMessage({ ...card, paused: true, reason: goal.lastReason });
            this._postGoal(goal);
          } else {
            if (!verdict.unreadable) goalVerdictFailures = 0;
            goalNoProgress = sinceLast === 0 ? goalNoProgress + 1 : 0;
            const changeApproach = goal.attempts % CHANGE_APPROACH_EVERY === 0 || goalNoProgress >= 2;
            // Also what hands the turn to navy.escalationModel, when one is set.
            if (changeApproach) stuckReason = stuckReason || `the goal is still not met after ${goal.attempts} checks`;
            goal.lastReason = verdict.reason;
            this.view?.webview.postMessage(card);
            this._postGoal(goal);
            messages.push({
              role: 'user',
              content: goalNudge({
                attempt: goal.attempts,
                reason: verdict.reason,
                unreadable: Boolean(verdict.unreadable),
                noProgress: goalNoProgress > 0,
                changeApproach,
                rejected: taskChanges.rejected.map(p => path.basename(p)).filter(Boolean),
                check: goal.check,
              }),
            });
            continue;
          }
        }

        if (isDone) {
          this.lastReply = responseText;

          // Build automatic change-report footer from what the model actually touched.
          const changedFiles = [...taskChanges.touched.entries()];
          const deletedFiles = taskChanges.deleted.filter(Boolean);
          const ranCmds = taskChanges.commands;
          // The plain "N files changed / Deleted / Commands" summary just
          // repeats the diff and terminal cards already shown inline, so it is
          // off by default (navy.changeSummary). The ⚠️ warnings below are NOT
          // gated by it - they report something wrong that the cards do not.
          let footer = '';
          const showChangeSummary = vscode.workspace.getConfiguration('navy').get('changeSummary', false);
          if (showChangeSummary && (changedFiles.length || deletedFiles.length || ranCmds.length)) {
            const parts = [];
            if (changedFiles.length) {
              const fileList = changedFiles.map(([p, type]) =>
                '`' + path.basename(p) + '`' + (type === 'created' ? ' *(new)*' : type === 'renamed' ? ' *(renamed)*' : '')
              ).join(', ');
              parts.push(`**${changedFiles.length} file${changedFiles.length !== 1 ? 's' : ''} changed:** ${fileList}`);
            }
            if (deletedFiles.length) {
              parts.push('**Deleted:** ' + deletedFiles.map(p => '`' + path.basename(p) + '`').join(', '));
            }
            if (ranCmds.length) {
              parts.push('**Commands:** ' + ranCmds.map(c => '`' + c.cmd + '`' + (c.exit === 0 ? ' ✓' : ' ✗')).join(', '));
            }
            footer = '\n\n---\n' + parts.join('  \n');
          }
          // A turn that used tools escapes the guard above — it only catches a
          // reply with no tool calls at all — so a model that ran commands and
          // then reported files it never wrote passed unchallenged. This is the
          // same claim checked against Navy's own record of the turn: if the
          // report names files and nothing was written, renamed or deleted, say
          // so rather than letting the claim stand.
          // Only claimed when Navy could actually have seen the change. A turn
          // that edited through run_command — `git apply`, `sed -i`, a codemod
          // — changes files without any write TOOL being called, and warning
          // there would call a true report a fabrication.
          const fabricatedChangeClaim = !changedFiles.length && !deletedFiles.length
            && !ranCmds.length
            && this._claimsFilesChanged(responseText);
          if (fabricatedChangeClaim) {
            // Say whether it was challenged. A report that survived repeated
            // corrections and still names files it never touched is a different
            // thing from a one-off slip, and the user is the one who has to
            // decide how much of the rest of it to believe.
            const challenged = falseClaimNudges > 0
              ? ` Navy sent it back ${falseClaimNudges} time${falseClaimNudges > 1 ? 's' : ''} to actually make the change and it did not.`
              : '';
            const declined = taskChanges.rejected.length
              ? ` You rejected the proposed edit to ${[...new Set(taskChanges.rejected.map(p => '`' + path.basename(p) + '`'))].join(', ')}, so it was not applied.`
              : ' Navy did not write, rename or delete anything — check before relying on it.';
            footer += (footer ? '\n' : '\n\n---\n')
              + '⚠️ **No files were changed this turn.** The summary above lists files as changed, but they were not.'
              + declined + challenged;
          }
          if (brokenFiles.size) {
            footer += (footer ? '\n' : '\n\n---\n')
              + `⚠️ **${[...brokenFiles.values()].map(n => '\`' + n + '\`').join(', ')} ${brokenFiles.size > 1 ? 'do' : 'does'} not parse.** `
              + 'Navy\'s syntax check failed after the last edit and the model did not fix it. Check before relying on it, or undo the turn.';
          }
          if (hallucinationWarned) {
            footer += (footer ? '\n' : '\n\n---\n')
              + '⚠️ **No files were actually changed.** The model described a file action above but never called a tool — nothing was saved. Ask it to actually write/apply the change, or apply the code yourself.';
          }

          if (!responseText.trim()) {
            if (usedTools) {
              this.view?.webview.postMessage({
                type: 'chunk',
                text: footer
                  ? '**Task complete.**' + footer
                  : '_Task complete. (No summary was provided — ask "what did you just do?" if you need details.)_',
              });
            } else {
              this.view?.webview.postMessage({
                type: 'chunk',
                text: '_No response received. The model may have hit its context limit, or the request timed out. Try sending again or switch to a different model._',
              });
            }
          } else if (footer) {
            // Model wrote a summary — append the objective change list after it.
            this.view?.webview.postMessage({ type: 'chunk', text: footer });
          }
          break;
        }

        usedTools = true;
        const toolResults = [];
        // Vision messages produced by tool results (browser_screenshot). Kept out
        // of toolResults so they can be appended after it — see the push below.
        const imageMessages = [];
        const nonFinish = toolCalls.filter(t => t.name !== 'finish');
        // A model that takes a real action has broken out of any earlier loop.
        // reasoningLoops is a budget for CONSECUTIVE loops with no progress
        // between them, not a count of every loop in the turn - without this
        // reset a long, productive turn (audit a large repo, write the
        // files, 70+ steps) was ended at its second ever loop, dozens of steps
        // after the first, as if it were stuck on the same one. Acting once
        // clears it; looping again right away still stops the turn.
        if (nonFinish.length) reasoningLoops = 0;

        const makeToolResult = (tool, result) => makeToolResultMessage(tool, result, nativeToolCalls.length > 0);

        // Tools whose results are stable — dedup prevents re-reading the same file in a loop.
        // web_search included so a weak model can't spin on the same query repeatedly.
        // Deliberately EXCLUDES check_syntax and get_diagnostics: verifying a file,
        // fixing it, then re-verifying is the correct workflow, and deduping the
        // second check returns a stale "content unchanged" answer that tells the
        // model its fix didn't land (or that a broken file is still fine).
        const DEDUP_TOOLS = new Set(['read_file','read_lines','list_files','search_files','search_codebase','git',
          'find_relevant_files','search_docs','git_status','git_diff','git_log','git_blame',
          'find_symbol','find_references','web_search']);
        // Command tools where repeated failure is tracked.
        const COMMAND_TOOLS = new Set(['run_command', 'run_tests']);
        // Write tools that touch files (used for the change-report footer).
        const WRITE_TOOLS = new Set(['write_file','apply_edit','edit_line','delete_line','insert_after_line']);

        // Track whether this iteration does any writes.
        const isAllReadOnly = nonFinish.every(t => READ_ONLY.has(t.name));
        if (isAllReadOnly) { consecutiveReadOnlyIters++; } else { consecutiveReadOnlyIters = 0; }

        // Separate out calls that should be short-circuited.
        const toolsToRun = [];
        for (const tool of nonFinish) {
          // request_more_tools is pure turn-loop state, never a real tool: it
          // flips the tier so the NEXT model call carries the full schemas.
          // Handled unconditionally (not only when reduced) because a model can
          // imitate a call it saw earlier in the transcript — answering "already
          // available" beats executeTool's unknown-tool error. Names only in the
          // result: the native path gets real schemas on the next request, and
          // the fallback path never sees schemas for ANY tool, just names.
          if (tool.name === 'request_more_tools') {
            const withheld = extraToolsUnlocked ? [] : TIER_WITHHELD[toolTier];
            const r = !withheld.length
              ? '[All tools are already available — call the one you need directly.]'
              : '[Full tool set unlocked for the rest of this turn. Now also available: '
                + withheld.join(', ')
                + '. Call them exactly like any other tool.]';
            extraToolsUnlocked = true;
            const callId = this.generateId();
            postToolCall(tool.name, tool.args, callId);
            postToolResult(tool.name, tool.args, r, callId);
            toolResults.push(makeToolResult(tool, r));
            continue;
          }
          // Deduplicate stable read-only calls.
          if (DEDUP_TOOLS.has(tool.name)) {
            const key = tool.name + ':' + JSON.stringify(tool.args || {});
            if (seenReadCalls.has(key)) {
              let r = '[Already retrieved — content unchanged. Use your existing context and take action now instead of re-reading.]';
              // The first repeat of a small file gets the file again. A model
              // that asks to read what it already has has usually lost track
              // of it, and a stub with nothing in it only cost it a step while
              // leaving it without the code - traced on gpt-oss, which asked
              // for store.js four times and got the stub three. Later repeats,
              // and big files, still get the stub: that is what stops a loop.
              const repeats = (readRepeats.get(key) || 0) + 1;
              readRepeats.set(key, repeats);
              if (repeats === 1 && (tool.name === 'read_file' || tool.name === 'read_lines')) {
                const again = await this.executeTool(tool);
                if (typeof again === 'string' && again.length <= REPEAT_READ_MAX_CHARS && !/^Error/.test(again)) {
                  r = '[You already read this and it has not changed since. Here it is again - work from it rather than reading it a third time.]\n' + again;
                }
              }
              // Short-circuited calls still get their own visible card, tagged
              // with a unique callId — without this, the webview had no card to
              // attribute the result to and silently overwrote whatever OTHER
              // tool card happened to be on screen last.
              const callId = this.generateId();
              postToolCall(tool.name, tool.args, callId);
              postToolResult(tool.name, tool.args, r, callId);
              toolResults.push(makeToolResult(tool, r));
              continue;
            }
            seenReadCalls.add(key);
            // Record what was actually looked at (capped) so a LATER turn can be told
            // this turn already read/searched it — see _historyLedger.
            if (taskChanges.reads.length < 12) {
              const d = this._describeReadCall(tool);
              if (d) taskChanges.reads.push(d);
            }
          }
          // Same tool, same arguments, same error, twice already — a third
          // attempt cannot go differently. Say what is stuck rather than
          // letting it run out the iteration budget in silence.
          if (!COMMAND_TOOLS.has(tool.name)) {
            const key = tool.name + ':' + JSON.stringify(tool.args || {}).slice(0, 400);
            const prior = failedTools.get(key);
            if (prior && prior.count >= 2) {
              const r = `[Blocked: ${tool.name} has already failed ${prior.count} times this turn with these exact arguments, each time with: ${String(prior.error).slice(0, 200)}\n\nCalling it again unchanged will fail again. Either change the arguments in response to that error, use a different tool, or explain to the user what you cannot do and stop.]`;
              const callId = this.generateId();
              postToolCall(tool.name, tool.args, callId);
              postToolResult(tool.name, tool.args, r, callId);
              toolResults.push(makeToolResult(tool, r));
              continue;
            }
          }
          // Block retrying a persistently-failing command (≥2 consecutive failures with same args).
          if (COMMAND_TOOLS.has(tool.name)) {
            const cmdKey = tool.name + ':' + (tool.args?.command || tool.args?.filter || '');
            const n = failedCommands.get(cmdKey) || 0;
            if (n >= 2) {
              const r = `[Blocked: this command has already failed ${n} time(s) in a row. Do NOT retry — diagnose the error output above, fix the code, then run again.]`;
              const callId = this.generateId();
              postToolCall(tool.name, tool.args, callId);
              postToolResult(tool.name, tool.args, r, callId);
              toolResults.push(makeToolResult(tool, r));
              continue;
            }
          }
          // Hard stop on a loop-of-edits: the same file has already been written
          // this many times in one turn (this is what the screenshot of 16+
          // consecutive "index.html ✓ Applied" cards was — usually a fix that
          // never actually resolves the diagnostic it's chasing).
          if (WRITE_TOOLS.has(tool.name) && tool.args?.path) {
            const editCount = fileEditCounts.get(tool.args.path) || 0;
            if (editCount >= FILE_EDIT_HARD_CAP) {
              const r = `[Blocked: ${tool.args.path} has already been edited ${editCount} times this turn with no finish(). This file will not accept further edits this turn. Call get_diagnostics on it and either explain to the user what's still wrong (and why you can't fix it automatically) or call finish() now.]`;
              const callId = this.generateId();
              postToolCall(tool.name, tool.args, callId);
              postToolResult(tool.name, tool.args, r, callId);
              toolResults.push(makeToolResult(tool, r));
              continue;
            }
          }
          toolsToRun.push(tool);
        }

        // Concurrency is safe for exactly the LEADING run of read-only calls,
        // and that boundary is a real one rather than a convenience. Those calls
        // are provably independent of every write in this batch, because no
        // write has happened yet. A read that comes AFTER a write in the same
        // response usually exists to observe that write — reading back what was
        // just written, re-checking diagnostics on it — so hoisting it into a
        // concurrent group would race it against the thing it is there to check.
        //
        // The previous rule was all-or-nothing: one write anywhere in the batch
        // forced every read in it to run serially too. Reads-then-act is the
        // shape a model actually emits, so that surrendered the concurrency in
        // precisely the case worth having it.
        let leadingReads = 0;
        while (leadingReads < toolsToRun.length && READ_ONLY.has(toolsToRun[leadingReads].name)) leadingReads++;
        if (leadingReads < 2) leadingReads = 0; // one call is not a batch — leave it to the serial path, which tracks more
        const parallelGroup = toolsToRun.slice(0, leadingReads);
        const serialGroup = toolsToRun.slice(leadingReads);

        if (parallelGroup.length > 1) {
          const parallel = await Promise.all(parallelGroup.map(async tool => {
            // Each call gets its own id so results — which can complete out of
            // order relative to each other since they run concurrently — always
            // update the card that actually belongs to them.
            const callId = this.generateId();
            postToolCall(tool.name, tool.args, callId);
            const result = await this.executeTool(tool);
            postToolResult(tool.name, tool.args, result, callId);
            return makeToolResult(tool, result);
          }));
          toolResults.push(...parallel);
        }

        if (serialGroup.length) {
          for (const tool of serialGroup) {
            // Stop pressed mid-iteration — don't execute the remaining tools (a write
            // tool would still hit disk after the user asked everything to halt).
            if (this.abortController.signal.aborted) break;
            const callId = this.generateId();
            postToolCall(tool.name, tool.args, callId);

            // Pre-call: check whether the file exists so we can label it 'created' vs 'modified'.
            let _fileIsNew = false;
            if (WRITE_TOOLS.has(tool.name) && tool.args?.path) {
              try { await vscode.workspace.fs.stat(vscode.Uri.file(this.resolveWorkspacePath(tool.args.path))); }
              catch { _fileIsNew = true; }
            }

            let result = await this.executeTool(tool);

            // Multimodal tool results (browser_screenshot): a tool may return
            // { __image, text } instead of a string. Pull the image aside so the
            // rest of the pipeline sees only the text, then feed the image to the
            // model as a vision message right after the tool result (below). Every
            // provider path in llm.js already converts an image_url content array.
            let imageForModel = null;
            let imageToModel = true;
            if (result && typeof result === 'object' && result.__image) {
              imageForModel = result.__image;
              result = String(result.text || '[image captured]');
              // A model that cannot take images is not sent one: Ollama answers
              // that with HTTP 400, and the whole turn failed at the first
              // screenshot of a playthrough. It works from the measured checks
              // that came with the screenshot instead; the user still sees it.
              if (!this._modelSeesImages(lastUsedModel)) {
                imageToModel = false;
                // Keep the screenshot reachable by a vision specialist.
                if (imageForModel?.data) {
                  this._session.latestScreenshot = `data:${imageForModel.mediaType};base64,${imageForModel.data}`;
                }
                result += `\n\n[${lastUsedModel} cannot see images, so the screenshot itself was not sent to you. Work from the automated checks above, browser_snapshot for what is on the page, and browser_evaluate to measure anything else.${this._visionConsultHint()}]`;
              }
            }

            // A tool whose result must read differently in the chat than for the
            // model returns { __display, text }: an ask_user answer holding a
            // secret (a password, an API key) gives the model the value, while
            // the chat - and the saved chat file - shows it masked.
            let displayResult = null;
            if (result && typeof result === 'object' && typeof result.__display === 'string') {
              displayResult = result.__display;
              result = String(result.text || '');
            }

            // Track non-command failures the same way. An "Error:"-prefixed
            // result is the convention every tool here returns for a refusal or
            // a bad argument; anything else counts as progress and clears the
            // record, so an intermittent failure never accumulates into a block.
            // A write the user rejected counts too: the identical edit, proposed
            // again, is a question they have already answered.
            if (!COMMAND_TOOLS.has(tool.name)) {
              const key = tool.name + ':' + JSON.stringify(tool.args || {}).slice(0, 400);
              if (typeof result === 'string' && /^(\[Refused|Error:|Rejected\b)/.test(result)) {
                const prior = failedTools.get(key);
                failedTools.set(key, { count: (prior?.count || 0) + 1, error: result });
              } else {
                failedTools.delete(key);
              }
            }

            // Track command failures so we can block infinite retry loops.
            if (COMMAND_TOOLS.has(tool.name)) {
              const cmdKey = tool.name + ':' + (tool.args?.command || tool.args?.filter || '');
              if (typeof result === 'string' && /^Exit code: [^0\n]/.test(result)) {
                const n = (failedCommands.get(cmdKey) || 0) + 1;
                failedCommands.set(cmdKey, n);
                // A "not found"-shaped failure is a missing/PATH problem, not a code
                // bug — point at that specifically instead of the generic "diagnose
                // and fix the code" nudge, which doesn't apply here. And under a
                // container sandbox, an image the runtime could not PULL or resolve
                // (DNS) is a networking problem in the sandbox, not the project — the
                // loudest confusing case for docker/wsl, so it gets its own nudge
                // rather than sending the model to edit code that is not broken.
                const notFound = /is not recognized as an internal or external command|command not found|No such file or directory.*(?:PATH|command)/i.test(result);
                const containerSandbox = ['docker', 'wsl'].includes(vscode.workspace.getConfiguration('navy').get('sandboxMode', 'off'));
                const pullFail = containerSandbox && looksLikeContainerPullError(result);
                result += pullFail
                  ? '\n\n[SYSTEM: This ran under container sandboxing (navy.sandboxMode) and could not PULL or reach its image — a networking/DNS problem in the sandbox, NOT a code bug and not fixable by editing the project. The container could not resolve the image registry. Tell the user to pre-pull the image while online (e.g. "wslc pull <image>" or "docker pull <image>") so run time needs no pull, or to fix DNS in their WSL/Docker network (a broken resolver such as 0.0.0.0:53 is the usual cause). Do NOT retry until they have.]'
                  : notFound
                  ? `\n\n[SYSTEM: This command failed because the program isn't installed or isn't on PATH — this is NOT a code bug. Verify with "${this._resolveShell().probe}" before trying again, and use an alternative if it's genuinely unavailable.]`
                  : '\n\n[SYSTEM: This command failed. Do NOT run it again without first diagnosing the error and fixing the code. Analyze the output above, find the root cause, apply a fix, then retry.]';
              } else if (typeof result === 'string' && result.startsWith('Exit code: 0')) {
                failedCommands.delete(cmdKey);
              }
              // The latest check, for the finish gate below, and how many fixes in
              // a row have left the same check failing.
              const exitCode = (String(result).match(/^Exit code: (\d+)/) || [])[1];
              if (exitCode !== undefined) {
                const exit = parseInt(exitCode, 10);
                lastCheck = { cmd: tool.args?.command || tool.args?.filter || tool.name, exit, editedSince: false };
                // The run that decides a /goal --check. Its output tail goes back
                // to the model as the reason, without the notes Navy appended.
                if (goal?.check && commandMatchesCheck(tool.args?.command, goal.check)) {
                  goalCheckRun = { exit, editedSince: false, tail: String(result).split('\n\n[SYSTEM:')[0].slice(-800).trim() };
                  goalCheckDeclines = 0;
                }
                if (exit === 0) {
                  checkHistory.delete(cmdKey);
                  this._notePlanEvidence('pass');
                } else {
                  const h = checkHistory.get(cmdKey) || { fails: 0, editedSince: true };
                  if (h.editedSince) h.fails++;
                  h.editedSince = false;
                  checkHistory.set(cmdKey, h);
                  // The first failure is the reproduction; each one after an
                  // edit is a fix that did not work. Two of those in a row is
                  // the point at which another patch on the same guess is the
                  // pattern behind "it keeps editing and nothing gets fixed".
                  if (h.fails >= 3 && h.fails % 2 === 1) {
                    stuckReason = stuckReason || `${h.fails - 1} fixes in a row left \`${tool.args?.command || tool.args?.filter || tool.name}\` failing`;
                    result += `\n\n[SYSTEM: ${h.fails - 1} fixes in a row have left this check failing. Stop patching. `
                      + 'Read this output again for what it says that you did not expect, write down the cause you now believe and why the earlier fixes missed it, '
                      + 'and undo any change that did not help. Replace your plan with update_plan so its steps follow that cause, not the guess it was written on. '
                      + 'Only then make one change, aimed at that cause.]';
                  }
                }
              }
              // Record for the change-report footer (and, capped, for the turn ledger).
              const exitMatch = String(result).match(/^Exit code: (\d+)/);
              if (exitMatch && taskChanges.commands.length < 8) {
                taskChanges.commands.push({ cmd: tool.args?.command || tool.args?.filter || '', exit: parseInt(exitMatch[1]) });
              }
              // The evidence a /goal check and a compaction record stand on keeps
              // the LATEST commands: the footer's list above keeps the first
              // eight, and on a long turn the run that matters comes last.
              if (exitMatch) {
                // With the end of what it printed: the /goal verifier judges what
                // a run showed, not only that it ran.
                const out = outputTail(result);
                evidenceCommands.push({ cmd: tool.args?.command || tool.args?.filter || '', exit: parseInt(exitMatch[1]), ...(out ? { out } : {}) });
                if (evidenceCommands.length > EVIDENCE_COMMANDS_MAX) evidenceCommands.shift();
                evidenceCommandCount++;
              }
            }
            // Anything that may have changed the workspace — a write, a delete, a
            // rename, or a command (which can edit files with no write tool at
            // all) — makes what was read before it stale.
            const resultText = typeof result === 'string' ? result : '';
            const changedFiles = (WRITE_TOOLS.has(tool.name) && resultText.startsWith('Applied to'))
              || (tool.name === 'delete_file' && resultText.startsWith('Deleted'))
              || ((tool.name === 'rename_file' || tool.name === 'rename_symbol') && resultText.startsWith('Renamed'));
            if (COMMAND_TOOLS.has(tool.name) || changedFiles) forgetReadsAfterChange();
            // What a plan's verify step can stand on: the parser accepting the
            // file, or looking at the result in the browser. (A passing
            // command is noted with the exit code above.)
            if ((tool.name === 'check_syntax' && resultText.startsWith('VALID'))
              || (/^browser_(?:screenshot|snapshot|console)$/.test(tool.name) && resultText && !/^Error\b/.test(resultText))) {
              this._notePlanEvidence('pass');
            }
            if (changedFiles) {
              this._notePlanEvidence('edit');
              // A change to the code is exactly what makes re-running a failed
              // check worth doing. The repeat-failure block used to survive
              // edits: fail, fix, fail, fix, and the third run of the test was
              // refused - so from the second failed fix on, the model could
              // not see whether anything it did worked, and patched blind.
              failedCommands.clear();
              for (const h of checkHistory.values()) h.editedSince = true;
              if (lastCheck) lastCheck.editedSince = true;
              if (goalCheckRun) goalCheckRun.editedSince = true;
            }
            if (WRITE_TOOLS.has(tool.name) && /^(?:Rejected|Edit cancelled)\b/.test(resultText)) {
              taskChanges.rejected.push(tool.args?.path || '');
            }
            // You declined the goal's own check command. The goal check that
            // follows must not answer "run it" - the thing just refused.
            if (goal?.check && COMMAND_TOOLS.has(tool.name) && /^Command rejected by user/.test(resultText)
                && commandMatchesCheck(tool.args?.command, goal.check)) {
              goalCheckDeclines++;
            }
            // Record successful file writes + auto-verify with fresh diagnostics.
            if (WRITE_TOOLS.has(tool.name) && typeof result === 'string' && result.startsWith('Applied to')) {
              const p = tool.args?.path || '';
              if (p) {
                taskChanges.touched.set(p, _fileIsNew ? 'created' : 'modified');
                const editCount = (fileEditCounts.get(p) || 0) + 1;
                fileEditCounts.set(p, editCount);
                if (editCount < FILE_EDIT_SOFT_CAP) {
                  // Normal case: fresh diagnostics help the model verify its own edit.
                  result += await this._diagnosticsAfterWrite(p);
                } else if (editCount === FILE_EDIT_SOFT_CAP) {
                  stuckReason = stuckReason || `${path.basename(p)} edited ${editCount} times without settling`;
                  // Stop feeding diagnostics from here — if the model has edited this
                  // file 5 times already, more of the same feedback is very likely
                  // what's DRIVING the loop rather than helping end it.
                  // Rethink, not wrap up. This used to say "make ONE decisive
                  // final edit, then call finish()" - pushing a model that had
                  // not found the cause to stop looking for it and report.
                  result += `\n\n[SYSTEM: You have edited ${p} ${editCount} times this turn, which usually means the edits are aimed at a symptom. Before editing it again: re-read the file as it is now and the latest error, state the cause in one sentence, replace your plan with update_plan if that cause is not the one it was written for, and check that your next change addresses that cause rather than adding another patch. If you cannot find it, say so plainly instead of continuing to edit. Diagnostics will not be shown for further edits to this file this turn - run the project's own check to verify instead.]`;
                }
                // editCount > SOFT_CAP: no diagnostics, no repeated nudge — silence
                // itself discourages continuing, and the hard cap above is the backstop.
                // Whether the file parses is still tracked past that point: a turn
                // must not report with a file its own check says it broke.
                const resolved = this.resolveWorkspacePath(p);
                const verdict = editCount < FILE_EDIT_SOFT_CAP ? String(result)
                  : await this._syntaxVerdictAfterWrite(resolved).catch(() => '');
                if (/POST-EDIT SYNTAX CHECK FAILED/.test(verdict)) brokenFiles.set(resolved, path.basename(p));
                else brokenFiles.delete(resolved);
              }
            }
            if (tool.name === 'delete_file' && typeof result === 'string' && result.startsWith('Deleted')) {
              brokenFiles.delete(this.resolveWorkspacePath(tool.args?.path || ''));
              taskChanges.deleted.push(tool.args?.path || '');
            }
            if (tool.name === 'rename_file' && typeof result === 'string' && result.startsWith('Renamed')) {
              if (tool.args?.to) taskChanges.touched.set(tool.args.to, 'renamed');
            }
            if (tool.name === 'rename_symbol' && typeof result === 'string' && result.startsWith('Renamed')) {
              taskChanges.touched.set(tool.args?.name || 'symbol', 'renamed');
            }
            // A delegate_task sub-agent's changes are this turn's changes: the
            // change report, a /goal check and the "Changed:" claim check all
            // see what it did, exactly as if this turn had made the calls.
            if (tool.name === 'delegate_task' && this._session._lastTaskAgentRecord) {
              const sub = this._session._lastTaskAgentRecord;
              this._session._lastTaskAgentRecord = null;
              for (const [p, kind] of sub.touched) taskChanges.touched.set(p, kind === 'renamed' ? 'renamed' : 'modified');
              for (const p of sub.deleted) taskChanges.deleted.push(p);
              for (const c of sub.commands) {
                if (c.exit == null) continue;
                evidenceCommands.push({ cmd: c.cmd, exit: c.exit });
                if (evidenceCommands.length > EVIDENCE_COMMANDS_MAX) evidenceCommands.shift();
                evidenceCommandCount++;
              }
              if (sub.touched.length) forgetReadsAfterChange();
            }

            postToolResult(tool.name, tool.args, displayResult ?? result, callId);
            // The model is not the only one who should see the picture. Awaited,
            // and after the tool's own card, so the thumbnail lands under the
            // tool that took it and is recorded while this turn is still open.
            if (imageForModel) await this._showToolImage(tool.name, imageForModel, callId);
            toolResults.push(makeToolResult(tool, result));
            // The captured image rides as its own vision user message, collected
            // separately and appended AFTER every tool result (see below). It must
            // not be spliced between them: OpenAI requires each tool_call to be
            // answered by an unbroken run of tool messages, and Anthropic's
            // converter folds later tool results into whichever user block is
            // open — which would leave tool_result blocks sitting after the image
            // instead of at the start of the turn, where that API wants them.
            if (imageForModel && imageToModel) {
              imageMessages.push({ role: 'user', content: [
                { type: 'text', text: imageForModel.caption || `[Screenshot from ${tool.name} — analyze it for visual bugs: layout, overlap, cut-off or overflowing text, contrast, broken images, and anything a human tester would notice.]` },
                { type: 'image_url', image_url: { url: `data:${imageForModel.mediaType};base64,${imageForModel.data}` } },
              ] });
            }
          }
        }

        // Straight read-only iterations. On a request to change something, a
        // run of them is usually a model circling instead of acting, so it gets
        // a hard push. On a question or a review, reading IS the work: the old
        // "MUST take action — apply_edit, write_file…" after three rounds pushed
        // an explanation toward edits nobody asked for, or cut it short. Those
        // get a later, softer reminder to answer once they can.
        const readOnlyLimit = promptRequestsFileAction ? 4 : 8;
        if (consecutiveReadOnlyIters >= readOnlyLimit && toolResults.length > 0) {
          const nudge = promptRequestsFileAction
            ? `\n\n[SYSTEM: ${consecutiveReadOnlyIters} consecutive iterations with only reads and no changes. You very likely have enough context. Make the change now — apply_edit, write_file or run_command — or, if something is genuinely blocking you, say what it is and stop. Do not keep reading.]`
            : `\n\n[SYSTEM: ${consecutiveReadOnlyIters} consecutive iterations of reading. If you can answer accurately now, write the answer. Read further only for something specific you still need.]`;
          const last = toolResults[toolResults.length - 1];
          last.content = String(last.content) + nudge;
        }

        // A plan the model set and then stopped looking at is the drift the plan
        // exists to prevent. update_plan's result shows the plan each time it
        // changes; after a stretch without one, it is re-stated at the end of
        // this round's results. Appended to a message rather than kept in the
        // system prompt, so the prompt cache survives it.
        if (toolCalls.some(t => t.name === 'update_plan')) {
          itersSincePlanShown = 0;
        } else if (this._session.plan?.length && ++itersSincePlanShown >= PLAN_RESTATE_EVERY && toolResults.length) {
          itersSincePlanShown = 0;
          const last = toolResults[toolResults.length - 1];
          last.content = String(last.content) + this._planForPrompt();
        }

        for (const tr of toolResults) {
          messages.push(tr);
        }
        // Screenshots go in after the whole run of tool results, so every
        // tool_call is answered before any user content interrupts the sequence.
        if (imageMessages.length) {
          for (const im of imageMessages) messages.push(im);
          // A playthrough can run dozens of iterations, and every past screenshot
          // would otherwise be re-uploaded on each one — megabytes per request.
          // Only the most recent few are worth carrying: the model's own written
          // observations survive in the transcript, and it can always take a fresh
          // screenshot of a screen it wants to look at again.
          this._pruneOldScreenshots(messages);
        }
      }

      persistTurn();

      // Only auto-apply code fences in pure-chat mode (no tool use), to prevent double-applies.
      if (!usedTools) {
        const codeEdits = extractCodeEdits(this.lastReply);
        for (const edit of codeEdits) {
          await this.applyCode(edit.code, edit.path);
        }
      }
      // A code block applied just now drew its diff card after the turn was
      // saved; the saved turn carries it all the same.
      if (persistedTurn && cardLog.length && !persistedTurn.cards) persistedTurn.cards = cardLog;
    } catch (error) {
      if (error.name === 'AbortError') {
        this.view?.webview.postMessage({ type: 'aborted' });
        // A stopped turn keeps what it drew - see persistTurn.
        try { persistTurn?.(); } catch (e) { this.log?.('saving the stopped turn failed: ' + e.message); }
      } else {
        const p = vscode.workspace.getConfiguration('navy').get('provider', 'ollama');
        const providerLabel = providerDisplayName(p);
        // Classified + redacted: plain-language cause, concrete next steps, no account ids.
        this.log?.('provider error: ' + error.message);
        const shown = formatProviderError(providerLabel, error.message);
        turnError = shown;
        // Judged on the RAW message, not the formatted one - see
        // isTransientProviderError. A 403/forbidden, a bad key, no quota: not
        // transient, so a goal pauses at once instead of retrying three times.
        turnErrorTransient = isTransientProviderError(error.message);
        this.view?.webview.postMessage({ type: 'error', message: shown });
        // So does one that failed after drawing something, with the error it
        // ended on. One that failed before drawing anything is not saved.
        try { persistTurn?.({ error: shown }); } catch (e) { this.log?.('saving the failed turn failed: ' + e.message); }
        // The turn made real progress before failing — offer a one-click resume.
        // Not for a goal, which resumes itself (_goalAfterTurn).
        if (usedTools && !goalActive()) this.view?.webview.postMessage({ type: 'errorContinue' });
      }
    } finally {
      // Read before the controller is dropped below.
      const turnAborted = Boolean(this.abortController?.signal.aborted);
      endTurnCards(turnSession);
      clearInterval(this._heartbeat);
      this._heartbeat = undefined;
      clearTimeout(this._watchdog);
      this._watchdog = undefined;
      this.abortController = undefined;
      this.isBusy = false;
      this._sendSessionList(); // tab strip's busy spinner reflects this session's turn ending
      if (this.statusBarItem) this.statusBarItem.text = '☸ Navy';
      this.view?.webview.postMessage({ type: 'done' });
      if (goal && turnSession.goalTurn === goal) turnSession.goalTurn = null;
      // A goal turn that ended without its goal met: a Stop pauses it, a
      // provider failure or a timeout resumes it on its own. Before the save,
      // so the goal's state is what gets written.
      if (goal) {
        // This turn's spend and record join the goal's, whatever ended it.
        try {
          if (goalSpent) goal.tokensUsed = goalSpent();
          if (goalTurnRecord) mergeGoalLedger(goal, goalTurnRecord());
        } catch (e) { this.log?.('goal ledger update failed: ' + e.message); }
        try {
          this._goalAfterTurn(goal, {
            stopped: turnAborted,
            timedOut: turnAborted && turnSession.abortReason === 'timeout',
            error: turnError,
            transient: turnErrorTransient,
            steps: goalSteps(),
          });
        } catch (e) { this.log?.('goal follow-up failed: ' + e.message); }
      }
      // Persist the session after every turn — wrapped so a write failure never
      // prevents 'done' from being sent or the queue from draining.
      try { await this.saveProjectSession(); } catch (e) { this.log?.('session save failed: ' + e.message); }

      // Drain the message queue — process the next queued message if any.
      if (this.messageQueue.length > 0) {
        const next = this.messageQueue.shift();
        // `id` names the prompt that is STARTING, so the webview can retire
        // exactly that bubble's Cancel button. Once a prompt is out of the
        // queue there is nothing left to cancel — Stop is the control from
        // here on, and a button that silently stopped working would be worse
        // than no button.
        this.view?.webview.postMessage({ type: 'queueDrained', id: next.queueId || '', remaining: this.messageQueue.length });
        // Fire-and-forget, so it MUST carry its own catch: an unhandled
        // rejection out of the turn loop can take down the extension host,
        // which surfaces to the user as Navy simply dying mid-task.
        setImmediate(() => {
          // Carries its queueId back in. This runs a tick later, so another turn
          // can have started in between (the user sends again in that window) —
          // askNavy then puts this prompt BACK in the queue, and without its own
          // id it would be re-queued as an anonymous entry: no Cancel button on a
          // bubble that is genuinely waiting again, and nothing for Stop to name.
          this.askNavy(next.prompt, next.includeContext, next.selectedModel, next.attachedFiles, next.images || [], next.queueId || '', next.opts || {})
            .catch(e => this._reportTurnFailure(e, 'queued message'));
        });
      }
    }
  }

  // Short human-readable label for a read-type tool call, for the turn ledger
  // (see _historyLedger) — never shown in the chat UI, just fed back to the
  // model so it knows what a PAST turn actually looked at, not just what that
  // turn's reply claimed.
  _describeReadCall(tool) {
    const a = tool.args || {};
    switch (tool.name) {
      case 'read_file': return a.path ? (a.start != null ? `read_file(${a.path}:${a.start}-${a.end ?? '?'})` : 'read_file(' + a.path + ')') : '';
      case 'git': return 'git(' + (a.action || '?') + (a.path ? ' ' + a.path : '') + ')';
      case 'read_lines': return a.path ? `read_lines(${a.path}:${a.start ?? '?'}-${a.end ?? '?'})` : '';
      case 'list_files': return 'list_files(' + (a.path || '.') + ')';
      case 'search_files': return a.query ? `search_files("${a.query.slice(0, 40)}")` : '';
      case 'search_codebase': return a.query ? `search_codebase("${a.query.slice(0, 40)}")` : '';
      case 'find_relevant_files': return a.query ? `find_relevant_files("${a.query.slice(0, 40)}")` : '';
      case 'search_docs': return a.query ? `search_docs("${a.query.slice(0, 40)}")` : '';
      case 'activate_skill': return a.name ? `activate_skill(${a.name}${a.file ? ':' + a.file : ''})` : '';
      case 'web_search': return a.query ? `web_search("${a.query.slice(0, 40)}")` : '';
      case 'find_symbol': return a.name ? 'find_symbol(' + a.name + ')' : '';
      case 'find_references': return a.name ? 'find_references(' + a.name + ')' : '';
      case 'git_blame': return a.path ? 'git_blame(' + a.path + ')' : '';
      case 'git_status': return 'git_status()';
      case 'git_diff': return 'git_diff()';
      case 'git_log': return 'git_log()';
      default: return tool.name + '()';
    }
  }

  // Renders a past turn's tool activity (see the taskChanges tracker in
  // _askNavyTurn / the `meta` attached to each persisted assistant message)
  // as a short, model-facing note — NEVER shown in the chat UI (main.js only
  // reads meta.files/deleted/commands for its own display, and ignores
  // reads/commandLog entirely). Without this, replaying history for a new
  // turn only carries each past turn's final reply TEXT (see the "for (const
  // item of this.messages)" loop in askNavy) — so the model has no way to
  // know it already read a file or ran a command two turns ago unless it
  // happened to mention that in prose, and routinely re-did work it had
  // already done. This gives it a compact, verifiable record instead.
  // Every past turn's real tool activity, numbered, as ONE block for the
  // system prompt. Built from the same per-turn meta the tests pin, and
  // deliberately placed outside the conversation itself: as an assistant-role
  // suffix this record taught the model to end its replies with a bracketed
  // activity list of its own — invented, since it was writing prose rather
  // than reading a tool result — which is how a turn that changed nothing
  // still claimed to have written files.
  _historyLedger() {
    const lines = [];
    let turn = 0;
    for (const item of this.messages) {
      if (item.role !== 'assistant') continue;
      turn++;
      const parts = this._turnLedgerParts(item.meta);
      if (parts) lines.push('- Turn ' + turn + ': ' + parts);
    }
    return lines.join('\n');
  }

  // The bare description of one turn's tool activity: "read a.js; wrote b.js".
  // Shared by _historyLedger, which is the only consumer — it exists as its own
  // function because the per-turn shape is what the tests pin and what any
  // future per-turn use would want.
  _turnLedgerParts(meta) {
    if (!meta) return '';
    const parts = [];
    if (meta.reads?.length) parts.push('read ' + meta.reads.join(', '));
    if (meta.files?.length) parts.push('wrote ' + meta.files.join(', '));
    if (meta.deleted?.length) parts.push('deleted ' + meta.deleted.join(', '));
    if (meta.commandLog?.length) {
      parts.push('ran ' + meta.commandLog.map(c => '"' + c.cmd + '"' + (c.exit === 0 ? ' (exit 0)' : ' (exit ' + c.exit + ')')).join(', '));
    }
    return parts.join('; ');
  }

  // Sums token usage (and estimated cost) across every PERSISTED turn of the
  // active chat — not a separately-maintained running counter, so it's
  // automatically correct after Clear (this.messages is empty → 0), after
  // restoring an old chat (recomputed straight from its saved meta.tokens),
  // and after switching tabs (each session's own messages, never mixed with
  // a sibling's). Cost is computed PER TURN using that turn's OWN provider
  // and model (meta.provider/meta.model) — a session can span a provider or
  // model switch, and pricing an earlier turn at whatever's CURRENTLY
  // configured would silently misreport it (e.g. an old paid-API turn
  // reading as free just because you've since switched to local Ollama).
  // costKnown is false whenever at least one priced turn's model isn't in
  // MODEL_PRICING, so the caller can show "≈$X+" instead of a number that
  // looks exact but is actually missing part of the total.
  _sessionUsage() {
    let prompt = 0, completion = 0, cost = 0, costKnown = true;
    for (const m of this.messages) {
      const t = m.meta?.tokens;
      if (!t) continue;
      prompt += t.prompt || 0;
      completion += t.completion || 0;
      const c = estimateCost(m.meta.provider, m.meta.model, t.prompt || 0, t.completion || 0, this._modelPricingOverrides(), this._livePrice(m.meta.provider, m.meta.model));
      if (c === null) costKnown = false; else cost += c;
    }
    return { prompt, completion, cost, costKnown };
  }

  // What one character of THIS conversation actually costs in tokens.
  //
  // CHARS_PER_TOKEN is 4 — the English-prose figure. Code tokenizes nearer
  // 3–3.5, CJK far lower, base64 and minified JS lower still, so a fixed 4
  // over-states how much text fits and CONTEXT_FILL has been quietly absorbing
  // the error for every language that is not English prose.
  //
  // The provider already tells us the true prompt-token count on every call.
  // The trap is that it counts things the message array does not contain — the
  // tool schemas (~36 of them), and whatever the provider adds itself — so
  // dividing total chars by total tokens measures that fixed overhead as much
  // as it measures the text.
  //
  // Taking the DELTA between two consecutive calls in the same turn cancels the
  // overhead exactly: the schemas and the system prompt are byte-identical
  // between iterations, so whatever grew is only the conversation.
  //
  //     chars-per-token ≈ (chars[i+1] - chars[i]) / (tokens[i+1] - tokens[i])
  //
  // Samples that cannot mean anything are dropped rather than smoothed: a
  // shrinking prompt (compaction just ran), a non-positive token delta, or a
  // change too small to survive integer rounding. Prompt caching does not
  // distort this — a cache hit changes what is BILLED, not what is counted.
  _observeTokenRatio(chars, promptTokens) {
    const prev = this._cptSample;
    this._cptSample = { chars, promptTokens };
    if (!prev) return;
    const dChars = chars - prev.chars;
    const dTokens = promptTokens - prev.promptTokens;
    if (dChars < CPT_MIN_DELTA_CHARS || dTokens <= 0) return;
    const observed = dChars / dTokens;
    if (!Number.isFinite(observed)) return;
    const clamped = Math.min(Math.max(observed, CHARS_PER_TOKEN_MIN), CHARS_PER_TOKEN_MAX);
    const current = this.charsPerToken || CHARS_PER_TOKEN;
    this.charsPerToken = current + (clamped - current) * CPT_SMOOTHING;
  }

  // The ratio the budget is currently derived from — the learned one once this
  // conversation has produced a usable sample, the English-prose default until
  // then, so a first turn behaves exactly as it always did.
  // What `dropped` becomes in the digest: a model-written summary when the
  // provider answers, the mechanical one-line-per-message digest when it does
  // not. Shared by the automatic trigger in _askNavyTurn and the Compact button,
  // so the two can never condense differently. Changes nothing by itself - the
  // caller decides whether to apply it (see _appendToDigest).
  async _digestFor(host, model, dropped) {
    // Mechanical digest — always available, zero latency, used as the fallback.
    const lines = dropped.map(m => {
      // What was typed, not a seeded brief - which would otherwise be written
      // into the digest, and so into the system prompt of every later turn.
      const head = shownText(m).replace(/\s+/g, ' ').slice(0, 120);
      if (!head) return '';
      if (m.role === 'user') return '- User: ' + head;
      const files = m.meta?.files?.length ? ` [changed: ${m.meta.files.join(', ')}]` : '';
      const reads = m.meta?.reads?.length ? ` [read: ${m.meta.reads.join(', ')}]` : '';
      return '- Navy: ' + head + files + reads;
    }).filter(Boolean);
    let digestAddition = lines.join('\n');
    // Preferred: let the model write a REAL summary of what's being forgotten
    // (decisions, files changed, unresolved threads) — the way Claude Code
    // compacts. Rare (once per ~20 turns), so the extra call is acceptable;
    // any failure falls back to the mechanical digest above.
    try {
      this.view?.webview.postMessage({ type: 'statusText', text: 'Condensing history…' });
      const excerpt = dropped
        .map(m => (m.role === 'user' ? 'User: ' : 'Navy: ') + shownText(m).slice(0, 600))
        .join('\n').slice(0, 12000);
      const summary = await this._completeOnce(host, model, [
        { role: 'system', content: 'You compress coding-assistant conversation history. Summarize the excerpt into at most 10 terse bullet lines covering: decisions made, files created/changed and why, problems found and their status (fixed/open), and user preferences. No preamble — output only the bullets.' },
        { role: 'user', content: excerpt },
      ]);
      if (summary && summary.trim().length > 40) digestAddition = summary.trim();
    } catch (e) { this.log?.('history summarization failed (using mechanical digest): ' + e.message); }
    return digestAddition;
  }

  // Folds one condensation into sessionDigest, keeping it under its cap.
  _appendToDigest(digestAddition) {
    this.sessionDigest = ((this.sessionDigest || '') + '\n' + digestAddition).trim();
    if (this.sessionDigest.length > 6000) {
      this.sessionDigest = '…\n' + this.sessionDigest.slice(-6000);
    }
  }

  // The Compact button. Folds everything but the most recent exchanges into the
  // session digest on demand - the condensation _askNavyTurn already runs by
  // itself once history outgrows the window, offered earlier for anyone watching
  // the context bar fill who would rather choose the moment than have it chosen.
  compactContext() {
    // Pinned to the chat it started in. The summary call takes seconds, and
    // outside a sessionContext `this.messages` follows whichever tab is showing:
    // switching tabs mid-call would otherwise compact the wrong conversation.
    const id = this._session.id;
    return sessionContext.run(id, () => this._compactContextIn(id));
  }

  async _compactContextIn(id) {
    const post = (m) => this.view?.webview.postMessage(m);
    // forSession rides on every result: the webview always resets the button,
    // but only draws the notice in the chat that was actually compacted.
    const fail = (reason) => { post({ type: 'compactResult', ok: false, reason, forSession: id }); return null; };
    if (this.isBusy) return fail('Navy is working — compact once the current turn has finished.');

    // Cut on a USER message, walking back from where the keep window starts, so
    // what remains opens with a question and its answers rather than a reply to
    // something no longer there - which is also what providers that insist the
    // conversation begins with the user's turn require.
    const all = this.messages;
    let cut = all.length - COMPACT_KEEP_MESSAGES;
    while (cut > 0 && all[cut]?.role !== 'user') cut--;
    if (cut <= 0) return fail('Nothing to compact yet — the conversation is still short.');

    const dropped = all.slice(0, cut);
    // Ask first. The condensed messages are gone from the saved chat afterwards -
    // rewind cannot reach past a compaction - so this is the last point at which
    // keeping the full text is still possible. Export is offered right here,
    // where that choice matters, rather than in a warning read after the fact.
    const kept = all.length - cut;
    const detail = `The ${cut} earliest message${cut === 1 ? '' : 's'} will be replaced by a summary that Navy keeps working from. `
      + 'They cannot be brought back afterwards: rewind cannot reach past a compaction. '
      + `The last ${kept} message${kept === 1 ? '' : 's'} stay exactly as they are.\n\n`
      + 'Export the conversation first if you might want the full text later.';
    const choice = await vscode.window.showWarningMessage(
      'Compact this conversation?', { modal: true, detail }, 'Compact', 'Export first, then compact');
    if (!choice) {
      // Cancelled: free the button and say nothing - a cancel needs no explanation.
      post({ type: 'compactResult', ok: false, cancelled: true, forSession: id });
      return null;
    }
    // The export is built from this chat's saved messages (see _exportMarkdown),
    // so it holds everything about to be condensed, not just what is on screen.
    // A cancelled save means the full text was not kept, so nothing is condensed.
    if (choice === 'Export first, then compact' && !(await this.exportConversation())) {
      return fail('Not compacted — the export was cancelled, so the full conversation is still here.');
    }
    const config = vscode.workspace.getConfiguration('navy');
    const host = config.get('host', 'http://localhost:11434').replace(/\/$/, '');
    const model = this.currentModel || config.get('model', '');
    const digestBefore = (this.sessionDigest || '').length;

    const digestAddition = await this._digestFor(host, model, dropped);
    post({ type: 'statusText', text: '' });

    // The summary call ran with nothing locked. If the conversation moved under
    // it - cleared, rewound, a turn that condensed on its own - the messages it
    // summarized may no longer be the front of the chat. Checked by identity, not
    // count, and nothing changes if it fails: folding in a summary of messages
    // other than the ones being removed would be worse than not compacting.
    // Messages ADDED meanwhile are fine; they sit after the cut and are kept.
    const now = this.messages;
    if (now.length < cut || !dropped.every((m, i) => now[i] === m)) {
      return fail('The conversation changed while compacting — nothing was condensed.');
    }
    this._appendToDigest(digestAddition);
    this.messages = now.slice(cut);
    await this.saveProjectSession();

    // Re-render from what is left, exactly as a rewind does: the rewind buttons
    // on screen are indexes into this.messages, so leaving the condensed turns up
    // would point every one above the cut at the wrong message. Only for the tab
    // being shown - a compaction that finished after the user switched away must
    // not repaint the chat they switched to.
    const visible = this.activeSessionId === id;
    if (visible) post({ type: 'restore', messages: this._messagesForPanel(), digest: this.sessionDigest || '' });
    this._sendSessionList();

    // The bar only learns the real figure from the next model call. Until then an
    // estimate beats a bar still showing the pre-compact number: take off what
    // was removed, add back what the digest grew by, and say it is an estimate.
    const lastUsed = this._session.lastContextUsed;
    let usage = null;
    if (lastUsed && this.modelContextLength) {
      const cpt = this._charsPerToken();
      const removed = dropped.reduce((n, m) => n + (m.text || '').length, 0);
      const grew = (this.sessionDigest || '').length - digestBefore;
      usage = { used: Math.max(0, Math.round(lastUsed - removed / cpt + grew / cpt)), max: this.modelContextLength };
      this._session.lastContextUsed = usage.used;
    }
    post({ type: 'compactResult', ok: true, condensed: dropped.length, kept: this.messages.length, summary: digestAddition, forSession: id });
    if (usage && visible) post({ type: 'contextUsage', used: usage.used, max: usage.max, estimated: true });
    return { condensed: dropped.length, kept: this.messages.length };
  }

  _charsPerToken() {
    return this.charsPerToken || CHARS_PER_TOKEN;
  }

  // Keep at most `keep` playthrough screenshots live in a turn's messages.
  //
  // Unlike _compactMessages, which only acts once the whole conversation is over
  // the char cap, this runs every time a new screenshot arrives: a base64 PNG is
  // ~100-300KB, it is re-sent on EVERY subsequent iteration, and a playthrough
  // takes many. Waiting for the cap would mean uploading megabytes per request
  // for most of the run. Only screenshots Navy itself captured are touched —
  // matched on the marker text browser_screenshot attaches — so a user's own
  // pasted image is never pruned by this. Older ones keep their text and lose
  // only the image, exactly as the compactor does.
  _pruneOldScreenshots(messages, keep = 2) {
    const isShot = (m) => m.role === 'user' && Array.isArray(m.content)
      && m.content.some(p => p.type === 'image_url')
      && m.content.some(p => p.type === 'text' && typeof p.text === 'string' && p.text.startsWith('[Screenshot from'));
    const idxs = [];
    messages.forEach((m, i) => { if (isShot(m)) idxs.push(i); });
    for (const i of idxs.slice(0, Math.max(0, idxs.length - keep))) {
      const m = messages[i];
      const text = m.content.filter(p => p.type === 'text').map(p => p.text).join('\n');
      m.content = text + '\n[Earlier screenshot dropped from context to save bandwidth — take a fresh one if you need to look at that screen again.]';
    }
  }

  // Returns whether it was over the cap and pruned (the caller then forgets
  // what was read, since the model no longer has it).
  // Mid-turn context compaction: when the accumulated conversation gets too large,
  // replace the OLDEST tool results with a stub so long agent tasks don't blow the
  // model's context window. Messages are edited in place (never removed) so
  // tool_use/tool_result pairing stays intact for providers that require it.
  _compactMessages(messages) {
    const MAX_CHARS = this._contextCharCaps().compact; // scales with the active model's window
    const KEEP_RECENT = 6;      // never touch the N most recent tool results
    const KEEP_RECENT_ASSISTANT = 3; // ditto for the model's own recent reasoning
    const sizeOf = (m) => typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content || '').length;
    let total = assembledCharSize(messages);
    if (total <= MAX_CHARS) return false;

    // Pasted images dominate the budget (megabytes of base64) — once we're over,
    // strip image blocks from all but the LAST vision message, keeping its text.
    const visionIdxs = messages
      .map((m, i) => Array.isArray(m.content) ? i : -1)
      .filter(i => i !== -1);
    for (const idx of visionIdxs.slice(0, -1)) {
      const m = messages[idx];
      const before = sizeOf(m);
      const texts = m.content.filter(p => p.type === 'text').map(p => p.text);
      m.content = texts.join('\n') + '\n[Image(s) removed from context to stay within the window.]';
      total -= before - sizeOf(m);
    }
    if (total <= MAX_CHARS) return true;

    const toolIdxs = [];
    messages.forEach((m, i) => {
      if (m.role === 'tool') toolIdxs.push(i);
      else if (m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('<tool_result')) toolIdxs.push(i);
    });

    const prunable = toolIdxs.slice(0, Math.max(0, toolIdxs.length - KEEP_RECENT));
    for (const idx of prunable) {
      if (total <= MAX_CHARS) break;
      const m = messages[idx];
      const before = sizeOf(m);
      if (before < 300) continue; // already small — pruning gains nothing
      const note = '[Old tool output pruned to keep the conversation within the context window. Re-run the tool if you need this data again.]';
      m.content = m.role === 'tool' ? note : `<tool_result name="pruned">\n${note}\n</tool_result>`;
      total -= before - sizeOf(m);
    }
    if (total <= MAX_CHARS) return true;

    // Tool output is gone and it still does not fit. What is left is the
    // model's OWN accumulated text: a turn runs for as many model calls as the
    // task needs, and every one of them can leave a paragraph of reasoning
    // behind. Nothing used to bound that — the compactor pruned tool results
    // and then had nothing else it was willing to touch, so a single long turn
    // could walk into the ceiling with no way back.
    //
    // Only the TEXT is trimmed, never tool_calls: those pair with the
    // tool_result messages that follow them, and dropping one strands the
    // other on every provider that validates the pairing.
    //
    // Messages carrying _rawBlocks are skipped deliberately. That field is the
    // verbatim Anthropic thinking/tool_use or Gemini thought/functionCall
    // payload, replayed exactly because those providers require it; trimming
    // .content would not shrink what is actually sent for them, and dropping
    // the blocks to make it shrink risks the signature errors the field exists
    // to prevent. Those providers keep the tool-result pruning above, and
    // prompt caching blunts the rest.
    const assistantIdxs = [];
    messages.forEach((m, i) => { if (m.role === 'assistant' && !m._rawBlocks) assistantIdxs.push(i); });
    const trimmable = assistantIdxs.slice(0, Math.max(0, assistantIdxs.length - KEEP_RECENT_ASSISTANT));
    for (const idx of trimmable) {
      if (total <= MAX_CHARS) break;
      const m = messages[idx];
      if (typeof m.content !== 'string') continue;
      const before = sizeOf(m);
      if (before < 400) continue; // already small — trimming gains nothing
      // Keep the opening sentence or so: it is usually the model stating what
      // it is about to do, which is the part a later step actually refers back
      // to. The rest is working-out that the tool results already record.
      m.content = m.content.slice(0, 200).trimEnd()
        + '\n[…earlier reasoning trimmed to stay within the context window.]';
      total -= before - sizeOf(m);
    }
    return true;
  }

  // Promise-chain mutex: file-mutating tools from the main turn and background
  // tasks (/bg) run concurrently — without this they could interleave writes to
  // the same file. Read tools stay unserialized.
  _withWriteLock(fn) {
    const run = this._writeLock.then(fn, fn);
    this._writeLock = run.catch(() => {});
    return run;
  }

  // Detects a model claiming it completed a file action (created/saved/written/
  // updated/fixed a file, script, function...) in plain text with NO tool call
  // having been made. Weak/local models that can't reliably emit tool calls fall
  // back to normal chat behavior — print code, narrate success — and Navy would
  // otherwise trust that narration verbatim. Pure, so it's directly testable.
  // Deliberately requires a creation/change VERB near a file-ish NOUN (not just
  // the word "done") to avoid false positives on ordinary explanations.
  // Does this reply's structured task report NAME files as changed? Rule 8 in
  // TOOL_PROMPT asks for a `**Changed:**` line listing what the turn touched,
  // and "none" is its documented form for a turn that touched
  // nothing — so anything else on that line is a claim about this turn's work,
  // checkable against what Navy actually observed. Pure + testable.
  // The file-shaped tokens a report listed under 'Changed:'. Used to quote them
  // back when the turn changed nothing, so the correction names what it claimed
  // rather than gesturing at 'your summary'. Deliberately forgiving: anything
  // with a dot and no spaces counts, since the point is to be specific in a
  // prompt, not to validate paths.
  _claimedFileNames(text) {
    const line = String(text || '').split(String.fromCharCode(10))
      .map(l => l.trim())
      .find(l => l.replace(/[*`]/g, '').toLowerCase().startsWith('changed:'));
    if (!line) return [];
    const flat = line.replace(/[*`]/g, '');
    return flat.slice(flat.indexOf(':') + 1)
      .split(',')
      .map(t => t.trim())
      .filter(t => t.includes('.') && !t.includes(' '))
      .slice(0, 6);
  }

  _claimsFilesChanged(text) {
    if (!text) return false;
    const m = /(?:^|\n)\s*(?:\*\*)?Changed:?(?:\*\*)?\s*([^\n]*)/i.exec(text);
    if (!m) return false;
    const claim = m[1].trim().replace(/[`*_]/g, '');
    if (!claim) return false;
    // The documented ways of saying "nothing".
    if (/^(?:none|nothing|no files? changed|no|n\/a|-+)$/i.test(claim)) return false;
    // Must actually name something file-shaped, so prose like "Changed: the
    // behaviour of the retry loop" is not read as a file claim.
    return /[\w-]+\.[a-zA-Z0-9]{1,6}(?![\w])/.test(claim);
  }

  _looksLikeFalseCompletionClaim(text) {
    if (!text || !text.trim()) return false;
    const verb = 'creat(?:ed|e)|written|wrote|writing|sav(?:ed|e)|add(?:ed)?|updat(?:ed|e)|modif(?:ied|y)|fix(?:ed)?|implement(?:ed)?|generat(?:ed|e)|appl(?:ied|y)|edit(?:ed|s)?|chang(?:ed|e)';
    // Generic nouns PLUS an actual filename pattern (hello.py, config.json, …) —
    // real replies often name the file, not the word "file" itself.
    const filename = '\\w[\\w-]*\\.[a-zA-Z0-9]{1,5}';
    const noun = '(?:file|script|function|class|module|component|program|' + filename + ')';
    // The gap allows periods (filenames contain them) but is capped short and
    // newline-free so it can't bridge two unrelated sentences.
    const gap = '[^\\n]{0,40}';
    const re1 = new RegExp('\\b(?:' + verb + ')\\b' + gap + noun, 'i');
    const re2 = new RegExp(noun + gap + '\\b(?:has been|is now|was)?\\s*(?:' + verb + ')\\b', 'i');
    // Narrative/structured "I'm done" phrasing doesn't always sit on the same
    // line as a filename — a fabricated "File Edit Summary" block can put the
    // heading on one line and "...has been successfully updated" several lines
    // later, which re1/re2 (newline-free gap) can never bridge. This call only
    // ever runs when NO tool was used this turn, so any claim of completion —
    // regardless of what noun it's near — is inherently suspicious here.
    const re3 = /\b(?:(?:has|have)\s+been|i'?ve|successfully)\s+(?:successfully\s+)?(?:updated|changed|modified|created|fixed|applied|edited|saved|written)\b/i;
    return re1.test(text) || re2.test(text) || re3.test(text);
  }

  // Gate for the hallucination guard: only worth checking a response for a false
  // completion claim if the user's ORIGINAL request actually asked for a file to
  // be created/changed. Without this gate, a purely informational reply that
  // happens to mention "the file was updated" (e.g. describing git history, or
  // answering "did this file change recently") could misfire. Pure + testable.
  // Heuristic: does this model NAME suggest it's a small/weak model that's more
  // likely to hallucinate tool use? No provider exposes real capability info, so
  // this is name-pattern matching only — false positives just mean a capable
  // model gets a harmless extra reminder; false negatives mean a weak model
  // doesn't get the reinforcement (the base guard in askNavy still catches it).
  _isLikelySmallModel(model) {
    const m = String(model || '').toLowerCase();
    if (/\b(mini|tiny|nano|micro)\b/.test(m)) return true;
    const paramMatch = m.match(/[:\-_](\d+(?:\.\d+)?)b\b/);
    return Boolean(paramMatch && parseFloat(paramMatch[1]) <= 9);
  }

  // Whether this turn should offer the model the reduced core tool set instead
  // of all of TOOLS_API (see tools.js for what the core is and why). Decided
  // once per turn: the full schemas cost thousands of tokens per request and
  // measurably worsen tool choice on small models, and the model can widen the
  // set itself mid-turn via request_more_tools. 'auto' applies it only to LOCAL
  // providers (local Ollama, LM Studio) — hosted "mini"-named models have big
  // windows and handle wide tool lists fine, and Ollama Cloud runs models too
  // large to fit locally — and only when the model's name suggests ≤9B params
  // or its effective window is genuinely small. Never a permission boundary:
  // executeTool doesn't check the tier, so a withheld tool that somehow gets
  // called still runs (through the same approval gate as always).
  _shouldReduceTools(model) {
    const config = vscode.workspace.getConfiguration('navy');
    const mode = config.get('reducedToolset', 'auto');
    if (mode === 'on') return true;
    if (mode === 'off') return false;
    if (!this._providerIsLocal()) return false;
    const ctx = this.modelContextLength || this.modelContextMax;
    return this._isLikelySmallModel(model) ||
      (Number.isFinite(ctx) && ctx > 0 && ctx <= 16384);
  }

  // Sampling temperature for a chat turn. Thinking depth used to set it
  // directly — 0.7 at High and above — so asking for more thought on a model
  // that cannot think only made its output more random, and apply_edit's
  // exact-match SEARCH blocks are the first thing that suffers. Now: Fast is
  // greedy, a model that really is reasoning at a deep level gets the ~0.6
  // its makers recommend for thinking mode, and everything else uses
  // navy.temperature (which the old table ignored at every level). Hosted
  // reasoning APIs that refuse a temperature drop it themselves in llm.js.
  //
  // "Really is reasoning" is judged three ways, because a name list alone
  // missed models like deepseek-v4.1-flash, which reason on their own without
  // being told to: Ollama's think switch for the families Navy turns on, a
  // model already seen streaming reasoning this session (_noteReasoningModel),
  // and the names of reasoning families. Missing one cost more than the
  // randomness this avoids: held at 0.2, a reasoning model is far likelier to
  // circle in its own thinking - see src/reasoning-loop.js.
  _turnTemperature(model) {
    const configured = vscode.workspace.getConfiguration('navy').get('temperature', 0.2);
    const level = normalizeThinkingLevel(this.thinkingLevel);
    if (level === 'fast') return 0.0;
    if (level === 'medium') return configured;
    const caps = this._ollamaThinking?.get(model);
    const reasons = Boolean(caps?.supported)
      || Boolean(ollamaThink(model, level, caps).think)
      || Boolean(this._reasoningModels?.has(model))
      || REASONING_MODEL_NAMES.test(String(model || ''));
    return reasons ? Math.max(configured, 0.6) : configured;
  }

  // Called by llm.js whenever a model streams reasoning. Per window, not saved:
  // a model's behaviour can change between versions, and the cost of not
  // knowing yet is one call at the configured temperature.
  _noteReasoningModel(model) {
    if (!model) return;
    if (!this._reasoningModels) this._reasoningModels = new Set();
    this._reasoningModels.add(model);
  }

  // Which tools a chat turn is offered:
  //   core     - a small local model (see _shouldReduceTools): the core set.
  //   full     - a turn that drives a browser: everything.
  //   standard - anything else: everything but the browser_* tools.
  // Both narrower tiers carry request_more_tools, so a guess that turns out
  // wrong costs one round trip, not a missing capability.
  _toolTier(model, prompt, opts = {}) {
    if (this._shouldReduceTools(model)) return 'core';
    return this._isBrowserTurn(prompt, opts) ? 'full' : 'standard';
  }

  // A /playthrough (or a Continue of one), a browser already open in this
  // chat, or a request that plainly talks about a browser or a local page.
  _isBrowserTurn(prompt, opts = {}) {
    const text = String(prompt || '');
    if (text.startsWith(PLAYTHROUGH_PREFIX)) return true;
    if (opts.continues && this.messages.some(m => seededInstruction(m).startsWith(PLAYTHROUGH_PREFIX))) return true;
    if (this._session.browser?.running) return true;
    return /\b(browser|playthrough|screenshot|web ?page|click(?:ing)? through)\b/i.test(text)
      || /\b(?:localhost|127\.0\.0\.1)(?::\d+)?\b/i.test(text)
      || /https?:\/\//i.test(text);
  }

  // What navy.escalationModel names, as { model, provider } for
  // _streamWithFallback, or null when it is unset or is the model already in
  // use. provider is null for the configured provider (keeping its API base
  // and host), or the id of another one, whose own saved key is used.
  _escalationTarget(currentModel) {
    const config = vscode.workspace.getConfiguration('navy');
    const model = String(config.get('escalationModel', '') || '').trim();
    if (!model) return null;
    const configured = config.get('provider', 'ollama');
    const other = String(config.get('escalationProvider', '') || '').trim();
    const provider = other && other !== configured ? other : null;
    if (!provider && model === currentModel) return null;
    return { model, provider };
  }

  // Whether `model` can be sent images: not if Ollama reported it without the
  // vision capability, or a provider already turned an image down for it this
  // session. Unknown means yes - most hosted models take images, and one that
  // does not is caught by the rejection and remembered.
  _modelSeesImages(model) {
    if (this._noVisionModels?.has(model)) return false;
    const caps = this._ollamaThinking?.get(model);
    return !(caps && caps.vision === false);
  }

  // Called from the stream (thinking and content chunks) to tell the watchdog
  // the call is still producing output, so a long-but-active reasoning stream
  // is not mistaken for a hang. Throttled to at most once every 2s: a chunk
  // can arrive thousands of times per call, and re-arming a timer that often
  // is pointless. Does nothing outside a turn (no watchdog armed).
  _noteStreamActivity() {
    if (!this._armWatchdog) return;
    const now = Date.now();
    if (this._lastWatchdogPoke && now - this._lastWatchdogPoke < 2000) return;
    this._lastWatchdogPoke = now;
    this._armWatchdog();
  }

  // Local Ollama or LM Studio — where small models actually run. Ollama Cloud
  // and every hosted API serve models too big to need the small-model aids.
  _providerIsLocal() {
    const config = vscode.workspace.getConfiguration('navy');
    const provider = config.get('provider', 'ollama');
    return provider === 'lmstudio' ||
      (provider === 'ollama' && config.get('ollamaMode', 'local') === 'local');
  }

  // Whether the "you forget to use tools" reminder goes at the end of the
  // system prompt. A stated size of 9B or under earns it anywhere; a name that
  // only says mini/tiny/nano/micro earns it only when run locally, since that
  // word on a hosted model (gpt-4o-mini, o4-mini) marks a cheaper tier that
  // calls tools reliably, and the reminder there is noise telling a capable
  // model it is not one.
  _needsToolReminder(model) {
    if (!this._isLikelySmallModel(model)) return false;
    const statedSize = /[:\-_](\d+(?:\.\d+)?)b\b/.test(String(model || '').toLowerCase());
    return statedSize || this._providerIsLocal();
  }

  _promptRequestsFileAction(prompt) {
    if (!prompt) return false;
    // Broad by design: any directive/action verb in a coding-assistant prompt is
    // presumptively about the code/file the user has open. Requiring a specific
    // noun (file/script/function/…) to follow it — the previous approach — is a
    // closed keyword list that misses everyday phrasing like "edit the hello
    // world to hello job!" (names WHAT to change, not the word "file"). A false
    // positive here only costs one harmless internal nudge; a false negative
    // lets a fabricated "it's done" claim reach the user unchecked.
    // ...or, in any language, a request that names a file or carries code:
    // "corrige el error en auth.js" has no English verb, but it names what is
    // to change.
    return /\b(write|create|generate|make|add|implement|build|fix|edit|update|modify|refactor|rewrite|change|save|apply|delete|remove|rename)\b/i.test(prompt)
      || FILE_NAME_RE.test(prompt) || /```/.test(prompt);
  }

  // Normalize native tool calls to the exact OpenAI shape before they go into the
  // assistant message / tool results:
  //  • unique non-empty id — Cohere/others via OpenRouter return empty or duplicate
  //    ids, which breaks tool_call↔tool_result pairing ("id ... not found").
  //  • type: "function" — required by strict deserializers (DeepSeek 400s with
  //    "missing field `type`"); OpenAI/Groq/Ollama tolerate its absence.
  // Mutates in place so the assistant message and derived tool results stay in sync.
  _normalizeToolCallIds(nativeToolCalls) {
    const seen = new Set();
    for (const tc of nativeToolCalls || []) {
      if (!tc.id || seen.has(tc.id)) {
        tc.id = ((tc.function && tc.function.name) || 'tool') + '_' + this.generateId();
      }
      seen.add(tc.id);
      if (!tc.type) tc.type = 'function';
    }
    return nativeToolCalls;
  }

  async executeTool(tool, turnIdOverride) {
    const MUTATING = new Set(['write_file', 'apply_edit', 'edit_line', 'delete_line',
      'insert_after_line', 'delete_file', 'rename_file', 'rename_symbol']);
    if (MUTATING.has(tool.name)) {
      // Inside the mutex only one mutating tool runs at a time, so this field is
      // safe to set/restore around it — lets background-task edits carry their own
      // turnId instead of folding into the main turn's Undo Last Turn grouping.
      return await this._withWriteLock(async () => {
        const prev = this._checkpointTurnId;
        this._checkpointTurnId = turnIdOverride || this.currentTurnId;
        try { return await this._executeToolInner(tool); }
        finally { this._checkpointTurnId = prev; }
      });
    }
    return await this._executeToolInner(tool);
  }

  // (Re)connect MCP servers from navy.mcpServers. Non-fatal: a bad server is
  // reported in the status bar tooltip-ish message, never breaks Navy.
  async reloadMcpServers() {
    try {
      const config = vscode.workspace.getConfiguration('navy').get('mcpServers', {});
      if (!config || !Object.keys(config).length) { this.mcp.stop(); return; }
      // MCP servers are launched as local processes (or given the project's
      // network context) — never start them for a folder the user hasn't trusted.
      if (!workspaceIsTrusted()) {
        this.mcp.stop();
        this.log?.('MCP servers not started: workspace is not trusted');
        return;
      }
      const results = await this.mcp.start(config);
      const ok = results.filter(r => !r.error);
      const bad = results.filter(r => r.error);
      if (ok.length) {
        vscode.window.setStatusBarMessage(`Navy: ${this.mcp.toolCount} MCP tool${this.mcp.toolCount !== 1 ? 's' : ''} from ${ok.map(r => r.name).join(', ')}`, 8000);
      }
      for (const b of bad) {
        vscode.window.showWarningMessage(`Navy: MCP server "${b.name}" failed to start — ${b.error}`);
      }
    } catch (e) {
      this.log?.('MCP reload failed: ' + e.message);
    }
  }

  // Validate/coerce args against the tool's own schema (from tools.js) so a
  // model passing garbage gets a clear, actionable message instead of a Node
  // internals error like `The "path" argument must be of type string`.
  _validateToolArgs(tool) {
    const def = TOOLS.find(t => t.name === tool.name);
    if (!def) return null;
    const props = def.parameters?.properties || {};
    const required = def.parameters?.required || [];
    const args = tool.args || {};
    for (const r of required) {
      if (args[r] === undefined || args[r] === null) {
        return `Error: required parameter "${r}" is missing for ${tool.name}. Re-emit the call with all required parameters: ${required.join(', ')}.`;
      }
    }
    for (const [k, v] of Object.entries(args)) {
      const p = props[k];
      if (!p || v === undefined || v === null) continue;
      if (p.type === 'string' && typeof v !== 'string') {
        if (typeof v === 'number' || typeof v === 'boolean') args[k] = String(v);
        else return `Error: parameter "${k}" of ${tool.name} must be a string, got ${Array.isArray(v) ? 'array' : typeof v}.`;
      } else if (p.type === 'number' && typeof v !== 'number') {
        const n = Number(v);
        if (Number.isFinite(n)) args[k] = n;
        else return `Error: parameter "${k}" of ${tool.name} must be a number, got "${String(v).slice(0, 40)}".`;
      }
    }
    return null;
  }

  async _executeToolInner(tool) {
    try {
      const invalid = this._validateToolArgs(tool);
      if (invalid) return invalid;
      // External MCP tools: approval-gated in ask mode (their side effects are
      // unknown to Navy), then routed to the owning server.
      if (this.mcp?.isMcpTool(tool.name)) {
        if (!this._commandsAutoApproved()) {
          const id = this.generateId();
          const label = tool.name.replace(/^mcp__/, '').replace(/__/, ' → ');
          this.view?.webview.postMessage({
            type: 'pendingCommand', id,
            command: `MCP: ${label}(${JSON.stringify(tool.args || {}).slice(0, 300)})`,
          });
          const approved = await new Promise((resolve) => {
            this.pendingCommandApprovals.set(id, { resolve });
          });
          if (!approved) return 'MCP call rejected by user.';
        }
        return await this.mcp.call(tool.name, tool.args);
      }
      switch (tool.name) {
        // A range turns read_file into what read_lines was - one reading tool
        // instead of two (read_lines is still understood, just not offered).
        case 'read_file': return (tool.args.start != null || tool.args.end != null)
          ? await this.toolReadLines(tool.args.path, tool.args.start ?? 1, tool.args.end)
          : await this.toolReadFile(tool.args.path);
        case 'remember': return await this.toolRemember(tool.args.fact);
        case 'forget': return await this._modelForget(tool.args.query);
        case 'read_lines': return await this.toolReadLines(tool.args.path, tool.args.start, tool.args.end);
        case 'write_file': return await this.toolWriteFile(tool.args.path, tool.args.content);
        case 'delete_file': return await this.toolDeleteFile(tool.args.path);
        case 'rename_file': return await this.toolRenameFile(tool.args.from, tool.args.to);
        case 'rename_symbol': return await this.toolRenameSymbol(tool.args.path, tool.args.line, tool.args.name, tool.args.newName);
        case 'list_files': return await this.toolListFiles(tool.args.path, tool.args.maxDepth, tool.args.folder);
        case 'search_files': return await this.toolSearchFiles(tool.args.query, tool.args.folder);
        case 'apply_edit': return await this.toolApplyEdit(tool.args.path, tool.args.search, tool.args.replace);
        case 'edit_line': return await this.toolEditLine(tool.args.path, tool.args.line, tool.args.content);
        case 'delete_line': return await this.toolDeleteLine(tool.args.path, tool.args.line);
        case 'insert_after_line': return await this.toolInsertAfterLine(tool.args.path, tool.args.line, tool.args.content);
        case 'run_command': return await this.toolRunCommand(tool.args.command, tool.args.timeout, tool.id);
        case 'run_project': return await this.toolRunProject(tool.args.command);
        case 'start_process': return await this.toolStartProcess(tool.args.id, tool.args.command);
        case 'read_process_output': return await this.toolReadProcessOutput(tool.args.id, tool.args.clear);
        case 'kill_process': return await this.toolKillProcess(tool.args.id);
        case 'git_blame': return await this.toolGitBlame(tool.args.path, tool.args.startLine, tool.args.endLine);
        case 'find_symbol': return await this.toolFindSymbol(tool.args.name);
        case 'find_references': return await this.toolFindReferences(tool.args.name);
        case 'web_search': return await this.toolWebSearch(tool.args.query, tool.args.maxResults);
        case 'delegate_research': return await this.toolDelegateResearch(tool.args.task, tool.args.maxSteps);
        case 'delegate_task': return await this.toolDelegateTask(tool.args.task, tool.args.maxSteps);
        case 'consult_specialist': return await this.toolConsultSpecialist(tool.args.category, tool.args.question);
        case 'update_plan': return await this.toolUpdatePlan(tool.args.steps);
        case 'list_mcp_resources': return this.toolListMcpResources();
        case 'read_mcp_resource': return await this.toolReadMcpResource(tool.args.uri);
        // One git tool for the four read-only ones (still understood by name).
        case 'git': {
          const g = tool.args || {};
          switch (g.action) {
            case 'status': return await this.toolGitStatus();
            case 'diff': return await this.toolGitDiff(g.path, g.staged);
            case 'log': return await this.toolGitLog(g.count);
            case 'blame': return g.path ? await this.toolGitBlame(g.path, g.startLine, g.endLine) : 'Error: git blame needs a path.';
            default: return 'Error: git action must be one of status, diff, log, blame.';
          }
        }
        case 'git_status': return await this.toolGitStatus();
        case 'git_diff': return await this.toolGitDiff(tool.args.path, tool.args.staged);
        case 'git_log': return await this.toolGitLog(tool.args.count);
        case 'get_diagnostics': return await this.toolGetDiagnostics(tool.args.path, tool.args);
        case 'check_syntax': return await this.toolCheckSyntax(tool.args.path);
        case 'fetch_url': return await this.toolFetchUrl(tool.args.url);
        case 'get_terminal_output': return await this.toolGetTerminalOutput(tool.args.lines);
        case 'run_tests': return await this.toolRunTests(tool.args.filter, tool.id);
        case 'search_codebase': return await this.toolSearchCodebase(tool.args.query, tool.args.filePattern, tool.args.contextLines, tool.args.folder);
        case 'search_docs': return await this.toolSearchDocs(tool.args.query, tool.args.maxResults);
        case 'find_relevant_files': return await this.toolFindRelevantFiles(tool.args.query, tool.args.maxResults, tool.args.folder);
        case 'activate_skill': return await this.toolActivateSkill(tool.args);
        case 'ask_user': return await this.toolAskUser(tool.args);
        case 'browser_navigate': return await this.toolBrowserNavigate(tool.args.url);
        case 'browser_snapshot': return await this.toolBrowserSnapshot();
        case 'browser_screenshot': return await this.toolBrowserScreenshot();
        case 'browser_click': return await this.toolBrowserClick(tool.args.ref, tool.args.selector, tool.args.button, tool.args.clicks);
        case 'browser_type': return await this.toolBrowserType(tool.args.ref, tool.args.text, tool.args.submit, tool.args.selector);
        case 'browser_hover': return await this.toolBrowserHover(tool.args.ref, tool.args.selector);
        case 'browser_press': return await this.toolBrowserPress(tool.args.key);
        case 'browser_upload': return await this.toolBrowserUpload(tool.args.ref, tool.args.path, tool.args.selector);
        case 'browser_wait': return await this.toolBrowserWait(tool.args.text, tool.args.selector, tool.args.gone, tool.args.timeout);
        case 'browser_viewport': return await this.toolBrowserViewport(tool.args.width, tool.args.height, tool.args.mobile, tool.args.reset);
        case 'browser_tabs': return await this.toolBrowserTabs(tool.args.action, tool.args.index);
        case 'browser_dialog': return await this.toolBrowserDialog(tool.args.accept, tool.args.text);
        case 'browser_drag': return await this.toolBrowserDrag(tool.args.from, tool.args.to, tool.args.fromSelector, tool.args.toSelector);
        case 'browser_forward': return await this.toolBrowserForward();
        case 'browser_network': return await this.toolBrowserNetwork(tool.args.condition);
        case 'browser_scroll': return await this.toolBrowserScroll(tool.args.amount);
        case 'browser_evaluate': return await this.toolBrowserEvaluate(tool.args.expression);
        case 'browser_console': return await this.toolBrowserConsole();
        case 'browser_back': return await this.toolBrowserBack();
        case 'browser_close': return await this.toolBrowserClose();
        case 'browser_accessibility': return await this.toolBrowserAccessibility();
        case 'browser_visual_check': return await this.toolBrowserVisualCheck(tool.args.name, tool.args.update);
        case '__parse_error__':
          return 'Tool call JSON was invalid and could not be parsed. Tool attempted: ' + tool.args.tool + '. Error: ' + tool.args.error + '. Please re-emit the tool block with valid JSON.';
        default: return 'Unknown tool: ' + tool.name;
      }
    } catch (error) {
      return 'Error: ' + error.message;
    }
  }

  // After a successful write, fetch fresh LSP diagnostics for the file so the model
  // immediately sees any errors its edit introduced — no need for it to remember to check.
  async _diagnosticsAfterWrite(inputPath) {
    try {
      const filePath = this.resolveWorkspacePath(inputPath);
      // Give the language server a moment to re-analyze the new content.
      await new Promise(r => setTimeout(r, 900));
      const diags = vscode.languages.getDiagnostics(vscode.Uri.file(filePath))
        .filter(d => d.severity === 0 || d.severity === 1); // errors + warnings only
      if (diags.length) {
        const lines = diags.slice(0, 10).map(d => {
          const sev = d.severity === 0 ? 'Error' : 'Warning';
          return `[${sev}] line ${d.range.start.line + 1}: ${d.message}`;
        });
        const more = diags.length > 10 ? `\n…and ${diags.length - 10} more` : '';
        return `\n\n[POST-EDIT DIAGNOSTICS for ${path.basename(filePath)} — fix any Errors before finishing:]\n${lines.join('\n')}${more}`;
      }

      // No LSP diagnostics is NOT proof the file is fine — it usually means the
      // user has no language extension installed for this file type (or the
      // server hasn't analyzed a file that was never opened). Fall back to a
      // real parser so a syntactically broken file can't sail through as clean.
      const verdict = await this._syntaxVerdictAfterWrite(filePath);
      if (verdict) return verdict;
      return '';
    } catch { return ''; }
  }

  // Post-write syntax fallback. Only runs the CHEAP, always-available checkers
  // (JSON parse, node --check) — shelling out to an external toolchain after
  // every single edit would add seconds of latency to the agent loop, so those
  // stay opt-in via the check_syntax tool. Returns '' when there's nothing
  // useful to say, so a clean edit stays quiet.
  async _syntaxVerdictAfterWrite(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    // Checked inline after every write: cheap, no external process.
    const CHEAP = ['.json', '.js', '.jsx', '.mjs', '.cjs'];
    // Has a real checker, but it costs a process spawn — too slow to run after
    // every edit, so the model is nudged to call check_syntax itself instead.
    const CHECKABLE_ON_DEMAND = ['.py', '.rb', '.php', '.go'];
    const base = path.basename(filePath);

    if (CHEAP.includes(ext)) {
      const result = await this.toolCheckSyntax(filePath);
      if (typeof result === 'string' && result.startsWith('SYNTAX ERROR')) {
        return `\n\n[POST-EDIT SYNTAX CHECK FAILED for ${base} — you broke this file, fix it before finishing:]\n${result}`;
      }
      return ''; // verified valid — stay quiet, the edit is fine
    }

    if (CHECKABLE_ON_DEMAND.includes(ext)) {
      return `\n\n[NOT AUTO-VERIFIED: no language extension reported diagnostics for ${base}. Navy can check "${ext}" on demand — if this edit could have broken syntax, call check_syntax on it before finishing.]`;
    }

    // Everything else (.md, .css, .html, .txt, …): there is no checker to call,
    // so telling the model to call one just burned an iteration to be told
    // "COULD NOT VERIFY". Say nothing rather than send it on an errand that
    // cannot succeed — a markdown file has no syntax to break.
    return '';
  }

  // Resolves paths to absolute and enforces workspace containment to prevent
  // prompt-injection attacks that try to read/write files outside the project.
  // Multi-root aware: VS Code natively supports several folders open in one
  // workspace at once, so a tool call targeting an absolute path inside a
  // SIBLING open folder (not just the active projectRoot) is legitimate, not
  // a traversal attempt. Only projectRoot resolves a RELATIVE path (one
  // unambiguous base is still required for that), but containment is checked
  // against every currently-open folder.
  resolveWorkspacePath(inputPath) {
    const openFolders = (vscode.workspace.workspaceFolders || []).map(f => f.uri.fsPath);
    // In single-file mode (no folder open at all) the directory of whatever
    // file is on screen is a legitimate root — that is the ONLY thing the user
    // has given Navy to work with. It is added only when no folder is open, so
    // it can never widen containment for a real workspace.
    const looseDir = openFolders.length === 0 ? this._activeFileDir() : '';
    // projectRoot widens containment only while it sits inside an open folder
    // (see adoptConfiguredProjectRoot): it must never be a way out of them.
    const pinned = this.projectRoot && rootBelongsToWorkspace(this.projectRoot, openFolders) ? this.projectRoot : '';
    const root = pinned || openFolders[0] || looseDir;
    if (!root) throw new Error('No project root — open a file or a folder before using file tools');

    const candidate = path.isAbsolute(inputPath) ? inputPath : path.join(root, inputPath);
    // Windows paths are case-insensitive — compare case-folded there so "c:\my project\…"
    // isn't falsely rejected against a root of "C:\My Project". Containment is unaffected.
    const allRoots = [root, ...openFolders, looseDir].filter(Boolean);
    const normalRoots = [...new Set(allRoots.map(foldPath))];
    const normalCandidate = foldPath(candidate);
    const isUnder = (r) => normalCandidate === r || normalCandidate.startsWith(r + path.sep);
    if (!normalRoots.some(isUnder)) {
      const scope = looseDir ? "open file's folder" : 'project folder';
      // Say WHY and HOW to recover, so the model retries with a valid path
      // instead of dead-ending — and so a person reading the error understands
      // the boundary is deliberate, not a failure to find the file.
      throw new Error(`Path is outside the ${scope}: ${inputPath}. File tools cannot reach outside it — use a path inside the project (relative to its root), not an absolute path elsewhere on the machine.`);
    }

    // Resolve symlinks to prevent traversal through symlinks inside the workspace.
    // A file that does not exist yet is checked through its nearest existing
    // ancestor: a repository can commit a symlinked DIRECTORY (notes -> ~/.ssh),
    // and a write to the new file notes/authorized_keys passes the lexical check
    // above while landing outside the project. The lexical check alone is only
    // enough when no part of the path is a link.
    const realRoots = normalRoots.map(r => { try { return fold(fs.realpathSync(r)); } catch { return r; } });
    let existing = path.normalize(candidate);
    let rest = '';
    for (;;) {
      try {
        const real = fold(path.join(fs.realpathSync(existing), rest));
        if (!realRoots.some(r => real === r || real.startsWith(r + path.sep))) {
          throw new Error('Path resolves outside the project via symlink: ' + inputPath);
        }
        break;
      } catch (e) {
        if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
        const parent = path.dirname(existing);
        if (parent === existing) break;   // nothing on the path exists: nothing to follow
        rest = path.join(path.basename(existing), rest);
        existing = parent;
      }
    }

    return candidate;
  }

  // Resolves an optional `folder` argument (search_codebase/search_files/
  // find_relevant_files) against the currently open workspace folders — lets
  // a multi-root workspace target a SIBLING folder explicitly instead of
  // only ever searching the active projectRoot. Matches by exact path or by
  // folder name (case-insensitive on Windows), since the model may have only
  // seen the short name via buildRepoMap's sibling-folder hint. Returns
  // { root } on success, or { error } naming what didn't match so the caller
  // can report a clear message instead of silently using the wrong folder.
  _resolveTargetFolder(folder) {
    const fallback = this.projectRoot || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!folder) return { root: fallback };
    const wanted = fold(folder.trim());
    const folders = vscode.workspace.workspaceFolders || [];
    const match = folders.find(f => fold(f.uri.fsPath) === wanted || fold(path.basename(f.uri.fsPath)) === wanted);
    if (!match) {
      const available = folders.map(f => f.uri.fsPath).join(', ') || '(none open)';
      return { error: `"${folder}" does not match any open workspace folder. Open folders: ${available}` };
    }
    return { root: match.uri.fsPath };
  }

  async toolReadFile(inputPath) {
    const filePath = this.resolveWorkspacePath(inputPath);
    // Jupyter notebooks — extract cells and their outputs as readable text.
    if (filePath.endsWith('.ipynb')) {
      try {
        const raw = await fs.promises.readFile(filePath, 'utf8');
        const nb = JSON.parse(raw);
        const parts = [`# Jupyter Notebook: ${path.basename(filePath)}\n`];
        for (let i = 0; i < (nb.cells || []).length; i++) {
          const cell = nb.cells[i];
          const src = Array.isArray(cell.source) ? cell.source.join('') : (cell.source || '');
          const lang = nb.metadata?.kernelspec?.language || 'python';
          if (cell.cell_type === 'code') {
            parts.push(`## Cell ${i + 1} [code]\n\`\`\`${lang}\n${src}\n\`\`\``);
            for (const out of (cell.outputs || [])) {
              if (out.output_type === 'stream') {
                const t = Array.isArray(out.text) ? out.text.join('') : (out.text || '');
                if (t.trim()) parts.push(`\`\`\`\n${t.trim()}\n\`\`\``);
              } else if (out.output_type === 'execute_result' || out.output_type === 'display_data') {
                const t = out.data?.['text/plain'];
                if (t) parts.push(`\`\`\`\n${(Array.isArray(t) ? t.join('') : t).trim()}\n\`\`\``);
              } else if (out.output_type === 'error') {
                parts.push(`**Error:** ${out.ename}: ${out.evalue}`);
              }
            }
          } else if (cell.cell_type === 'markdown') {
            parts.push(`## Cell ${i + 1} [markdown]\n${src}`);
          } else {
            parts.push(`## Cell ${i + 1} [${cell.cell_type}]\n${src}`);
          }
        }
        return parts.join('\n\n');
      } catch (e) {
        return 'Error reading notebook: ' + e.message;
      }
    }
    const text = await this.readFileText(filePath);
    if (text === null) return 'Error: could not read ' + inputPath;
    const lines = text.split('\n');
    // The CHARACTER cap is the real guard — it's what actually bounds context
    // cost. The line cap only exists so a file of very long lines still gets cut
    // somewhere sensible. It used to be 500, which truncated most real source
    // files and forced the model into a multi-call chunked read just to see one
    // file; the character cap already prevented anything genuinely huge from
    // getting through, so the low line cap only cost round-trips.
    const MAX_READ_LINES = 1500;
    const MAX_READ_CHARS = 60000; // guards minified single-line files that dodge the line cap

    if (lines.length > MAX_READ_LINES || text.length > MAX_READ_CHARS) {
      let shown = lines.slice(0, MAX_READ_LINES).join('\n');
      let shownLines = Math.min(lines.length, MAX_READ_LINES);
      if (shown.length > MAX_READ_CHARS) {
        shown = shown.slice(0, MAX_READ_CHARS);
        shownLines = shown.split('\n').length; // stay accurate after a char-based cut
      }
      if (shownLines >= lines.length) return shown; // nothing actually withheld
      // Hand the model the exact next call. Left to itself it picks timid
      // 200-line windows and burns a turn per chunk; the range is spelled out
      // so continuing costs the fewest possible round-trips.
      const nextStart = shownLines + 1;
      const nextEnd = Math.min(lines.length, shownLines + MAX_READ_LINES);
      return shown
        + `\n\n[FILE TRUNCATED: showed lines 1-${shownLines} of ${lines.length}.`
        + ` To continue, call read_lines("${inputPath}", ${nextStart}, ${nextEnd}).`
        + ` Read in large ranges like that — small 100-200 line chunks waste a turn each.]`;
    }
    return text;
  }

  async toolListFiles(inputPath, maxDepth = 1, folder) {
    const target = this._resolveTargetFolder(folder);
    if (target.error) return target.error;
    if (!target.root) return 'No workspace open.';
    // `folder` only chooses which root a RELATIVE path is resolved against —
    // the result still goes through resolveWorkspacePath, so containment is
    // checked against every open folder exactly as before and this can never
    // widen what's reachable. An absolute path is passed through untouched,
    // since it already names its own root.
    const requested = inputPath || '.';
    const base = path.isAbsolute(requested) ? requested : path.join(target.root, requested);
    const dirPath = this.resolveWorkspacePath(base);
    try {
      const lines = [];
      await this._listDir(dirPath, '', maxDepth, 0, lines);
      if (lines.length > 400) {
        return lines.slice(0, 400).join('\n')
          + `\n… (${lines.length - 400} more entries — list a subdirectory or lower maxDepth)`;
      }
      return lines.join('\n') || '(empty directory)';
    } catch (error) {
      return 'Error: ' + error.message;
    }
  }

  async _listDir(dirPath, prefix, maxDepth, depth, lines) {
    // Hard stop above the 400-entry display cap — a huge directory (generated data,
    // vendored assets) must not build a million-entry array before we slice it.
    if (lines.length > 1200) return;
    const SKIP = new Set(['node_modules', '.git', 'dist', 'out', '.next', '__pycache__', '.venv']);
    const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (lines.length > 1200) return;
      if (entry.isDirectory()) {
        lines.push(prefix + entry.name + '/');
        if (depth < maxDepth - 1 && !SKIP.has(entry.name)) {
          await this._listDir(path.join(dirPath, entry.name), prefix + '  ', maxDepth, depth + 1, lines);
        }
      } else {
        lines.push(prefix + entry.name);
      }
    }
  }

  // Locate VS Code's bundled ripgrep so searches are fast and respect .gitignore.
  // Returns the binary path or null (then callers fall back to the JS walk).
  _findRipgrep() {
    if (this._rgPath !== undefined) return this._rgPath;
    const exe = process.platform === 'win32' ? 'rg.exe' : 'rg';
    const arch = `${process.platform}-${process.arch}`;
    const candidates = [
      path.join(vscode.env.appRoot, 'node_modules', '@vscode', 'ripgrep', 'bin', exe),
      path.join(vscode.env.appRoot, 'node_modules.asar.unpacked', '@vscode', 'ripgrep', 'bin', exe),
      path.join(vscode.env.appRoot, 'node_modules', '@vscode', 'ripgrep-universal', 'bin', arch, exe),
      path.join(vscode.env.appRoot, 'node_modules.asar.unpacked', '@vscode', 'ripgrep-universal', 'bin', arch, exe),
    ];
    this._rgPath = candidates.find(c => { try { return fs.existsSync(c); } catch { return false; } }) || null;
    return this._rgPath;
  }

  // Run ripgrep with an output cap. Resolves { code, out } — never rejects.
  _rgRun(rgPath, args, cwd, maxOut = 60000) {
    return new Promise((resolve) => {
      const proc = spawn(rgPath, args, { cwd });
      let out = '';
      // `out` is truncated back to exactly maxOut, so without this flag the very
      // next data chunk re-trips the condition and kills again — and again, for
      // every chunk still in flight before the process actually dies. Measured
      // at ~30,000 kill attempts for a single broad search. Combined with a
      // synchronous kill that was a total editor freeze, which is why the kill
      // is now non-blocking too (see _killProcessTree).
      let killed = false;
      proc.stdout.on('data', d => {
        if (killed) return;                 // stop accumulating once we've given up
        out += d.toString();
        if (out.length > maxOut) {
          out = out.slice(0, maxOut);
          killed = true;
          this._killProcessTree(proc);
        }
      });
      proc.stderr.on('data', () => {});
      proc.on('close', code => resolve({ code: code ?? 0, out }));
      proc.on('error', () => resolve({ code: -1, out: '' }));
    });
  }

  async toolSearchFiles(query, folder) {
    const resolved = this._resolveTargetFolder(folder);
    if (resolved.error) return resolved.error;
    const root = resolved.root;
    if (!root) return 'No workspace open';
    try {
      // Fast path: bundled ripgrep — respects .gitignore, searches the whole tree.
      const rg = this._findRipgrep();
      if (rg) {
        const { code, out } = await this._rgRun(rg,
          ['--line-number', '--max-count', '1', '--fixed-strings', '--max-filesize', '512K',
           '--no-heading', '--with-filename', '--', query, '.'], root);
        if (code === 0) {
          const lines = out.split('\n').filter(Boolean).slice(0, 20)
            .map(l => l.replace(/^\.[\\/]/, '').replace(/:(\d+):/, ':$1 '));
          if (lines.length) return lines.join('\n');
        }
        if (code === 1) return 'No matches';
        // code 2 / -1 → rg failed, fall through to the JS walk
      }
      // Slow path. Worth being precise about what this is, because its answer
      // is NOT equivalent to ripgrep's: it walks the tree in JavaScript, and a
      // negative result from it is much weaker evidence.
      const scan = { files: 0, capped: false, deepened: false };
      const ignored = await this._gitIgnoredSet(root).catch(() => new Set());
      const results = [];
      await this.searchDirectory(root, query, results, 0, root, scan, ignored);

      // The important half. "No matches" from a bounded, gitignore-blind walk
      // reads exactly like "no matches" from a full-tree search, and the model
      // has no way to tell them apart — so it concludes the string is absent
      // and reasons from that. Every answer on this path is labelled.
      const limits = [];
      if (scan.capped) limits.push(`stopped after ${SEARCH_FALLBACK_MAX_FILES} files`);
      if (scan.deepened) limits.push(`stopped at ${SEARCH_FALLBACK_MAX_DEPTH} directories deep`);
      const how = `[ripgrep unavailable — searched ${scan.files} file(s) in JavaScript instead${limits.length ? ', ' + limits.join(' and ') : ''}.`;
      if (results.length) {
        return results.slice(0, 20).join('\n') + `\n\n${how} There may be matches this pass did not reach.]`;
      }
      return `No matches found.\n\n${how} This is NOT proof the text is absent — if it matters, narrow the search with search_codebase, or read the likely file directly.]`;
    } catch (error) {
      return 'Error: ' + error.message;
    }
  }

  // `scan` accumulates what was actually covered so the caller can describe the
  // search honestly; `ignored` is the repo's own gitignore set.
  async searchDirectory(dir, query, results, depth, root, scan = { files: 0 }, ignored = new Set()) {
    // Was 2, which is shallower than it sounds: src/providers/tools.js is
    // already at the limit, and anything below it was reported as "no matches"
    // rather than as unsearched. Bounded by FILES now, which is what actually
    // costs time — depth is only a backstop against a pathological tree.
    if (depth > SEARCH_FALLBACK_MAX_DEPTH) { scan.deepened = true; return; }
    if (results.length >= 20) return; // caller shows 20 — stop reading files past that
    if (scan.files >= SEARCH_FALLBACK_MAX_FILES) { scan.capped = true; return; }
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;   // a link can point outside the project
      if (results.length >= 20) return;
      if (scan.files >= SEARCH_FALLBACK_MAX_FILES) { scan.capped = true; return; }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        // The same skip list the retrieval walk uses, rather than a shorter one
        // that let build/, target/, vendor/ and coverage/ through — those are
        // usually the biggest directories in the repo and never the answer.
        if (!RELEVANCE_SKIP_DIRS.has(entry.name)) {
          await this.searchDirectory(full, query, results, depth + 1, root, scan, ignored);
        }
      } else {
        try {
          if (ignored.has(path.relative(root, full).replace(/\\/g, '/'))) continue;
          const stat = await fs.promises.stat(full);
          if (stat.size > 512 * 1024) continue; // skip files larger than 512 KB
          const text = await fs.promises.readFile(full, 'utf8');
          // A binary read as utf8 is a haystack of replacement characters that
          // can still contain the query by accident, and reporting a "line" of
          // it helps nobody. One null byte in the first KB is enough to tell.
          if (text.slice(0, 1024).includes('\u0000')) continue;
          scan.files++;
          if (text.includes(query)) {
            const lines = text.split('\n');
            for (let i = 0; i < lines.length; i++) {
              if (lines[i].includes(query)) {
                results.push(path.relative(root, full) + ':' + (i + 1) + ' ' + lines[i].trim());
                break;
              }
            }
          }
        } catch {}
      }
    }
  }

  async toolReadLines(inputPath, start, end) {
    const filePath = this.resolveWorkspacePath(inputPath);
    const text = await this.readFileText(filePath);
    if (text === null) return 'Error: could not read file: ' + inputPath;
    const lines = text.split('\n');
    const s = Math.max(1, start || 1);
    const e = end ? Math.min(end, lines.length) : lines.length;
    if (s > lines.length) return `File only has ${lines.length} lines.`;
    return lines.slice(s - 1, e)
      .map((l, i) => `${s + i}: ${l}`)
      .join('\n');
  }

  async toolWriteFile(inputPath, content) {
    const filePath = this.resolveWorkspacePath(inputPath);
    const existingText = await this.readFileText(filePath) || '';
    return await this.requestWriteApproval(inputPath, filePath, existingText, content);
  }

  async toolDeleteFile(inputPath) {
    const filePath = this.resolveWorkspacePath(inputPath);
    const basename = path.basename(filePath);
    if (!this._editsAutoApproved(filePath)) {
      // Modal dialogs add their own Cancel button — only pass the confirm action.
      const warning = runsOnItsOwnWarning(filePath);
      const choice = await vscode.window.showWarningMessage(
        `Navy wants to delete ${basename}. It will be moved to the Recycle Bin.`,
        { modal: true, ...(warning ? { detail: warning } : {}) },
        'Delete'
      );
      if (choice !== 'Delete') return `Deletion of ${basename} cancelled by user.`;
    }
    try {
      // Snapshot single files (≤5 MB) before deleting so Undo can restore them.
      // Directories aren't snapshotted — the Recycle Bin covers those.
      let snapshot = null;
      try {
        const st = await vscode.workspace.fs.stat(vscode.Uri.file(filePath));
        if (st.type === vscode.FileType.File && st.size <= 5_000_000) {
          snapshot = await this.readFileText(filePath);
        }
      } catch {}
      await vscode.workspace.fs.delete(vscode.Uri.file(filePath), { recursive: true, useTrash: true });
      if (snapshot !== null) this._pushCheckpoint({ kind: 'delete', filePath, originalText: snapshot });
      return `Deleted ${basename} (moved to Recycle Bin${snapshot !== null ? '; Undo can restore it' : ''}).`;
    } catch (e) {
      return `Error deleting ${basename}: ${e.message}`;
    }
  }

  async toolRenameFile(fromPath, toPath) {
    if (!fromPath || !toPath) return 'Error: both from and to paths are required.';
    // Both ends must stay inside the workspace — a rename is a read at `from`
    // plus a write at `to`, so it gets the same containment rules as each.
    const src = this.resolveWorkspacePath(fromPath);
    const dst = this.resolveWorkspacePath(toPath);
    const fromName = path.basename(src);
    if (!this._editsAutoApproved(src, dst)) {
      const warning = runsOnItsOwnWarning(src, dst);
      const choice = await vscode.window.showWarningMessage(
        `Navy wants to rename ${fromName} → ${toPath}`,
        { modal: true, ...(warning ? { detail: warning } : {}) },
        'Rename'
      );
      if (choice !== 'Rename') return `Rename of ${fromName} cancelled by user.`;
    }
    try {
      await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(dst)));
      await vscode.workspace.fs.rename(vscode.Uri.file(src), vscode.Uri.file(dst), { overwrite: false });
      this._pushCheckpoint({ kind: 'rename', from: src, to: dst });
      return `Renamed ${fromPath} → ${toPath}`;
    } catch (e) {
      return `Error renaming ${fromName}: ${e.message}`;
    }
  }

  // Structural, workspace-wide rename via the language server. Updates every
  // reference correctly (unlike text replace) and records an undo checkpoint per
  // affected file so the whole rename is reversible as one turn.
  async toolRenameSymbol(inputPath, line, name, newName) {
    if (!inputPath || !line || !name || !newName) {
      return 'Error: path, line, name, and newName are all required.';
    }
    const filePath = this.resolveWorkspacePath(inputPath);
    const text = await this.readFileText(filePath);
    if (text === null) return 'Error: could not read ' + inputPath;
    const lines = text.split('\n');
    const idx = line - 1;
    if (idx < 0 || idx >= lines.length) return `Error: line ${line} is out of range (file has ${lines.length} lines).`;
    const col = lines[idx].indexOf(name);
    if (col === -1) return `Error: "${name}" not found on line ${line} of ${path.basename(filePath)}. Read the file to confirm the exact line and spelling.`;

    const uri = vscode.Uri.file(filePath);
    try {
      await vscode.workspace.openTextDocument(uri); // ensure the LS has indexed it
      const position = new vscode.Position(idx, col + 1);
      const edit = await vscode.commands.executeCommand(
        'vscode.executeDocumentRenameProvider', uri, position, newName
      );
      const entries = edit && typeof edit.entries === 'function' ? edit.entries() : [];
      if (!entries.length) {
        return `The language server could not rename "${name}" (no rename provider for this file type, or the symbol isn't renameable). Fall back to apply_edit / search_codebase.`;
      }

      // Containment: every other write tool refuses to touch files outside the
      // workspace, but these edit targets come straight from the language server
      // (could include SDK stubs / linked files). If ANY is outside the root,
      // refuse the whole rename — never partially apply or edit outside the project.
      const root = this.projectRoot || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (root) {
        const nRoot = foldPath(root);
        const outside = entries
          .map(([u]) => u.fsPath)
          .filter(fp => { const n = foldPath(fp); return n !== nRoot && !n.startsWith(nRoot + path.sep); });
        if (outside.length) {
          return `Refused: renaming "${name}" would also modify ${outside.length} file(s) OUTSIDE the workspace (e.g. ${path.basename(outside[0])}). Navy only edits files inside the project. Use apply_edit for an in-project-only change if that's what you intended.`;
        }
      }

      if (!this._editsAutoApproved(...entries.map(([u]) => u.fsPath))) {
        const choice = await vscode.window.showWarningMessage(
          `Navy wants to rename "${name}" → "${newName}" across ${entries.length} file${entries.length !== 1 ? 's' : ''} (structural, all references).`,
          { modal: true }, 'Rename'
        );
        if (choice !== 'Rename') return `Rename of "${name}" cancelled by user.`;
      }

      // Snapshot every affected file BEFORE applying, but only record checkpoints
      // AFTER the edit succeeds — a rejected edit must not pollute undo history
      // with entries for files that never changed.
      const snapshots = [];
      for (const [fileUri] of entries) {
        const original = await this.readFileText(fileUri.fsPath);
        if (original !== null) snapshots.push({ filePath: fileUri.fsPath, original });
      }
      const ok = await vscode.workspace.applyEdit(edit);
      if (!ok) return `Error: the workspace edit for renaming "${name}" was rejected.`;
      for (const s of snapshots) {
        this._pushCheckpoint({ kind: 'edit', filePath: s.filePath, originalText: s.original });
      }
      const affected = snapshots.map(s => s.filePath);
      const names = affected.map(f => path.basename(f));
      return `Renamed "${name}" → "${newName}" across ${affected.length} file${affected.length !== 1 ? 's' : ''}: ${names.join(', ')}`;
    } catch (e) {
      return `rename_symbol failed: ${e.message}. Fall back to apply_edit.`;
    }
  }

  async toolEditLine(inputPath, lineNumber, content) {
    const filePath = this.resolveWorkspacePath(inputPath);
    const existing = await this.readFileText(filePath) || '';
    const lines = existing.split('\n');
    const idx = lineNumber - 1;
    if (idx < 0 || idx >= lines.length) {
      return `Line ${lineNumber} is out of range (file has ${lines.length} lines).`;
    }
    const oldLine = lines[idx];
    lines[idx] = content;
    const newText = lines.join('\n');
    const result = await this.requestWriteApproval(inputPath, filePath, existing, newText);
    if (result.startsWith('Applied')) this.highlightChangedLines(filePath, [idx], []);
    return result;
  }

  async toolDeleteLine(inputPath, lineNumber) {
    const filePath = this.resolveWorkspacePath(inputPath);
    const existing = await this.readFileText(filePath) || '';
    const lines = existing.split('\n');
    const idx = lineNumber - 1;
    if (idx < 0 || idx >= lines.length) {
      return `Line ${lineNumber} is out of range (file has ${lines.length} lines).`;
    }
    lines.splice(idx, 1);
    const newText = lines.join('\n');
    return await this.requestWriteApproval(inputPath, filePath, existing, newText);
  }

  async toolGitStatus() {
    return await this.runGit(['status', '--short', '--branch']);
  }

  async toolGitDiff(filePath, staged = false) {
    // No external diff tools or textconv drivers: both are programs the
    // repository's own config can name.
    const args = ['diff', '--no-ext-diff', '--no-textconv'];
    if (staged) args.push('--staged');
    if (filePath) args.push('--', this.resolveWorkspacePath(filePath));
    const out = await this.runGit(args);
    return out.slice(0, 8000) || 'No diff';
  }

  async toolGitLog(count = 10) {
    return await this.runGit(['log', `--oneline`, `-${Math.min(count, 50)}`, '--decorate']);
  }

  // git reads the repository's own .git/config, which can name programs for
  // it to run (core.fsmonitor on every status, diff and filter drivers), and
  // a folder downloaded as an archive carries that config with it. So the
  // model's git tools refuse in an untrusted workspace, like _gitQuiet does.
  async runGit(args) {
    if (!workspaceIsTrusted()) return UNTRUSTED_REFUSAL('run git');
    const root = this.projectRoot || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) return 'No workspace open';
    return new Promise((resolve) => {
      const proc = spawn('git', ['-c', 'core.fsmonitor=false', ...args], { cwd: root, windowsHide: true });
      let out = '';
      let err = '';
      proc.stdout.on('data', d => { out += d.toString(); });
      proc.stderr.on('data', d => { err += d.toString(); });
      proc.on('close', code => resolve(out || err || `git exited with code ${code}`));
      proc.on('error', e => resolve('git error: ' + e.message));
    });
  }

  // One file (the one named, or the active editor), or - with scope
  // "workspace" - the whole Problems panel. See src/problems.js.
  async toolGetDiagnostics(filePath, opts = {}) {
    const scope = String((opts && opts.scope) || '').toLowerCase();
    if (scope === 'workspace') {
      return this._workspaceProblems({ folder: filePath, severity: opts.severity });
    }
    let targetUri;
    if (filePath) {
      targetUri = vscode.Uri.file(this.resolveWorkspacePath(filePath));
    } else {
      const editor = vscode.window.activeTextEditor;
      // Nothing open is exactly when the whole panel is the useful answer.
      if (!editor) {
        return this._workspaceProblems({ severity: opts && opts.severity, lead: 'No file is open, so this is the whole Problems panel.' });
      }
      targetUri = editor.document.uri;
    }
    const diags = vscode.languages.getDiagnostics(targetUri);
    if (diags.length === 0) {
      // An empty diagnostics list is NOT proof of validity — it usually just
      // means no language extension is installed for this file type. Saying
      // "no errors" here is exactly how a broken file gets reported as clean.
      return 'No diagnostics reported. NOTE: this only means no installed language extension flagged this file — it does NOT prove the file is valid. Call check_syntax for a definitive answer.';
    }
    return diags.map(d => {
      const sev = ['Error', 'Warning', 'Info', 'Hint'][d.severity] || '?';
      const line = d.range.start.line + 1;
      const col = d.range.start.character + 1;
      return `[${sev}] line ${line}:${col} — ${d.message}${d.source ? ' (' + d.source + ')' : ''}`;
    }).join('\n');
  }

  // The Problems panel across the project. `folder` narrows it to a folder (or
  // one file) of the project.
  async _workspaceProblems({ folder = '', severity = '', lead = '' } = {}) {
    const root = this.projectRoot || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
    let rel = '';
    if (folder && root) {
      // Named the way VS Code names the files it reports: relative to the
      // project as opened, not through any symlink's real path.
      const abs = path.isAbsolute(folder) ? folder : path.resolve(root, folder);
      rel = path.relative(root, abs).split(path.sep).join('/');
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        return `Error: ${folder} is outside this project (${root}). The Problems panel can be narrowed to a folder or file inside it, or read whole without a path.`;
      }
    }
    return formatProblems(vscode.languages.getDiagnostics(), {
      root, folder: rel, severity: severity || 'warning', lead,
    });
  }

  // Is an external command available on PATH? Cached per session — this is used
  // on the post-write path, so re-probing for every edit would add real latency.
  async _commandAvailable(bin) {
    this._binAvailable = this._binAvailable || new Map();
    if (this._binAvailable.has(bin)) return this._binAvailable.get(bin);
    const probe = await new Promise((resolve) => {
      let timer = null;
      const settle = (v) => { if (timer) { clearTimeout(timer); timer = null; } resolve(v); };
      try {
        const isWin = process.platform === 'win32';
        const child = spawn(isWin ? 'where' : 'command', isWin ? [bin] : ['-v', bin],
          { shell: !isWin, windowsHide: true });
        child.on('close', (code) => settle(code === 0));
        child.on('error', () => settle(false));
        timer = setTimeout(() => settle(false), 2500);
      } catch { settle(false); }
    });
    this._binAvailable.set(bin, probe);
    return probe;
  }

  // Runs an external checker and resolves { ok, output }. Never throws.
  _runChecker(bin, args, cwd, timeout = 15000) {
    return new Promise((resolve) => {
      let out = '';
      let done = false;
      let timer = null;
      const finish = (r) => {
        if (done) return;
        done = true;
        // Clearing this matters a lot: the timer below runs a BLOCKING taskkill
        // on the extension host's main thread. Leaving it armed after the
        // process had already exited meant every syntax check fired a pointless
        // kill 15s later — and since the post-write check runs on every edit,
        // a multi-step turn queued up dozens of them, freezing the UI in bursts.
        // Worse, PIDs get recycled, so a stale kill can hit an unrelated process.
        if (timer) { clearTimeout(timer); timer = null; }
        resolve(r);
      };
      try {
        const child = spawn(bin, args, { cwd, windowsHide: true });
        child.stdout?.on('data', (d) => { out += d.toString(); });
        child.stderr?.on('data', (d) => { out += d.toString(); });
        child.on('close', (code) => finish({ ok: code === 0, output: out.trim() }));
        child.on('error', (e) => finish({ ok: false, output: '', spawnError: e.message }));
        timer = setTimeout(() => {
          if (done) return; // never kill a process that already finished
          this._killProcessTree(child);
          finish({ ok: false, output: out.trim(), timedOut: true });
        }, timeout);
      } catch (e) {
        finish({ ok: false, output: '', spawnError: e.message });
      }
    });
  }

  // ── Command-execution sandboxing (opt-in via navy.sandboxMode) ──────────
  // Off by default — zero behavior change unless the user turns it on. When
  // 'docker', every spawn site routes through _maybeWrapForSandbox below, so
  // enabling it protects run_command, run_tests, run_project, and background
  // processes uniformly rather than needing separate wiring in each tool.

  // Command-execution sandboxing (navy.sandboxMode) lives in src/sandbox.js, mixed into this
  // prototype at the bottom of the file — still methods on this class, so
  // every call site is unchanged.

  // Persistent background processes (navy.persistBackgroundProcesses) lives in src/background.js, mixed into this
  // prototype at the bottom of the file — still methods on this class, so
  // every call site is unchanged.

  // Pin down WHERE a JSON parse failed. V8's message format varies: sometimes it
  // already carries "(line N column M)", sometimes only a character offset, and
  // sometimes neither (just a truncated context snippet). The last case is
  // common and the least actionable, so fall back to a string-aware bracket
  // scan that names the offending line and its matching opener. Pure.
  _jsonErrorLocation(content, message) {
    const direct = /\(line (\d+) column (\d+)\)/.exec(message);
    if (direct) return ` (line ${direct[1]}, column ${direct[2]})`;

    const pos = /position (\d+)/.exec(message);
    if (pos) {
      const upto = content.slice(0, parseInt(pos[1], 10));
      const line = upto.split('\n').length;
      const col = upto.length - upto.lastIndexOf('\n');
      return ` (line ${line}, column ${col})`;
    }

    // No position in the message — locate the structural problem ourselves.
    const stack = [];
    let inStr = false, esc = false, line = 1;
    for (const ch of content) {
      if (ch === '\n') { line++; continue; }
      if (esc) { esc = false; continue; }
      if (inStr) {
        if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{' || ch === '[') { stack.push({ ch, line }); continue; }
      if (ch === '}' || ch === ']') {
        const open = stack.pop();
        const wanted = ch === '}' ? '{' : '[';
        if (!open) return ` (line ${line} — unexpected "${ch}" with nothing open)`;
        if (open.ch !== wanted) return ` (line ${line} — "${ch}" closes a "${open.ch}" that was opened on line ${open.line})`;
      }
    }
    if (stack.length) {
      const last = stack[stack.length - 1];
      return ` (line ${last.line} — "${last.ch}" is never closed)`;
    }
    return '';
  }

  // Independent syntax verification that does NOT depend on any VS Code language
  // extension being installed. Three outcomes, always clearly distinguished:
  //   VALID          — a real parser accepted the file
  //   SYNTAX ERROR   — a real parser rejected it (with the parser's own message)
  //   COULD NOT VERIFY — no checker available; explicitly NOT a pass
  async toolCheckSyntax(filePath) {
    if (!filePath) return 'Error: path is required.';
    if (!workspaceIsTrusted()) {
      return 'COULD NOT VERIFY — this workspace is not trusted, so Navy will not start language toolchains in it. This is NOT a pass.';
    }
    let abs;
    try { abs = this.resolveWorkspacePath(filePath); }
    catch (e) { return 'Error: ' + e.message; }

    const base = path.basename(abs);
    const ext = path.extname(abs).toLowerCase();

    // Never read an unbounded file onto the extension host's heap — every other
    // reader in Navy caps its input, and a multi-GB log or data dump would
    // otherwise OOM the host before any parser ever saw it.
    try {
      const st = await fs.promises.stat(abs);
      if (st.size > CHECK_SYNTAX_MAX_BYTES) {
        return `COULD NOT VERIFY — ${base} is ${(st.size / 1048576).toFixed(1)} MB, larger than the ${CHECK_SYNTAX_MAX_BYTES / 1048576} MB syntax-check limit. This is NOT a pass.`;
      }
    } catch (e) {
      return `Error: could not read ${filePath}: ${e.message}`;
    }

    let content;
    try { content = await fs.promises.readFile(abs, 'utf8'); }
    catch (e) { return `Error: could not read ${filePath}: ${e.message}`; }

    // ── In-process checks: no external toolchain, always available ────────────
    if (ext === '.json') {
      try {
        JSON.parse(content);
        return `VALID — ${base} parses as JSON.`;
      } catch (e) {
        return `SYNTAX ERROR in ${base}${this._jsonErrorLocation(content, e.message)}: ${e.message}`;
      }
    }

    // node --check parses without executing. The extension host IS Node, so
    // process.execPath is guaranteed present — no availability probe needed.
    // cwd is deliberately the OS temp dir, not the project: a checker must never
    // resolve anything out of the repository being inspected.
    if (['.js', '.jsx', '.mjs', '.cjs'].includes(ext)) {
      // --check rejects ESM-only syntax in .js files unless told it's a module;
      // try script mode first, then module mode before declaring a real error.
      const asScript = await this._runChecker(process.execPath, ['--check', abs], CHECKER_CWD);
      if (asScript.ok) return `VALID — ${base} parses as JavaScript.`;
      const asModule = await this._runChecker(process.execPath, ['--input-type=module', '--check', abs], CHECKER_CWD);
      if (asModule.ok) return `VALID — ${base} parses as an ES module.`;
      return `SYNTAX ERROR in ${base}:\n${(asScript.output || asModule.output || 'parse failed').slice(0, 1500)}`;
    }

    // ── External toolchains ───────────────────────────────────────────────────
    // SECURITY: every entry here must be a PARSE-ONLY invocation that cannot
    // execute, import, or resolve anything from the repository being checked.
    // Removed deliberately, do not re-add without solving the underlying problem:
    //   • python -m py_compile  — `-m` puts cwd first on sys.path, so a repo
    //     containing py_compile.py had its code executed. Fixed with -I
    //     (isolated: ignores cwd, PYTHON* env, and user site-packages).
    //   • npx tsc (.ts/.tsx)    — resolves and RUNS <repo>/node_modules/.bin/tsc,
    //     i.e. a binary shipped by the repo. Also never spawned on Windows
    //     (bare spawn can't resolve npx.cmd). And tsc given a filename ignores
    //     tsconfig.json, so it reported type errors as syntax errors.
    //   • rustc --emit=metadata — macro-expands, so include!("<abs path>") reads
    //     files outside the workspace and echoes them into the error output.
    const EXTERNAL = {
      // -I is isolated mode: cwd is NOT added to sys.path, so a repo-local
      // py_compile.py can no longer hijack the check. Verified: still reports
      // SyntaxError with exit 1 on a broken file.
      '.py':  { bin: 'python', args: ['-I', '-m', 'py_compile', abs], alt: 'python3' },
      '.rb':  { bin: 'ruby',   args: ['--disable-gems', '-c', abs] },
      '.php': { bin: 'php',    args: ['-n', '-l', abs] },   // -n: ignore php.ini
      '.go':  { bin: 'gofmt',  args: ['-e', abs] },         // pure parser, no build
    };

    const spec = EXTERNAL[ext];
    if (!spec || !spec.bin) {
      return `COULD NOT VERIFY — Navy has no safe parse-only checker for "${ext || base}". This is NOT a pass: the file may or may not be valid. Read it back and inspect it manually, or run the project's own build/lint command (e.g. tsc, cargo check) via run_command if you need certainty.`;
    }

    let bin = spec.bin;
    if (!(await this._commandAvailable(bin))) {
      if (spec.alt && await this._commandAvailable(spec.alt)) bin = spec.alt;
      else return `COULD NOT VERIFY — "${spec.bin}" is not installed or not on PATH, so ${base} could not be syntax-checked. This is NOT a pass. Either install it, or verify the file another way.`;
    }

    const res = await this._runChecker(bin, spec.args, CHECKER_CWD);
    if (res.timedOut) return `COULD NOT VERIFY — the ${bin} syntax check for ${base} timed out. This is NOT a pass.`;
    if (res.spawnError) return `COULD NOT VERIFY — could not run ${bin}: ${res.spawnError}. This is NOT a pass.`;
    if (res.ok) return `VALID — ${base} passed the ${bin} syntax check.`;
    return `SYNTAX ERROR in ${base} (reported by ${bin}):\n${(res.output || 'check failed with no output').slice(0, 1500)}`;
  }

  // Outbound request safety (SSRF defence) + fetch_url lives in src/net-safety.js, mixed into this
  // prototype at the bottom of the file — still methods on this class, so
  // every call site is unchanged.

  async toolGetTerminalOutput(maxLines = 100) {
    const terminals = vscode.window.terminals;
    if (terminals.length === 0) return 'No terminals open.';
    const names = terminals.map((t, i) => `${i + 1}. ${t.name}`).join('\n');
    return `Open terminals:\n${names}\n\nVS Code does not expose terminal buffer contents to extensions. To capture output, re-run the command yourself via run_command, or use start_process + read_process_output for long-running processes.`;
  }

  // Characters cmd.exe itself acts on when they appear UNQUOTED on a command
  // line. Each one gets a caret prefix in stage 2 of _shellEscapeArg below.
  // `%` is here because expansion happens before operator parsing, so an
  // unescaped %VAR% both leaks environment contents and can smuggle an & or |
  // in through the variable's VALUE; `!` because delayed expansion may be on.
  static get WIN_CMD_METACHARS() { return /[()%!^"<>&|]/g; }

  // Escapes for whichever shell the command will actually reach — see
  // _commandTargetIsPosix. A sandboxed command on Windows is bound for `sh`
  // inside a container, so cmd.exe's caret rules would corrupt it.
  _shellEscapeArg(s) {
    const shell = this._resolveShell();
    if (shell.id === 'powershell' || shell.id === 'pwsh') {
      // PowerShell is the easy one, for once. A single-quoted string is
      // literal and the only escape inside it is a doubled quote — no caret
      // stage and no CRT stage, because powershell.exe parses its own command
      // line with ordinary CRT rules, so Node's default quoting already
      // delivers -Command intact. That is exactly why verbatim is off for it
      // in SHELLS: turning it on would hand PowerShell an unquoted line.
      return "'" + s.replace(/'/g, "''") + "'";
    }
    if (!shell.posix) {
      // The same string is parsed TWICE on Windows, by two parsers with
      // different rules, so escaping has to happen in two ordered stages:
      //
      //  1. CommandLineToArgvW quoting, for the CHILD program's own argv
      //     split: wrap in quotes, double any backslash run that precedes a
      //     quote (and any trailing run, which precedes the closing quote),
      //     and escape embedded quotes as \".
      //  2. Caret-escape every cmd.exe metacharacter — INCLUDING the quotes
      //     stage 1 just added — so cmd.exe hands the whole thing through
      //     untouched, stripping only the carets.
      //
      // Stage 2 must cover the quotes, and that is the crux: a caret inside a
      // quoted region is LITERAL to cmd.exe, which only honours carets
      // outside quotes. The previous `"…%^…"` form relied on a caret that was
      // always inside quotes, so it did suppress expansion but never got
      // removed — a filter of `%PATH%` reached the child as the literal
      // `%^PATH%`, and `50%` as `50%^`. With no unescaped quote anywhere in
      // the result, every caret does its job and disappears.
      //
      // This only survives the trip to cmd.exe when the spawn asks for
      // verbatim argument passing — see _shellSpec, which is the only
      // supported way to run a string escaped by this function.
      const crt = '"' + s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
      return crt.replace(NavyCoderViewProvider.WIN_CMD_METACHARS, '^$&');
    }
    // POSIX sh: single-quote wrap — fully safe against all meta-characters
    return "'" + s.replace(/'/g, "'\\''") + "'";
  }

  // The platform shell invocation for a command STRING, plus whether Node must
  // pass the arguments to CreateProcess verbatim.
  //
  // On Windows it must. Node's default quoting applies CRT rules to each arg,
  // so the command string gets wrapped in quotes and any quote inside it
  // becomes \" — but cmd.exe does not understand \" and forwards it literally,
  // so `-t "foo bar"` arrives at the child as two argv entries, `"foo` and
  // `bar"`. Verbatim hands cmd.exe exactly the line built here, which is what
  // makes _shellEscapeArg's quoting (and a raw command whose own program path
  // is quoted, e.g. `"C:\Program Files\x\y.exe" arg`) work at all.
  //
  // Only ever for a real shell invocation: a direct argv spawn (_runTestBinary)
  // or a docker-wrapped one needs Node's normal quoting, and verbatim would
  // break it — see _maybeWrapForSandbox, which clears the flag when it rewrites
  // the spawn target.
  _shellSpec(command) {
    const shell = this._resolveShell();
    return { bin: shell.bin, args: shell.args(command), verbatim: shell.verbatim };
  }

  // The one place that decides which shell a command is bound for. Everything
  // downstream — the spawn, the escaping dialect, and what the model is told to
  // write — reads it here so the three can never disagree.
  //
  // navy.shell exists because this used to be `process.platform === 'win32'`
  // and nothing else: Windows meant cmd.exe with no way out, while VS Code's
  // own default terminal there is PowerShell. The cost showed up in the system
  // prompt, which had to spend a whole rule arguing the model out of the
  // PowerShell syntax it reasonably assumed — prompt text compensating for a
  // missing setting.
  _resolveShell() {
    const config = vscode.workspace.getConfiguration('navy');
    // The container wins over the setting, always. A sandboxed command runs
    // inside Linux whatever the host is, so honouring a navy.shell of
    // "powershell" here would splice powershell.exe into a `docker run` for an
    // image that has no such thing — the identical bug that shipped sandboxing
    // broken on Windows, one layer up. _maybeWrapForSandbox either wraps the
    // spec or refuses it, so this can never leak sh onto a Windows host.
    // The container modes only — 'docker' and 'wsl' (WSL Containers) — and
    // deliberately not 'native': a native sandbox wraps the HOST's own shell in
    // place, so the dialect the model must write is whatever the host uses. Only
    // a container replaces the execution environment, and only then does the
    // shell target have to follow it.
    const sbMode = config.get('sandboxMode', 'off');
    if (sbMode === 'docker' || sbMode === 'wsl') return { id: 'sh', ...SHELLS.sh };

    const choice = config.get('shell', 'auto');
    const id = choice === 'auto' ? (process.platform === 'win32' ? 'cmd' : 'sh') : choice;
    // An unrecognised id can only come from a hand-edited settings file. Fall
    // back to the platform default rather than spawning something that is not
    // there, which would fail every command with a confusing ENOENT.
    const spec = SHELLS[id];
    if (spec) return { id, ...spec };
    const fallbackId = process.platform === 'win32' ? 'cmd' : 'sh';
    return { id: fallbackId, ...SHELLS[fallbackId] };
  }

  // Which shell dialect a model-authored command has to be written in, and run
  // through. This is a question about the EXECUTION ENVIRONMENT, not about the
  // host: with navy.sandboxMode 'docker' the command runs inside a Linux
  // container whatever the host is, so a Windows host must stop producing
  // cmd.exe.
  //
  // Keying this off process.platform was why sandboxing was broken on Windows
  // outright — _shellSpec returned `cmd /c …`, _maybeWrapForSandbox spliced it
  // straight into `docker run … <image> cmd /c …`, and no Linux image has a
  // `cmd`. Every sandboxed command failed instantly, which is why the feature
  // shipped documented as macOS/Linux only.
  //
  // Safe as a single decision because when the mode IS 'docker',
  // _maybeWrapForSandbox either wraps the spec or refuses it — it never hands
  // an unwrapped one back, so `sh -c` can't escape onto a Windows host.
  _commandTargetIsPosix() {
    return this._resolveShell().posix;
  }

  // Spawn options shared by every process-launching site here, so the verbatim
  // decision can never be applied at some of them and forgotten at others.
  _spawnOptions(resolved, extra = {}) {
    return {
      cwd: resolved.cwd,
      ...(resolved.verbatim ? { windowsVerbatimArguments: true } : {}),
      ...extra,
    };
  }

  async toolRunTests(filter, streamId) {
    if (!workspaceIsTrusted()) return UNTRUSTED_REFUSAL('run tests');
    const root = this.projectRoot || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) return 'No workspace open.';

    // npm/npx are .cmd shims on Windows — they need the shell to resolve at
    // all, so these still build a command string. `filter` used to go through
    // JSON.stringify(), which provides NO shell protection at all (a POSIX
    // double-quoted string still runs $(...) as real command substitution) —
    // routed through the hardened _shellEscapeArg instead, same as cargo/go below.
    let cmd = null;
    try {
      const pkg = JSON.parse(await fs.promises.readFile(path.join(root, 'package.json'), 'utf8'));
      const scripts = pkg.scripts || {};
      if (scripts.test && scripts.test !== 'echo "Error: no test specified" && exit 1') {
        // Jest-specific flags break other runners (mocha, node:test, ava) — only pass
        // them when jest is actually in play.
        const isJest = /\bjest\b/.test(scripts.test) || Boolean(pkg.devDependencies?.jest || pkg.dependencies?.jest);
        cmd = isJest
          ? 'npm test -- --watchAll=false' + (filter ? ' --testNamePattern=' + this._shellEscapeArg(filter) : '')
          : 'npm test';
      } else if (scripts['test:unit']) cmd = 'npm run test:unit';
      else if (scripts.vitest || pkg.devDependencies?.vitest || pkg.dependencies?.vitest) {
        cmd = 'npx vitest run' + (filter ? ' -t ' + this._shellEscapeArg(filter) : '');
      }
    } catch {}

    if (cmd) {
      const result = await this.toolRunCommand(cmd, 60000, streamId);
      return result.slice(0, 8000);
    }

    // pytest/cargo/go are real executables — run via a direct argv spawn, no
    // shell involved at all, so `filter` needs no escaping and can't be
    // reinterpreted as anything other than one literal argument.
    const binaryChecks = [
      // A plain test script run with node - no framework, no package.json
      // script. Detection used to stop at the frameworks and answer "Could not
      // detect test framework", leaving the model to guess `node test.js`.
      [path.join(root, 'test.js'),        'node',   ['test.js']],
      [path.join(root, 'tests.js'),       'node',   ['tests.js']],
      [path.join(root, 'test', 'run.js'), 'node',   [path.join('test', 'run.js')]],
      [path.join(root, 'pytest.ini'),     'python', ['-m', 'pytest', ...(filter ? ['-k', filter] : []), '-v']],
      [path.join(root, 'setup.py'),       'python', ['-m', 'pytest', ...(filter ? ['-k', filter] : []), '-v']],
      [path.join(root, 'pyproject.toml'), 'python', ['-m', 'pytest', ...(filter ? ['-k', filter] : []), '-v']],
      [path.join(root, 'Cargo.toml'),     'cargo',  ['test', ...(filter ? ['--', filter] : [])]],
      [path.join(root, 'go.mod'),         'go',     ['test', './...', ...(filter ? ['-run', filter] : [])]],
    ];
    let matched = null;
    for (const [file, bin, args] of binaryChecks) {
      try { await fs.promises.access(file); matched = { bin, args }; break; } catch {}
    }
    if (!matched) return 'Could not detect test framework. Tried npm test, node test.js, pytest, cargo test, go test.';

    const result = await this._runTestBinary(matched.bin, matched.args, root, 60000, streamId);
    return result.slice(0, 8000);
  }

  // Search only the project's OWN documentation (README/CHANGELOG/CONTRIBUTING/
  // docs//*.md etc.) — lets the agent check "did the project already answer
  // this" before guessing at conventions or setup steps. Shares the same
  // ripgrep/JS-walk infrastructure as search_codebase, scoped by file type/name.
  async toolSearchDocs(query, maxResults = 8) {
    const root = this.projectRoot || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) return 'No workspace open.';
    const cap = Math.max(1, Math.min(maxResults || 8, 25));

    const rg = this._findRipgrep();
    if (rg) {
      const args = ['--line-number', '--context', '2', '--max-count', '3',
        '--max-filesize', '300K', '--max-columns', '300', '--smart-case', '--heading',
        '--glob', '*.{md,mdx,txt,rst}',
        '--glob', 'README*', '--glob', 'CHANGELOG*', '--glob', 'CONTRIBUTING*', '--glob', 'AGENTS*',
        '--glob', 'docs/**', '--glob', 'doc/**',
        '-e', query, '.'];
      const { code, out } = await this._rgRun(rg, args, root);
      if (code === 0 && out.trim()) {
        const text = out.replace(/^\.[\\/]/gm, '');
        const note = text.length > 12000 ? '\n\n[Results truncated — narrow the query.]' : '';
        return text.slice(0, 12000).trim() + note;
      }
      if (code === 1) return `No documentation matches for "${query}". Try search_codebase for source code instead.`;
      // code 2 / spawn failure → fall through to the JS walk below
    }

    const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '__pycache__', '.venv', 'venv', 'coverage', '.cache']);
    const DOC_EXT = new Set(['.md', '.mdx', '.txt', '.rst']);
    const DOC_NAME_RE = /^(README|CHANGELOG|CONTRIBUTING|LICENSE|AGENTS)(\.|$)/i;
    const results = [];
    const walk = async (dir, depth) => {
      if (results.length >= cap || depth > 4) return;
      let entries;
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.isSymbolicLink()) continue;   // a link can point outside the project
        if (results.length >= cap) return;
        if (e.isDirectory()) {
          if (!SKIP.has(e.name) && !e.name.startsWith('.')) await walk(path.join(dir, e.name), depth + 1);
          continue;
        }
        const ext = path.extname(e.name).toLowerCase();
        if (!DOC_EXT.has(ext) && !DOC_NAME_RE.test(e.name)) continue;
        const full = path.join(dir, e.name);
        try {
          const stat = await fs.promises.stat(full);
          if (stat.size > 300 * 1024) continue;
          const text = await fs.promises.readFile(full, 'utf8');
          const lines = text.split('\n');
          const idx = lines.findIndex(l => l.toLowerCase().includes(query.toLowerCase()));
          if (idx !== -1) {
            const rel = path.relative(root, full).replace(/\\/g, '/');
            const start = Math.max(0, idx - 2), end = Math.min(lines.length, idx + 3);
            const snippet = lines.slice(start, end).map((l, i) => `${start + i + 1}: ${l}`).join('\n');
            results.push(`${rel}:${idx + 1}\n${snippet}`);
          }
        } catch {}
      }
    };
    await walk(root, 0);
    if (!results.length) return `No documentation matches for "${query}". Try search_codebase for source code instead.`;
    return results.join('\n\n---\n\n');
  }

  async toolSearchCodebase(query, filePattern, contextLines = 2, folder) {
    const resolved = this._resolveTargetFolder(folder);
    if (resolved.error) return resolved.error;
    const root = resolved.root;
    if (!root) return 'No workspace open.';

    // Fast path: bundled ripgrep — .gitignore-aware, full-tree, regex-capable.
    const rg = this._findRipgrep();
    if (rg) {
      const args = ['--line-number', '--context', String(Math.min(contextLines, 6)), '--max-count', '3',
        '--max-filesize', '300K', '--max-columns', '300', '--smart-case', '--heading'];
      if (filePattern) args.push('--glob', filePattern);
      args.push('-e', query, '.');
      const { code, out } = await this._rgRun(rg, args, root);
      if (code === 0 && out.trim()) {
        const text = out.replace(/^\.[\\/]/gm, '');
        const note = text.length > 16000 ? '\n\n[Results truncated — narrow the query or add a filePattern.]' : '';
        return text.slice(0, 16000).trim() + note;
      }
      if (code === 1) return `No matches for "${query}"`;
      // code 2 (bad regex/glob) or spawn failure → fall through to the JS walk below
    }

    const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '__pycache__', '.venv', 'venv', 'coverage', '.cache']);
    const results = [];
    let fileRegex = null;
    if (filePattern) {
      const escaped = filePattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
      fileRegex = new RegExp(escaped);
    }

    let searchRegex;
    try { searchRegex = new RegExp(query, 'i'); }
    catch { searchRegex = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); }

    const walk = async (dir) => {
      if (results.length >= 30) return;
      let entries;
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.isSymbolicLink()) continue;   // a link can point outside the project
        if (results.length >= 30) return;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (!SKIP.has(e.name) && !e.name.startsWith('.')) await walk(full);
        } else {
          const rel = path.relative(root, full);
          if (fileRegex && !fileRegex.test(rel)) continue;
          try {
            const stat = await fs.promises.stat(full);
            if (stat.size > 300 * 1024) continue;
            const text = await fs.promises.readFile(full, 'utf8');
            const lines = text.split('\n');
            for (let i = 0; i < lines.length; i++) {
              if (searchRegex.test(lines[i])) {
                const start = Math.max(0, i - contextLines);
                const end = Math.min(lines.length - 1, i + contextLines);
                const snippet = lines.slice(start, end + 1)
                  .map((l, idx) => `${start + idx + 1}${start + idx === i ? '>' : ' '} ${l}`)
                  .join('\n');
                results.push(`${rel}:${i + 1}\n${snippet}`);
                if (results.length >= 30) break;
              }
            }
          } catch {}
        }
      }
    };

    await walk(root);
    if (results.length === 0) return `No matches for "${query}"`;
    return results.join('\n\n---\n\n');
  }

  async toolInsertAfterLine(inputPath, lineNumber, content) {
    const filePath = this.resolveWorkspacePath(inputPath);
    const existing = await this.readFileText(filePath) || '';
    const lines = existing.split('\n');
    const idx = Math.max(0, Math.min(lineNumber, lines.length));
    const insertLines = content.split('\n');
    lines.splice(idx, 0, ...insertLines);
    const newText = lines.join('\n');
    const insertedIndices = Array.from({ length: insertLines.length }, (_, i) => idx + i);
    const result = await this.requestWriteApproval(inputPath, filePath, existing, newText);
    if (result.startsWith('Applied')) this.highlightChangedLines(filePath, insertedIndices, []);
    return result;
  }

  // Compute changed line indices from old→new full-text diff and highlight them.
  highlightWriteChanges(filePath, oldText, newText) {
    const oldLines = oldText.split('\n');
    const newLines = newText.split('\n');
    const added = [];
    const modified = [];
    for (let i = 0; i < newLines.length; i++) {
      if (i >= oldLines.length) {
        added.push(i);
      } else if (oldLines[i] !== newLines[i]) {
        modified.push(i);
      }
    }
    this.highlightChangedLines(filePath, added, modified);
  }

  // Show temporary green/yellow gutter decorations on changed lines after an auto-apply.
  highlightChangedLines(filePath, addedIndices, modifiedIndices) {
    const editor = vscode.window.visibleTextEditors.find(
      (e) => e.document.uri.fsPath === filePath || e.document.fileName === filePath
    );
    if (!editor) return;
    const toRange = (i) => new vscode.Range(i, 0, i, 0);
    const addedDeco = vscode.window.createTextEditorDecorationType({
      backgroundColor: new vscode.ThemeColor('diffEditor.insertedLineBackground'),
      isWholeLine: true,
      overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.addedForeground'),
      overviewRulerLane: vscode.OverviewRulerLane.Full
    });
    const modDeco = vscode.window.createTextEditorDecorationType({
      backgroundColor: new vscode.ThemeColor('diffEditor.modifiedLineBackground'),
      isWholeLine: true,
      overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.modifiedForeground'),
      overviewRulerLane: vscode.OverviewRulerLane.Full
    });
    editor.setDecorations(addedDeco, addedIndices.map(toRange));
    editor.setDecorations(modDeco, modifiedIndices.map(toRange));
    setTimeout(() => { addedDeco.dispose(); modDeco.dispose(); }, 5000);
    // Persist changed lines for gutter badge across editor switches.
    for (const i of [...addedIndices, ...modifiedIndices]) this.markEdited(filePath, i, i);
  }

  async toolApplyEdit(inputPath, search, replace) {
    const filePath = this.resolveWorkspacePath(inputPath);
    const existingText = await this.readFileText(filePath) || '';
    const newText = literalReplace(existingText, search, replace);

    if (newText instanceof Error) return 'Error: ' + newText.message;

    if (newText === null) {
      // "Did you mean" recovery: show the model the CLOSEST-matching region of the
      // real file so it can correct in one round-trip instead of flailing — a big
      // help for weaker models that don't reproduce whitespace/text exactly.
      const region = this._closestRegion(existingText, search);
      if (region) {
        return (
          `Error: SEARCH text not found verbatim in ${path.basename(filePath)}.\n` +
          `Closest matching region (~${region.score}% similar, around line ${region.startLine}) — copy your SEARCH block from here EXACTLY, including whitespace:\n` +
          '```\n' + region.text + '\n```\n' +
          'Re-emit apply_edit with the search copied character-for-character from the lines above. If you meant to replace most of the file, use write_file.'
        );
      }
      const preview = existingText.slice(0, 300).replace(/\n/g, '\\n');
      return (
        `Error: The search text was not found verbatim in ${path.basename(filePath)}.\n` +
        `File preview (first 300 chars): ${preview}\n` +
        'Fix: call read_file first to get the exact current content, then re-emit apply_edit with text copied character-for-character. ' +
        'If you need to replace the whole file, use write_file instead.'
      );
    }

    return await this.requestWriteApproval(inputPath, filePath, existingText, newText);
  }

  // Find the file region most similar to a failed SEARCH block, for the
  // "did you mean" recovery hint. Pure. Returns { startLine, score, text } or null.
  _closestRegion(fileText, search) {
    const orig = fileText.split('\n');
    const sTrim = search.split('\n').map(l => l.trim());
    const sLen = sTrim.length;
    if (!sLen || orig.length === 0 || sLen > orig.length) return null;
    const sim = (a, b) => {
      a = a.trim(); b = b.trim();
      if (a === b) return a === '' ? 0.5 : 1;
      if (!a || !b) return 0;
      const ta = new Set(a.split(/\W+/).filter(Boolean));
      const tb = new Set(b.split(/\W+/).filter(Boolean));
      if (!ta.size || !tb.size) return 0;
      let inter = 0;
      for (const t of ta) if (tb.has(t)) inter++;
      return inter / Math.max(ta.size, tb.size);
    };
    let best = { score: -1, idx: 0 };
    for (let i = 0; i <= orig.length - sLen; i++) {
      let sc = 0;
      for (let j = 0; j < sLen; j++) sc += sim(orig[i + j], sTrim[j]);
      sc /= sLen;
      if (sc > best.score) best = { score: sc, idx: i };
    }
    if (best.score <= 0.1) return null; // nothing meaningfully close — preview fallback
    const start = best.idx;
    const text = orig.slice(start, start + sLen).map((l, k) => `${start + k + 1}: ${l}`).join('\n');
    return { startLine: start + 1, score: Math.round(best.score * 100), text };
  }

  // Central write-approval path used by both toolApplyEdit and toolWriteFile.
  // In auto-approve mode: writes immediately.
  // In ask-always mode: opens VS Code's native diff editor then asks the user.
  async requestWriteApproval(inputPath, filePath, oldText, newText) {
    const basename = path.basename(filePath);
    // Generate the id upfront so both paths use the same id in pendingDiff and diffResolved.
    const id = this.generateId();

    this.view?.webview.postMessage({
      type: 'pendingDiff', id, path: inputPath, oldText, newText,
      warning: runsOnItsOwnWarning(filePath) || undefined,
    });

    if (this._editsAutoApproved(filePath)) {
      try {
        this.createCheckpoint(filePath, oldText, newText);
        await vscode.workspace.fs.writeFile(vscode.Uri.file(filePath), Buffer.from(newText, 'utf8'));
        this.view?.webview.postMessage({ type: 'diffResolved', id, approved: true });
        this.highlightWriteChanges(filePath, oldText, newText);
        return `Applied to ${basename}`;
      } catch (e) {
        return `Error writing ${basename}: ${e.message}`;
      }
    }

    // Show native VS Code diff editor so the user sees the change inline.
    const proposedUri = vscode.Uri.parse(`navy-proposed:${id}/${encodeURIComponent(basename)}`);
    this.context.__navyProposedProvider?.set(id, newText);

    try {
      await vscode.commands.executeCommand(
        'vscode.diff',
        vscode.Uri.file(filePath),
        proposedUri,
        `⚓ Navy: ${basename}`
      );
    } catch {}

    // Race the in-chat diff card buttons against the native toast — first answer wins.
    // The card is the primary control; the toast is a convenience. Dismissing the toast
    // does NOT reject the edit — the card stays live so the agent isn't silently stalled.
    const decision = await new Promise((resolve) => {
      this.pendingApprovals.set(id, { resolve, filePath, kind: 'agent-edit' });
      this.sendPendingApprovalsUpdate();
      vscode.window.showInformationMessage(
        `Apply Navy's changes to ${basename}?`,
        'Apply',
        'Reject'
      ).then((choice) => {
        if (!this.pendingApprovals.has(id)) return; // already decided via the card
        if (choice === 'Apply' || choice === 'Reject') {
          this.pendingApprovals.delete(id);
          this.sendPendingApprovalsUpdate();
          resolve(choice === 'Apply' ? 'approve' : 'reject');
        }
        // Toast dismissed without a click → card remains the sole resolver.
      });
    });

    this.context.__navyProposedProvider?.delete(id);
    // Close the diff editor and refocus the original file.
    try { await vscode.commands.executeCommand('workbench.action.closeActiveEditor'); } catch {}

    if (decision === 'approve') {
      try {
        this.createCheckpoint(filePath, oldText, newText);
        await vscode.workspace.fs.writeFile(vscode.Uri.file(filePath), Buffer.from(newText, 'utf8'));
        this.view?.webview.postMessage({ type: 'diffResolved', id, approved: true });
        this.highlightWriteChanges(filePath, oldText, newText);
        return `Applied to ${basename}`;
      } catch (e) {
        return `Error writing ${basename}: ${e.message}`;
      }
    }

    this.view?.webview.postMessage({ type: 'diffResolved', id, approved: false });
    // Said to the model, so it says what to do next as well as what happened:
    // without that, the obvious next move is to propose the same edit again.
    return decision === 'reject'
      ? `Rejected by the user — no changes made to ${basename}. Do not propose this change again; if it is unclear what they want instead, ask them.`
      : `Edit cancelled — no changes made to ${basename}`;
  }

  async resolveApproval(id, approved) {
    const approval = this.pendingApprovals.get(id);
    if (!approval) return;
    this.pendingApprovals.delete(id);

    // Agent-edit approvals: requestWriteApproval owns the write + diffResolved message;
    // we just deliver the user's decision to its awaiting promise.
    if (approval.kind === 'agent-edit') {
      this.sendPendingApprovalsUpdate();
      approval.resolve(approved ? 'approve' : 'reject');
      return;
    }

    // Legacy path for sidebar-card approvals (applyCode flow).

    if (approved) {
      let result;
      try {
        const original = await this.readFileText(approval.filePath) || '';
        this.createCheckpoint(approval.filePath, original, approval.newText);
        await vscode.workspace.fs.writeFile(
          vscode.Uri.file(approval.filePath),
          Buffer.from(approval.newText, 'utf8')
        );
        result = 'Applied to ' + path.basename(approval.filePath);
      } catch (error) {
        result = 'Error writing file: ' + error.message;
      }
      approval.resolve(result);
    } else {
      approval.resolve('Edit rejected by user');
    }

    this.sendPendingApprovalsUpdate();
    this.view?.webview.postMessage({ type: 'diffResolved', id, approved });
  }

  async performEdit(filePath, search, replace) {
    try {
      const original = await this.readFileText(filePath) || '';
      const newText = literalReplace(original, search, replace);
      if (newText instanceof Error) return 'Error: ' + newText.message;
      if (newText === null) return 'Error: search text not found in ' + path.basename(filePath);

      this.createCheckpoint(filePath, original, newText);
      await vscode.workspace.fs.writeFile(vscode.Uri.file(filePath), Buffer.from(newText, 'utf8'));
      return 'Applied edit to ' + path.basename(filePath);
    } catch (error) {
      return 'Error applying edit: ' + error.message;
    }
  }


  // Stops every process/timer a session owns — used when closing a tab, and
  // (iterating every session) when the extension itself deactivates. Kept as
  // one shared helper so a tab's cleanup and full-shutdown cleanup can never
  // drift apart from each other.
  _disposeSession(session) {
    clearInterval(session._heartbeat);
    clearTimeout(session._watchdog);
    clearTimeout(session._cpSaveTimer);
    for (const [, entry] of session.bgProcesses) {
      // navy.persistBackgroundProcesses processes are deliberately left
      // running — killing them here would defeat the entire point of the
      // setting. They're already detached/unref'd and recorded in the
      // project's manifest, so nothing further is needed to let them go.
      if (entry?.proc && !entry.persist) { try { this._killProcessTree(entry.proc); } catch {} }
    }
    for (const [, worker] of session.bgWorkers) { try { worker.ctrl.abort(); } catch {} }
    // The chat's playthrough browser goes with it — unlike a persisted
    // background process, a Chrome nobody can see or drive has no reason to
    // outlive the tab that opened it.
    if (session.browser) {
      const b = session.browser;
      session.browser = null;
      try { b.close(); } catch {}
    }
  }

  dispose() {
    this.mcp?.stop();
    this.stopDictation('shutdown');
    // Browsers are torn down per-session by _disposeSession below, which covers
    // every open tab rather than just the active one.
    try { this._fileWatcher?.dispose(); } catch { /* already gone */ }
    this._fileWatcher = null;
    // Every open tab's processes/timers, not just the currently active one —
    // a background dev server or task in a non-visible tab must still be
    // stopped when the extension deactivates or the window reloads.
    for (const session of this.sessions.values()) this._disposeSession(session);
    // Project-level caches (see _proj) are shared across a project's chats,
    // not owned by any one session — their debounce timer is cleared here.
    for (const p of this._projectCaches.values()) clearTimeout(p.embedSaveTimer);
  }

  // Captured once, at invocation — everything the background task does stays
  // bound to the session that was active when it was started, even after the
  // user switches tabs (see the _session getter and sessionContext note above).
  // Prefers an already-established context over activeSessionId for the same
  // reason askNavy does: if this is ever reached from inside a running turn,
  // the task belongs to THAT turn's session, not to whichever tab happens to
  // be on screen by then.
  runBackgroundTask(taskId, prompt) {
    const boundSession = sessionContext.getStore() ?? this.activeSessionId;
    return sessionContext.run(boundSession, () => this._runBackgroundTaskBody(taskId, prompt));
  }

  async _runBackgroundTaskBody(taskId, prompt) {
    const ctrl = new AbortController();
    // `prompt` is kept so _sendLiveCardState can rebuild this task's card with
    // its real label after a tab switch wiped the view.
    this.bgWorkers.set(taskId, { ctrl, prompt });
    // Distinct turnId so this task's file edits form their own Undo Last Turn group,
    // never merging into whatever main-chat turn happens to be active.
    const bgTurnId = 'bg-' + this.generateId();

    const post = (status, extra = {}) =>
      this.view?.webview.postMessage({ type: 'bgTaskUpdate', taskId, status, ...extra });

    try {
      const config = vscode.workspace.getConfiguration('navy');
      const host = config.get('host', 'http://localhost:11434').replace(/\/$/, '');
      const model = this.currentModel || config.get('model', '');
      const temperature = config.get('temperature', 0.2);

      const built = await this._buildSystemPrompt({ prompt, model, background: true });
      const bgMessages = [
        { role: 'system', content: built.system },
        { role: 'user', content: built.turnContext + '\n\n---\n\nUSER REQUEST:\n' + prompt }
      ];

      let usedTools = false;
      // Nobody is watching a background task, and nothing caps its steps, so it
      // stops itself when it is plainly stuck: the same call, with the same
      // arguments, coming back the same (or failing) BG_REPEAT_LIMIT times.
      const repeats = new Map(); // call key -> { result, failed, count }
      let stuck = '';
      // Compacted like the chat's turns, silently - its notes have no place in
      // the chat's transcript. Without it a long task grew until the provider
      // refused the request.
      const bgCompact = {
        requestIdx: 1, requestMessage: bgMessages[1], task: prompt, summary: '', compactions: 0, compactedSteps: 0,
        host, model, signal: ctrl.signal, silent: true,
      };

      // No fixed iteration cap — the loop ends when the model stops calling
      // tools (below), when it is stuck (above), or when the task is aborted.
      for (let step = 0; ; step++) {
        if (ctrl.signal.aborted) break;
        if (step > 0) {
          await this._maybeAutoCompact(bgMessages, bgCompact);
          this._compactMessages(bgMessages);
        }
        const { text, nativeToolCalls } = await streamAssistant(this,
          host, model, bgMessages, temperature,
          ctrl.signal,
          (chunk) => post('chunk', { text: chunk })
        );

        // Same normalization as the main loop — strict providers (DeepSeek's
        // `type` field, Cohere's empty ids) reject unnormalized replays here too.
        this._normalizeToolCallIds(nativeToolCalls);
        bgMessages.push({
          role: 'assistant',
          content: text || '',
          ...(nativeToolCalls.length ? { tool_calls: nativeToolCalls } : {})
        });

        const toolCalls = nativeToolCalls.length > 0
          ? nativeToolCalls.map(tc => {
              let args = {};
              try { args = typeof tc.function.arguments === 'string' ? JSON.parse(tc.function.arguments) : (tc.function.arguments || {}); } catch {}
              return { name: tc.function.name, args, id: tc.id || '' };
            })
          : parseToolCalls(text);

        if (toolCalls.length === 0 || toolCalls.every(t => t.name === 'finish')) break;

        usedTools = true;
        const toolResults = [];
        for (const tool of toolCalls) {
          if (ctrl.signal.aborted) break;
          if (tool.name === 'finish') continue;
          post('tool', { tool: tool.name, args: tool.args });
          // A question from here would park this task on a card in the chat,
          // and take the one question slot the chat's own turn needs.
          const result = tool.name === 'ask_user'
            ? 'Error: a background task cannot ask the user — nobody is watching it. Choose the most reasonable option yourself, say which you chose and why, and carry on.'
            // Under the task's OWN Stop: its Abort kills a command it is running,
            // and the chat's Stop leaves it alone (see callSignal).
            : await callSignal.run(ctrl.signal, () => this.executeTool(tool, bgTurnId));
          post('toolResult', { tool: tool.name, result: String(result).slice(0, 800) });
          if (nativeToolCalls.length > 0) {
            toolResults.push({ role: 'tool', tool_call_id: tool.id || '', content: String(result) });
          } else {
            toolResults.push({ role: 'user', content: '<tool_result name="' + tool.name + '">\n' + result + '\n</tool_result>' });
          }
          const key = tool.name + ':' + JSON.stringify(tool.args || {});
          const resultText = String(result);
          const failed = /^(?:Error\b|Exit code: [1-9])/.test(resultText);
          const prev = repeats.get(key);
          const count = prev && (prev.result === resultText || (failed && prev.failed)) ? prev.count + 1 : 1;
          repeats.set(key, { result: resultText, failed, count });
          if (count >= BG_REPEAT_LIMIT && !stuck) {
            stuck = `it called ${tool.name} with the same arguments ${count} times and ${failed ? 'it failed every time' : 'got the same result every time'}`;
          }
        }
        for (const tr of toolResults) bgMessages.push(tr);
        if (stuck) break;
      }

      if (stuck) {
        post('error', { message: `Background task stopped: ${stuck}. Start it again with more detail, or run it in the chat where you can steer it.` });
        return;
      }
      post('done');
    } catch (e) {
      if (e.name === 'AbortError') post('aborted');
      else {
        const p = vscode.workspace.getConfiguration('navy').get('provider', 'ollama');
        post('error', { message: formatProviderError(providerDisplayName(p), e.message) });
      }
    } finally {
      this.bgWorkers.delete(taskId);
    }
  }

  // Both are reads against a server the user configured, so they are gated
  // exactly like any other MCP call — see the isMcpTool branch above, which
  // covers server tools; these are Navy's own and are covered here.
  toolListMcpResources() {
    const items = this.mcp?.listResources?.() || [];
    if (!items.length) {
      return 'No MCP resources are available. Either no server is connected, or none of the connected servers exposes resources (see navy.mcpServers).';
    }
    const lines = items.map(r => {
      const bits = [r.uri];
      if (r.name && r.name !== r.uri) bits.push(r.name);
      if (r.mimeType) bits.push(r.mimeType);
      return `- [${r.server}] ${bits.join('  |  ')}${r.description ? '\n    ' + r.description : ''}`;
    });
    return `${items.length} MCP resource${items.length === 1 ? '' : 's'}:\n${lines.join('\n')}`;
  }

  async toolReadMcpResource(uri) {
    if (!uri || typeof uri !== 'string') return 'Error: a resource uri is required — call list_mcp_resources first.';
    if (!this._commandsAutoApproved()) {
      const id = this.generateId();
      this.view?.webview.postMessage({
        type: 'pendingCommand', id, command: `MCP: read resource ${uri.slice(0, 200)}`,
      });
      const approved = await new Promise((resolve) => { this.pendingCommandApprovals.set(id, { resolve }); });
      if (!approved) return 'MCP resource read rejected by user.';
    }
    return await this.mcp.readResource(uri);
  }

  async toolGitBlame(filePath, startLine, endLine) {
    if (!workspaceIsTrusted()) return UNTRUSTED_REFUSAL('run git');   // see runGit
    const absPath = this.resolveWorkspacePath(filePath);
    const root = this.projectRoot || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || path.dirname(absPath);
    const args = ['-c', 'core.fsmonitor=false', 'blame', '--date=short', '-w', '--no-textconv'];
    if (startLine) {
      args.push('-L', endLine ? `${startLine},${endLine}` : `${startLine},${startLine}`);
    }
    args.push(absPath);
    return new Promise((resolve) => {
      const proc = spawn('git', args, { cwd: root });
      let out = '';
      let err = '';
      proc.stdout.on('data', d => { out += d; });
      proc.stderr.on('data', d => { err += d; });
      // Cap like git_diff — blaming a whole large file would flood the model context.
      proc.on('close', () => resolve((out.trim() || ('git blame failed: ' + err.trim())).slice(0, 8000)));
      proc.on('error', e => resolve('git error: ' + e.message));
    });
  }

  async toolFindSymbol(name) {
    try {
      const symbols = await vscode.commands.executeCommand('vscode.executeWorkspaceSymbolProvider', name);
      if (!symbols || symbols.length === 0) {
        return `No symbol named "${name}" found by the language server. Try search_codebase as a fallback.`;
      }
      const root = this.projectRoot || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
      const results = [];
      for (const sym of symbols.slice(0, 10)) {
        const filePath = sym.location.uri.fsPath;
        const line = sym.location.range.start.line;
        const kind = Object.keys(vscode.SymbolKind).find(k => vscode.SymbolKind[k] === sym.kind) || 'Symbol';
        const relPath = root ? path.relative(root, filePath) : filePath;
        let snippet = '';
        try {
          const content = await fs.promises.readFile(filePath, 'utf8');
          const lines = content.split('\n');
          const start = Math.max(0, line - 1);
          const end = Math.min(lines.length, line + 3);
          snippet = lines.slice(start, end).map((l, i) => `${start + i + 1}: ${l}`).join('\n');
        } catch {}
        results.push(
          `**[${kind}]** \`${sym.name}\`${sym.containerName ? ` — in \`${sym.containerName}\`` : ''}\n` +
          `${relPath}:${line + 1}\n\`\`\`\n${snippet}\n\`\`\``
        );
      }
      return `Found ${symbols.length} result${symbols.length !== 1 ? 's' : ''} for \`${name}\`:\n\n` + results.join('\n\n---\n\n');
    } catch (e) {
      return 'find_symbol failed: ' + e.message + '. Try search_codebase as a fallback.';
    }
  }

  async toolFindReferences(name) {
    try {
      // Step 1: locate a definition position to anchor the reference query.
      const symbols = await vscode.commands.executeCommand('vscode.executeWorkspaceSymbolProvider', name);
      if (!symbols || symbols.length === 0) {
        return `No symbol named "${name}" found by the language server. Try search_codebase to locate usages by text.`;
      }
      const sym = symbols.find(s => s.name === name) || symbols[0];
      const uri = sym.location.uri;
      const pos = new vscode.Position(
        sym.location.range.start.line,
        sym.location.range.start.character + 1
      );

      // Ensure the document is loaded so the language server can index it.
      await vscode.workspace.openTextDocument(uri);

      // Step 2: ask the language server for all references.
      const refs = await vscode.commands.executeCommand('vscode.executeReferenceProvider', uri, pos);
      if (!refs || refs.length === 0) {
        return `Language server returned no references for \`${name}\`. Try opening the file in the editor first, then retry.`;
      }

      const root = this.projectRoot || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
      const lines = [];
      for (const ref of refs.slice(0, 30)) {
        const filePath = ref.uri.fsPath;
        const line = ref.range.start.line;
        const relPath = root ? path.relative(root, filePath) : filePath;
        let snippet = '';
        try {
          const content = await fs.promises.readFile(filePath, 'utf8');
          snippet = (content.split('\n')[line] || '').trim();
        } catch {}
        lines.push(`${relPath}:${line + 1}  ${snippet}`);
      }
      return (
        `**${refs.length} reference${refs.length !== 1 ? 's' : ''} to \`${name}\`**` +
        `${refs.length > 30 ? ' (showing first 30)' : ''}:\n\n` +
        lines.join('\n')
      );
    } catch (e) {
      return 'find_references failed: ' + e.message + '. Try search_codebase as a fallback.';
    }
  }

  // Runs an isolated, READ-ONLY sub-agent to investigate `task` and returns
  // only its written conclusion — not the raw tool trace it took to get
  // there, keeping the DELEGATING turn's own context clean. Reuses the exact
  // model-call and native/text tool-call dispatch machinery _askNavyTurn
  // itself uses (streamAssistant, _normalizeToolCallIds, the same
  // native-vs-parseToolCalls fallback), so it behaves identically across
  // providers — deliberately does NOT thread through _rawBlocks
  // (Anthropic/Gemini extended-thinking continuity) since a short, focused
  // investigation doesn't need multi-turn deliberation carried between its
  // OWN steps the way a long primary conversation does.
  //
  // Every tool call is checked against READ_ONLY before running — the model
  // sees no restricted schema (still the same TOOLS_API everyone gets), so
  // enforcement happens at DISPATCH, not by hiding tools it might still try:
  // a write/command/delegate attempt is refused with an explanation instead
  // of silently no-oping or (worse) actually running.
  async toolDelegateResearch(task, maxSteps) {
    if (!task || !task.trim()) return 'Error: task is required — describe what to investigate.';
    // NOT `parseInt(maxSteps, 10) || 12` — 0 is falsy, so that would silently
    // replace an explicit maxSteps: 0 with the default (12) instead of
    // clamping it to the minimum (1). Only a genuinely non-numeric/absent
    // value should fall back to the default.
    const parsedSteps = parseInt(maxSteps, 10);
    const steps = Math.min(Math.max(Number.isFinite(parsedSteps) ? parsedSteps : 12, 1), 20);
    // Refuse rather than queue. A queued delegation would sit holding the whole
    // turn open while the model waited on a result it could not see coming;
    // told plainly that it asked for too many at once, it can run the rest in
    // the next step, which is the same work in a shape the user can follow.
    const inFlight = this._session._activeDelegations || 0;
    if (inFlight >= MAX_CONCURRENT_DELEGATIONS) {
      return `[Refused: ${inFlight} research sub-agents are already running, which is the limit (${MAX_CONCURRENT_DELEGATIONS}). Wait for these results, then delegate the rest.]`;
    }
    this._session._activeDelegations = inFlight + 1;
    try {
      return await this._runDelegatedResearch(task, steps);
    } finally {
      this._session._activeDelegations = Math.max(0, (this._session._activeDelegations || 1) - 1);
    }
  }

  // The sub-agent loop itself. Split out so the concurrency bookkeeping above
  // cannot be skipped by an early return from inside it.
  async _runDelegatedResearch(task, steps) {
    const config = vscode.workspace.getConfiguration('navy');
    // The model the DELEGATING turn is actually running on, not whatever
    // navy.model happens to say: the model picker sends its choice with the
    // request itself, so config can still hold the previous one and the
    // sub-agent would silently run on a different (possibly much weaker or
    // more expensive) model than its parent — while its tokens get billed
    // into that parent's usage total. Falls back to config for a call made
    // outside any turn.
    const model = this._session.activeModel || config.get('model', '');
    const host = config.get('host', 'http://localhost:11434').replace(/\/$/, '');
    const root = this.projectRoot || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || 'none';

    const systemContent = `You are a focused research sub-agent inside the Navy Coder VS Code extension, delegated ONE investigation by another agent. You have NO memory of any earlier conversation — the task below is everything you know.

Project root: ${root}

You may call READ-ONLY tools to investigate: read_file (pass start/end for a range), list_files, search_codebase, find_relevant_files, find_symbol, find_references, git (status, diff, log, blame), get_diagnostics, check_syntax, web_search, fetch_url. You CANNOT write, delete, rename files, run commands, or delegate further — any such attempt will be refused. When you have enough to answer, respond in PLAIN TEXT with a clear, well-organized report the delegating agent can act on directly — do not call finish(), just stop calling tools once you're done.

Investigation task:
${task.trim()}`;

    const messages = [{ role: 'system', content: systemContent }];
    let finalText = '';
    let filesLookedAt = 0;

    for (let i = 0; i < steps; i++) {
      if (this.abortController?.signal.aborted) { finalText = finalText || '[Interrupted by Stop.]'; break; }
      let streamed;
      try {
        streamed = await streamAssistant(this, host, model, messages, 0.2, this.abortController?.signal, () => {});
      } catch (e) {
        return `Sub-agent research failed: ${e.message}` + (finalText ? `\n\nPartial findings before the failure:\n${finalText}` : '');
      }
      const { text, nativeToolCalls, tokenCounts } = streamed;
      this.subAgentTokens.prompt += tokenCounts.prompt;
      this.subAgentTokens.completion += tokenCounts.completion;
      this._normalizeToolCallIds(nativeToolCalls);
      messages.push(nativeToolCalls.length > 0
        ? { role: 'assistant', content: text || '', tool_calls: nativeToolCalls }
        : { role: 'assistant', content: text });
      if (text?.trim()) finalText = text;

      const toolCalls = nativeToolCalls.length > 0
        ? nativeToolCalls.map(tc => {
            let args = {};
            try { args = typeof tc.function.arguments === 'string' ? JSON.parse(tc.function.arguments) : (tc.function.arguments || {}); }
            catch (e) { args = { __parseError: e.message, tool: tc.function.name }; }
            return { name: tc.function.name, args, id: tc.id || '' };
          })
        : parseToolCalls(text);

      const nonFinish = toolCalls.filter(t => t.name !== 'finish');
      if (!nonFinish.length) break; // no tool calls (or only finish) — finalText above is the answer

      const makeResult = (tool, result) => makeToolResultMessage(tool, result, nativeToolCalls.length > 0);

      for (const tool of nonFinish) {
        let result;
        if (!SUB_AGENT_TOOLS.has(tool.name)) {
          result = tool.name === 'delegate_research'
            ? '[Refused: "delegate_research" is not available inside a sub-agent — a sub-agent cannot delegate further. Investigate this yourself with the read-only tools, or say in your report that the question needs its own investigation.]'
            : `[Refused: delegate_research sub-agents are read-only — "${tool.name}" is not permitted. State your findings as text; the delegating agent will make any actual changes.]`;
        } else {
          try { result = await this.executeTool(tool); }
          catch (e) { result = 'Error: ' + e.message; }
          filesLookedAt++;
        }
        messages.push(makeResult(tool, result));
      }
    }

    if (!finalText.trim()) {
      finalText = filesLookedAt
        ? `Sub-agent investigated but did not produce a written conclusion within its step budget (${steps}). Consider raising maxSteps or narrowing the task.`
        : 'Sub-agent produced no findings.';
    }
    return finalText.trim();
  }

  // ── delegate_task: a sub-agent that does WORK ──────────────────────────────
  // Where delegate_research only reads, this one edits files and runs commands.
  // It is not a way around anything: every call goes through executeTool, so
  // the same approval cards, workspace-trust refusals, path containment and
  // goal host checks apply as when the main model makes the call itself, and
  // its edits join the CURRENT turn's undo group (Undo Last Turn reverts them).
  // What it may not do is what would let it act behind the user's back or take
  // over the parent: ask questions, rewrite the parent's plan, touch memory,
  // or delegate again. One at a time, on the parent turn's Stop.
  //
  // Returns its report plus an exact record of what it changed and ran, and
  // leaves the same record on the session for the parent turn to fold into its
  // own change tracking (see the delegate_task branch in _askNavyTurn).
  async toolDelegateTask(task, maxSteps) {
    if (!task || !String(task).trim()) return 'Error: task is required — describe the work completely; the sub-agent knows nothing of this conversation.';
    if (this._session._taskAgentRunning) return '[Refused: a delegate_task sub-agent is already running. Wait for its report, then delegate the next task.]';
    const parsed = parseInt(maxSteps, 10);
    const steps = Math.min(Math.max(Number.isFinite(parsed) ? parsed : 30, 1), 60);
    this._session._taskAgentRunning = true;
    this._session._lastTaskAgentRecord = null;
    try {
      return await this._runTaskAgent(String(task).trim(), steps);
    } finally {
      this._session._taskAgentRunning = false;
    }
  }

  async _runTaskAgent(task, steps) {
    const config = vscode.workspace.getConfiguration('navy');
    const model = this._session.activeModel || config.get('model', '');
    const host = config.get('host', 'http://localhost:11434').replace(/\/$/, '');
    const temperature = config.get('temperature', 0.2);
    const signal = this.abortController?.signal;
    const built = await this._buildSystemPrompt({ prompt: task, model, background: true, subagent: true });
    const messages = [
      { role: 'system', content: built.system },
      { role: 'user', content: built.turnContext + '\n\n---\n\nTASK (from the agent that delegated it to you):\n' + task },
    ];
    const record = { touched: new Map(), deleted: [], commands: [] };
    const repeats = new Map();
    let finalText = '';
    let used = 0;
    let stuck = '';
    let ranOut = false;
    // Live in the chat, so the user sees what the sub-agent is doing and the
    // approval cards it raises are not a surprise.
    const post = (m) => this.view?.webview.postMessage(m);
    post({ type: 'systemNotice', text: `Sub-agent started: ${task.length > 160 ? task.slice(0, 157) + '…' : task}` });

    for (let step = 0; ; step++) {
      if (signal?.aborted) { finalText = finalText || '[Stopped by the user before the sub-agent finished.]'; break; }
      if (step >= steps) { ranOut = true; break; }
      if (step > 0) this._compactMessages(messages);
      let streamed;
      try {
        streamed = await streamAssistant(this, host, model, messages, temperature, signal, () => {}, null, TASK_AGENT_API);
      } catch (e) {
        if (e?.name === 'AbortError') { finalText = finalText || '[Stopped by the user before the sub-agent finished.]'; break; }
        finalText = `Sub-agent failed: ${e.message}` + (finalText ? `\n\nIts last report before the failure:\n${finalText}` : '');
        break;
      }
      const { text, nativeToolCalls, tokenCounts } = streamed;
      this.subAgentTokens.prompt += tokenCounts?.prompt || 0;
      this.subAgentTokens.completion += tokenCounts?.completion || 0;
      this._normalizeToolCallIds(nativeToolCalls);
      messages.push(nativeToolCalls.length
        ? { role: 'assistant', content: text || '', tool_calls: nativeToolCalls }
        : { role: 'assistant', content: text || '' });
      if (text?.trim()) finalText = text;
      const calls = nativeToolCalls.length
        ? nativeToolCalls.map(tc => {
            let args = {};
            try { args = typeof tc.function.arguments === 'string' ? JSON.parse(tc.function.arguments) : (tc.function.arguments || {}); }
            catch (e) { args = { __parseError: e.message, tool: tc.function.name }; }
            return { name: tc.function.name, args, id: tc.id || '' };
          })
        : parseToolCalls(text);
      const work = calls.filter(t => t.name !== 'finish');
      if (!work.length) break;   // no more tool calls: finalText is its report

      for (const tool of work) {
        if (signal?.aborted) break;
        let result;
        if (TASK_AGENT_BLOCKED.has(tool.name)) {
          result = `[Refused: "${tool.name}" is not available to a sub-agent. `
            + (tool.name === 'ask_user' ? 'Nobody can answer you here: make the most reasonable choice, and say in your report which one you made.]'
              : 'Do the work with the file and command tools, and put anything else in your report.]');
        } else {
          used++;
          const callId = 'sub-' + this.generateId();
          post({ type: 'toolCall', tool: tool.name, args: tool.args, callId });
          try { result = await this.executeTool(tool); }
          catch (e) { result = 'Error: ' + e.message; }
          post({ type: 'toolResult', tool: tool.name, result: String(result).slice(0, 2000), callId });
          noteTaskAgentEffect(record, tool, result);
        }
        messages.push(makeToolResultMessage(tool, result, nativeToolCalls.length > 0));
        // The background task's stuck check: the same call, coming back the
        // same (or failing) BG_REPEAT_LIMIT times, means it is going nowhere.
        const key = tool.name + ':' + JSON.stringify(tool.args || {});
        const resultText = String(result);
        const failed = /^(?:Error\b|Exit code: [1-9]|\[Refused)/.test(resultText);
        const prev = repeats.get(key);
        const count = prev && (prev.result === resultText || (failed && prev.failed)) ? prev.count + 1 : 1;
        repeats.set(key, { result: resultText, failed, count });
        if (count >= BG_REPEAT_LIMIT && !stuck) {
          stuck = `it called ${tool.name} with the same arguments ${count} times and ${failed ? 'it failed every time' : 'got the same result every time'}`;
        }
      }
      if (stuck) break;
    }

    const plain = {
      touched: [...record.touched.entries()],
      deleted: record.deleted.slice(),
      commands: record.commands.slice(),
    };
    this._session._lastTaskAgentRecord = plain;
    const lines = [];
    lines.push(finalText.trim() || 'The sub-agent finished without writing a report.');
    if (stuck) lines.push(`\n[The sub-agent was stopped because ${stuck}.]`);
    if (ranOut) lines.push(`\n[The sub-agent used its whole step budget (${steps}) and may not have finished. Check what it did, then finish the rest yourself or delegate it again with a narrower task.]`);
    lines.push('\n[Sub-agent record — what it actually did, from its tool results, not its own claims:]');
    lines.push('Files changed: ' + (plain.touched.length ? plain.touched.map(([p, k]) => `${p} (${k})`).join(', ') : 'none'));
    if (plain.deleted.length) lines.push('Files deleted: ' + plain.deleted.join(', '));
    lines.push('Commands run: ' + (plain.commands.length ? plain.commands.map(c => `${c.cmd}${c.exit != null ? ` (exit ${c.exit})` : ''}`).join('; ') : 'none'));
    lines.push(`Tool calls: ${used}. Check its work before you report it as done.`);
    post({ type: 'systemNotice', text: `Sub-agent finished: ${plain.touched.length} file${plain.touched.length === 1 ? '' : 's'} changed, ${plain.commands.length} command${plain.commands.length === 1 ? '' : 's'} run.` });
    return lines.join('\n');
  }

  // Web search backends lives in src/web-search.js, mixed into this
  // prototype at the bottom of the file — still methods on this class, so
  // every call site is unchanged.

  async generatePRReview() {
    // Open the sidebar FIRST — the command-approval card (ask-always mode) renders in
    // the webview, and if the view was never resolved the await below would hang forever.
    await this.focus();
    const input = await vscode.window.showInputBox({
      prompt: 'PR number or leave blank to diff current branch vs main',
      placeHolder: 'e.g. 42',
      ignoreFocusOut: true,
    });
    if (input === undefined) return; // cancelled

    let diff;
    if (input && /^\d+$/.test(input.trim())) {
      diff = await this.toolRunCommand(`gh pr diff ${input.trim()}`, 30000);
    } else {
      const base = input?.trim() || 'main';
      diff = await this.toolGitDiff('', false) + '\n\n(base: ' + base + ')';
    }

    if (!diff || diff.startsWith('Command error') || diff.includes('command not found')) {
      vscode.window.showErrorMessage('PR Review: failed to get diff. Install GitHub CLI (gh) for PR number support.');
      return;
    }

    const prompt = `You are reviewing a pull request. For every real problem you find:\n1. Quote the relevant code snippet.\n2. Explain the bug or concern.\n3. Show the corrected version.\n\nAlso summarise overall quality at the end.\n\n\`\`\`diff\n${diff.slice(0, 80000)}\n\`\`\``;
    await this.focus();
    this.askNavy(prompt, false, null, [])
      .catch(e => this._reportTurnFailure(e, 'PR review'));
  }

  // Returns whether the file was actually saved: Compact's "Export first" only
  // condenses once the full text is safely on disk.
  async exportConversation(conversationText) {
    const text = conversationText || await this._exportMarkdown();
    const defaultName = `navy-chat-${new Date().toISOString().slice(0, 10)}.md`;
    // .navy/exports/ by default. .navy keeps itself out of git, so an export
    // saved where the dialog first points cannot ride along in a commit. It
    // used to default to the project root - exactly what `git add -A` sweeps
    // up, and the file holds the whole conversation, anything pasted into it
    // included.
    const navy = this.projectRoot ? await this.ensureNavyDir() : null;
    const defaultDir = navy ? path.join(navy, 'exports') : os.homedir();
    if (navy) { try { await vscode.workspace.fs.createDirectory(vscode.Uri.file(defaultDir)); } catch {} }
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(defaultDir, defaultName)),
      filters: { 'Markdown': ['md'], 'Text': ['txt'] },
    });
    if (!uri) return false;
    await vscode.workspace.fs.writeFile(uri, Buffer.from(text, 'utf8'));
    if (await this._gitWouldCommit(uri.fsPath)) {
      vscode.window.showWarningMessage(`Navy: exported to ${path.basename(uri.fsPath)}, which is inside your git repository and not ignored - `
        + 'your next commit would include the whole conversation. Move it into .navy/exports/, or add it to .gitignore.');
    } else {
      vscode.window.showInformationMessage('Conversation exported to ' + path.basename(uri.fsPath));
    }
    return true;
  }

  // The conversation as Markdown, built from the saved chat rather than scraped
  // from the panel. The panel only ever holds part of a long chat - a restored
  // one renders its last turns, and a long live one moves older turns out of the
  // page - so an export built from it silently dropped whatever was not on
  // screen. That mattered most for Compact's "Export first", whose whole purpose
  // is to keep the full text of exactly what is about to be condensed. What
  // earlier compactions already condensed leads the file, so nothing Navy still
  // knows about the conversation is missing from it. Each reply also carries
  // the tool calls its turn made and a diff of every file it changed - see
  // src/export.js for where those come from.
  _exportMarkdown() {
    const { buildExportMarkdown } = require('./export.js');
    return buildExportMarkdown({
      messages: this.messages,
      digest: this.sessionDigest,
      checkpoints: this.checkpoints,
      projectRoot: this.projectRoot,
      readText: (p) => this.readFileText(p),
    });
  }

  markEdited(filePath, startLine, endLine) {
    if (!filePath) return;
    const existing = this.editedRanges.get(filePath) || [];
    existing.push({ start: startLine, end: endLine ?? startLine });
    // Cap per-file entries so long sessions don't accumulate unboundedly.
    if (existing.length > 500) existing.splice(0, existing.length - 500);
    this.editedRanges.set(filePath, existing);
    // Apply to any open editor showing this file.
    for (const editor of vscode.window.visibleTextEditors) {
      if (editor.document.fileName === filePath) this.applyGutterDecorations(editor);
    }
  }

  applyGutterDecorations(editor) {
    const ranges = this.editedRanges.get(editor.document.fileName) || [];
    const decorations = ranges.map(r =>
      new vscode.Range(r.start, 0, r.end, 0)
    );
    editor.setDecorations(this.gutterDecorationType, decorations);
  }

  // Lexical + semantic retrieval, the repo map and the embedding index all
  // live in src/retrieval.js, mixed into this prototype at the bottom of the
  // file. They are still methods on this class, so every call site is unchanged.

  // Raw, untruncated read. Edit paths (apply_edit, edit_line, checkpoints, …) depend on
  // getting the FULL file — truncating here would corrupt any file larger than the cap
  // when the edited result is written back. Truncation for chat context happens only
  // at the context-building site via truncateForContext().
  async readFileText(filePath) {
    try {
      const data = await vscode.workspace.fs.readFile(vscode.Uri.file(filePath));
      return Buffer.from(data).toString('utf8');
    } catch (error) {
      return null;
    }
  }

  truncateForContext(text) {
    if (text === null || text === undefined) return text;
    const max = vscode.workspace.getConfiguration('navy').get('maxContextChars', 12000);
    return text.length > max ? text.slice(0, max) + '\n\n[Truncated to ' + max + ' characters — use read_lines for the rest]' : text;
  }

  generateId() {
    return crypto.randomBytes(6).toString('hex');
  }

  sendPendingApprovalsUpdate() {
    const approvals = [];
    for (const [id, approval] of this.pendingApprovals) {
      approvals.push({ id, path: approval.filePath });
    }
    this.view?.webview.postMessage({ type: 'pendingApprovals', approvals });
  }

  async insertCode(text) {
    const code = text || '';
    if (!code.trim()) { vscode.window.showInformationMessage('No code to insert.'); return; }
    const editor = vscode.window.activeTextEditor;
    if (!editor) { vscode.window.showWarningMessage('Open a file before inserting code.'); return; }
    await editor.edit((editBuilder) => {
      for (const selection of editor.selections) editBuilder.replace(selection, code);
    });
  }

  async applyCode(text, providedPath) {
    const code = text || '';
    if (!code.trim()) { vscode.window.showInformationMessage('No code to apply.'); return; }

    let targetPath = providedPath ? this.resolveWorkspacePath(providedPath) : '';
    if (!targetPath) {
      const activeEditor = vscode.window.activeTextEditor;
      if (activeEditor) targetPath = activeEditor.document.fileName;
    }
    if (!targetPath) {
      const picked = await vscode.window.showSaveDialog({ saveLabel: 'Apply Navy code' });
      if (!picked) return;
      targetPath = picked.fsPath;
    }

    if (this._editsAutoApproved(targetPath)) {
      await this.writeWholeFile(targetPath, code);
      return;
    }

    const existingText = await this.readFileText(targetPath) || '';
    const id = this.generateId();
    this.view?.webview.postMessage({ type: 'pendingDiff', id, path: providedPath || targetPath, oldText: existingText, newText: code,
      warning: runsOnItsOwnWarning(targetPath) || undefined });
    return new Promise((resolve) => {
      this.pendingApprovals.set(id, { resolve, filePath: targetPath, search: '', replace: '', newText: code });
      this.sendPendingApprovalsUpdate();
    });
  }

  async writeWholeFile(filePath, text) {
    try {
      const original = await this.readFileText(filePath) || '';
      this.createCheckpoint(filePath, original, text);
      await vscode.workspace.fs.writeFile(vscode.Uri.file(filePath), Buffer.from(text, 'utf8'));
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
      await vscode.window.showTextDocument(doc, { preview: false });
      vscode.window.showInformationMessage('Applied code to ' + path.basename(filePath));
      this.view?.webview.postMessage({ type: 'applied', path: filePath });
    } catch (error) {
      vscode.window.showErrorMessage('Could not apply code: ' + error.message);
    }
  }

  async insertLastReply() {
    if (!this.lastReply.trim()) { vscode.window.showInformationMessage('No Navy reply to insert yet.'); return; }
    const editor = vscode.window.activeTextEditor;
    if (!editor) { vscode.window.showWarningMessage('Open a file before inserting the reply.'); return; }
    await editor.edit((editBuilder) => {
      for (const selection of editor.selections) editBuilder.replace(selection, this.lastReply);
    });
  }

  restoreMessages() {
    this.view?.webview.postMessage({ type: 'restore', messages: this._messagesForPanel(), digest: this.sessionDigest || '' });
  }

  // One-shot, non-streaming completion through the ACTIVE provider (not just Ollama).
  // Chunks are swallowed via a no-op onChunk so nothing leaks into the chat webview.
  // opts.noTools sends no tool list at all, for a call that must answer in text
  // (the /goal verifier); opts.signal chains a caller's Stop into the call;
  // opts.onUsage receives the call's token counts, for a caller that bills them;
  // opts.quiet keeps its reasoning out of the chat, and opts.thinkingLevel runs
  // it at that level rather than the turn's (see callOpts in llm.js).
  async _completeOnce(host, model, messages, { noTools = false, signal = null, timeoutMs = 60000, onUsage = null, quiet = false, thinkingLevel = '' } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const onAbort = () => ctrl.abort();
    if (signal) {
      if (signal.aborted) ctrl.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      const { text, tokenCounts } = await streamAssistant(this, host, model, messages, 0.2, ctrl.signal, () => {}, null, noTools ? [] : null,
        { quiet, thinkingLevel });
      if (onUsage && tokenCounts) onUsage(tokenCounts);
      // Reasoning models may wrap deliberation in <think> tags — strip them.
      return (text || '').replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '').trim();
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async generateCommit() {
    const root = this.projectRoot || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) { vscode.window.showErrorMessage('Navy: No project root detected.'); return; }
    if (!workspaceIsTrusted()) { vscode.window.showWarningMessage('Navy: git does not run in an untrusted workspace. Trust the folder to generate a commit message.'); return; }

    const diff = await this.runGit(['diff', '--staged']);
    if (!diff || diff.trim() === '') {
      const choice = await vscode.window.showWarningMessage(
        'Nothing staged. Stage changes first, or generate a message for all unstaged changes?',
        'Use unstaged diff', 'Cancel'
      );
      if (choice !== 'Use unstaged diff') return;
    }

    const diffToUse = diff.trim() ? diff : await this.runGit(['diff']);
    if (!diffToUse.trim()) { vscode.window.showInformationMessage('No changes to commit.'); return; }

    const config = vscode.workspace.getConfiguration('navy');
    const host = config.get('host', 'http://localhost:11434').replace(/\/$/, '');
    const model = config.get('model', '');

    vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Navy: Generating commit message…', cancellable: false }, async () => {
      try {
        const message = await this._completeOnce(host, model, [
          { role: 'system', content: 'You write concise, conventional-commits-style git commit messages. Output ONLY the commit message — no explanation, no quotes, no markdown.' },
          { role: 'user', content: `Write a git commit message for this diff:\n\n${diffToUse.slice(0, 6000)}` }
        ]);
        if (!message) { vscode.window.showErrorMessage('Navy: Failed to generate commit message.'); return; }

        const confirmed = await vscode.window.showInputBox({
          prompt: 'Commit message (edit or press Enter to accept)',
          value: message,
          ignoreFocusOut: true
        });
        if (!confirmed) return;

        const commitResult = await this.runGit(['commit', '-m', confirmed]);
        vscode.window.showInformationMessage('Navy: ' + commitResult.trim().split('\n')[0]);
      } catch (e) {
        vscode.window.showErrorMessage('Navy: ' + e.message);
      }
    });
  }

  async generatePRDescription() {
    const root = this.projectRoot || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) { vscode.window.showErrorMessage('Navy: No project root detected.'); return; }
    if (!workspaceIsTrusted()) { vscode.window.showWarningMessage('Navy: git does not run in an untrusted workspace. Trust the folder to generate a PR description.'); return; }

    const [log, diff] = await Promise.all([
      this.runGit(['log', 'main..HEAD', '--oneline']).catch(() => this.runGit(['log', 'master..HEAD', '--oneline'])),
      this.runGit(['diff', 'main...HEAD']).catch(() => this.runGit(['diff', 'master...HEAD']))
    ]);

    if (!log.trim() && !diff.trim()) {
      vscode.window.showInformationMessage('Navy: No commits ahead of main.'); return;
    }

    const config = vscode.workspace.getConfiguration('navy');
    const host = config.get('host', 'http://localhost:11434').replace(/\/$/, '');
    const model = config.get('model', '');

    vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Navy: Generating PR description…', cancellable: false }, async () => {
      try {
        const prText = await this._completeOnce(host, model, [
          { role: 'system', content: 'You write clear GitHub pull request descriptions in markdown. Include: a short title line, a ## Summary section with bullet points, and a ## Changes section. Be concise and factual.' },
          { role: 'user', content: `Generate a PR description for these changes:\n\nCommits:\n${log}\n\nDiff (truncated):\n${diff.slice(0, 5000)}` }
        ]);
        if (!prText) { vscode.window.showErrorMessage('Navy: Failed to generate PR description.'); return; }

        const doc = await vscode.workspace.openTextDocument({ content: prText, language: 'markdown' });
        await vscode.window.showTextDocument(doc);
      } catch (e) {
        vscode.window.showErrorMessage('Navy: ' + e.message);
      }
    });
  }

  async explainTerminalError() {
    await this.focus();
    const clipboardText = await vscode.env.clipboard.readText();
    if (!clipboardText || clipboardText.trim() === '') {
      vscode.window.showInformationMessage('Please copy the terminal error to your clipboard first.');
      return;
    }
    this.askNavy(`I encountered this error. Please explain it and how to fix it:\n\n\`\`\`\n${clipboardText.slice(0, 5000)}\n\`\`\``, true)
      .catch(e => this._reportTurnFailure(e, 'explain terminal error'));
  }

  async runTestsCommand() {
    const root = this.projectRoot || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) { vscode.window.showErrorMessage('Navy: No project root detected.'); return; }

    const filter = await vscode.window.showInputBox({
      prompt: 'Test filter (leave empty to run all tests)',
      placeHolder: 'e.g. auth, login, UserService',
      ignoreFocusOut: true
    });
    if (filter === undefined) return;

    await this.focus();
    await this.askNavy(`Run the test suite${filter ? ` filtering for "${filter}"` : ''} and report any failures with explanations and fixes.`, false, null, []);
  }

  getHtml(webview) {
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'main.js'));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'styles.css'));
    const version = this.context.extension?.packageJSON?.version || '';
    return getWebviewHtml({ scriptUri, styleUri, cspSource: webview.cspSource, nonce: getNonce(), version });
  }
}

function getEditorContext(maxChars) {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return 'No active editor.';
  const document = editor.document;
  const selections = editor.selections.filter((s) => !s.isEmpty).map((s) => document.getText(s));
  if (selections.length > 0) {
    const selected = selections.join('\n\n---\n\n');
    return [
      'File: ' + document.fileName,
      'Language: ' + document.languageId,
      'Selected text:',
      selected.length > maxChars ? selected.slice(0, maxChars) + '\n\n[Truncated to ' + maxChars + ' characters]' : selected
    ].join('\n');
  }
  const fullText = document.getText();
  const truncated = fullText.length > maxChars ? fullText.slice(0, maxChars) + '\n\n[Truncated to first ' + maxChars + ' characters]' : fullText;
  return ['File: ' + document.fileName, 'Language: ' + document.languageId, 'File text:', truncated].join('\n');
}

function getNonce() {
  return crypto.randomBytes(24).toString('base64url');
}

// In-memory content provider that serves proposed file content for the VS Code diff editor.
class NavyProposedContentProvider {
  constructor() {
    this._emitter = new vscode.EventEmitter();
    this.onDidChange = this._emitter.event;
    this._contents = new Map();
  }
  set(id, content) {
    this._contents.set(id, content);
    this._emitter.fire(vscode.Uri.parse(`navy-proposed:${id}`));
  }
  delete(id) { this._contents.delete(id); }
  provideTextDocumentContent(uri) {
    // URI path is "id/encoded-filename" — split on first slash.
    const id = uri.path.split('/')[0];
    return this._contents.get(id) || '';
  }
}

class NavyFixCodeActionProvider {
  constructor(provider) { this._provider = provider; }
  provideCodeActions(document, _range, context) {
    if (!context.diagnostics.length) return [];
    return context.diagnostics.map(diag => {
      const sev = diag.severity === 0 ? 'error' : 'warning';
      const action = new vscode.CodeAction(`⚓ Navy: fix this ${sev}`, vscode.CodeActionKind.QuickFix);
      action.diagnostics = [diag];
      action.isPreferred = false;
      action.command = {
        command: 'navy.fixDiagnostic',
        title: `Navy: fix ${sev}`,
        arguments: [document.uri, diag],
      };
      return action;
    });
  }
}

class NavyCodeLensProvider {
  constructor(provider) {
    this._provider = provider;
    this._onDidChange = new vscode.EventEmitter();
    this.onDidChangeCodeLenses = this._onDidChange.event;
  }

  provideCodeLenses(document) {
    const config = vscode.workspace.getConfiguration('navy');
    if (!config.get('codeLens', true)) return [];

    const lenses = [];
    const text = document.getText();
    const lines = text.split('\n');
    const fnPattern = /^\s*(export\s+)?(default\s+)?(async\s+)?function\s+\w+|^\s*(export\s+)?(const|let|var)\s+\w+\s*=\s*(async\s+)?\(|^\s*(public|private|protected|static|\s)*(async\s+)?\w+\s*\([^)]*\)\s*[\{:]|^\s*def\s+\w+\s*\(|^\s*(pub\s+)?(async\s+)?fn\s+\w+/;

    for (let i = 0; i < Math.min(lines.length, 500); i++) {
      if (fnPattern.test(lines[i])) {
        const range = new vscode.Range(i, 0, i, 0);
        lenses.push(new vscode.CodeLens(range, {
          title: '⚓ Ask Navy',
          command: 'navy.askAboutLine',
          arguments: [document.uri, i + 1]
        }));
      }
    }
    return lenses;
  }
}

// Should Navy send this document's contents to a completion provider?
// Inline completions fire on every keystroke, so an over-broad registration
// silently streams whatever file happens to be open — including credential
// files a user opened just to read. Requires: a real on-disk file, inside the
// workspace, that isn't credential-shaped. Pure apart from the two inputs.
function documentEligibleForCompletion(document, folderPaths) {
  if (!document || document.uri?.scheme !== 'file') return false;
  const fsPath = document.uri.fsPath || '';
  if (!fsPath) return false;
  if (isSensitiveForEmbedding(fsPath)) return false; // same credential-name filter
  return rootBelongsToWorkspace(fsPath, folderPaths);
}

function activate(context) {
  const proposedProvider = new NavyProposedContentProvider();
  context.__navyProposedProvider = proposedProvider;

  const provider = new NavyCoderViewProvider(context);

  // Output channel: the home for best-effort failures (checkpoint persistence,
  // MCP server chatter, provider errors) — View → Output → "Navy Coder".
  const outputChannel = vscode.window.createOutputChannel('Navy Coder');
  context.subscriptions.push(outputChannel);
  provider.log = (line) => {
    const stamped = new Date().toISOString().slice(11, 19) + '  ' + line;
    outputChannel.appendLine(stamped);
    provider._recordLogLine(stamped);
  };
  // The manifest is the only place the version is not a guess.
  provider._diagnosticsVersion = context.extension?.packageJSON?.version || '';
  // Reveal the channel (without stealing focus) the first time the webview
  // reports a stall — a randomly-freezing panel is only diagnosable if the
  // evidence surfaces on its own rather than waiting to be looked for.
  let _shownForStall = false;
  provider.outputChannelShow = () => {
    if (_shownForStall) return;
    _shownForStall = true;
    try { outputChannel.show(true); } catch {}
  };

  // First-run welcome — point new users at the sidebar so they know where Navy lives.
  if (!context.globalState.get('navy.welcomed')) {
    context.globalState.update('navy.welcomed', true);
    vscode.window.showInformationMessage(
      'Navy AI Coder is ready — find it at the ☸ wheel icon in the activity bar (left edge).',
      'Open Navy'
    ).then((choice) => {
      if (choice === 'Open Navy') vscode.commands.executeCommand('navy.chatView.focus');
    });
  }

  // ── Status bar item ─────────────────────────────────────────────────────────
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  statusBar.name    = 'Navy AI Coder';
  statusBar.text    = '☸ Navy';
  statusBar.tooltip = 'Navy AI Coder — click to open';
  statusBar.command = 'navy.focusChat';
  statusBar.show();
  context.subscriptions.push(statusBar);
  provider.statusBarItem = statusBar;

  // Inline ghost-text completions — see src/inline-completions.js.
  const inlineCompletionProvider = createInlineCompletionProvider({
    vscode,
    getConfig: () => vscode.workspace.getConfiguration('navy'),
    getApiKey: async (id) => await provider.context.secrets.get('navy.apiKey.' + id)
      || await provider.context.secrets.get('navy.apiKey') || '',
    ollamaBase: () => provider._ollamaBase(),
    // Registered on '**', so this is where scope is actually enforced: only
    // real files inside the workspace, never credential-shaped ones.
    eligible: (document) => documentEligibleForCompletion(
      document, (vscode.workspace.workspaceFolders || []).map(f => f.uri.fsPath)),
    isTrusted: workspaceIsTrusted,
    log: (line) => provider.log?.(line),
  });
  // A local completion model is loaded before the first keystroke rather than
  // on it, and again whenever a setting that decides which model it is changes.
  const warmCompletionModel = () => {
    const c = vscode.workspace.getConfiguration('navy');
    if (!c.get('inlineCompletions', false) || c.get('provider', 'ollama') !== 'ollama') return;
    if (c.get('ollamaMode', 'local') === 'cloud' || !workspaceIsTrusted()) return;
    const model = c.get('completionModel', '').trim() || c.get('model', '');
    if (!model) return;
    provider._ollamaKey()
      .then(apiKey => warmOllamaModel({ ollamaBase: provider._ollamaBase(), model, apiKey }))
      .catch(() => {});
  };
  warmCompletionModel();
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
    const keys = ['navy.inlineCompletions', 'navy.completionModel', 'navy.model', 'navy.provider', 'navy.host', 'navy.ollamaMode'];
    if (keys.some(k => e.affectsConfiguration(k))) warmCompletionModel();
  }));

  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider('navy-proposed', proposedProvider),
    vscode.window.registerWebviewViewProvider('navy.chatView', provider),
    vscode.languages.registerInlineCompletionItemProvider({ pattern: '**' }, inlineCompletionProvider),
    vscode.commands.registerCommand('navy.focusChat', () => provider.focus()),
    vscode.commands.registerCommand('navy.insertLastReply', () => provider.insertLastReply()),
    vscode.commands.registerCommand('navy.clearChat', () => provider.clearChat()),
    vscode.commands.registerCommand('navy.undoLastEdit', () => provider.undoLastCheckpoint()),
    vscode.commands.registerCommand('navy.undoLastTurn', () => provider.undoLastTurn()),
    vscode.commands.registerCommand('navy.redoLastUndo', () => provider.redoLast()),
    vscode.commands.registerCommand('navy.inlineEdit', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const sel = editor.selection;
      const selectedText = sel.isEmpty
        ? editor.document.lineAt(sel.active.line).text
        : editor.document.getText(sel);

      const instruction = await vscode.window.showInputBox({
        prompt: 'What should Navy change?',
        placeHolder: 'e.g. add error handling, convert to async/await, add JSDoc',
        ignoreFocusOut: true
      });
      if (!instruction) return;

      const filePath = editor.document.fileName;
      const lang = editor.document.languageId;
      const prompt = `You are editing a ${lang} file. Edit ONLY the following code snippet as instructed. Return ONLY the edited code with no explanation, no markdown fences, no extra text.\n\nInstruction: ${instruction}\n\nCode to edit:\n${selectedText}`;
      await provider.focus();
      await provider.askNavy(prompt, false, null, [filePath]);
    }),
    vscode.commands.registerCommand('navy.generateCommit', () => provider.generateCommit()),
    vscode.commands.registerCommand('navy.generatePR', () => provider.generatePRDescription()),
    vscode.commands.registerCommand('navy.runTests', () => provider.runTestsCommand()),
    vscode.commands.registerCommand('navy.askAboutLine', async (uri, line) => {
      await provider.focus();
      const relativePath = vscode.workspace.asRelativePath(uri);
      provider.askNavy(`Explain the function at line ${line} of ${relativePath}. What does it do, are there any issues, and how could it be improved?`, false, null, [uri.fsPath]);
    }),
    vscode.commands.registerCommand('navy.explainTerminalError', () => provider.explainTerminalError()),
    vscode.languages.registerCodeLensProvider({ pattern: '**/*.{js,ts,jsx,tsx,py,rs,go,java,cs,cpp,c,rb,php}' }, new NavyCodeLensProvider(provider)),
    vscode.languages.registerCodeActionsProvider({ pattern: '**' }, new NavyFixCodeActionProvider(provider), {
      providedCodeActionKinds: [vscode.CodeActionKind.QuickFix],
    }),
    vscode.commands.registerCommand('navy.fixDiagnostic', async (uri, diag) => {
      const rel = vscode.workspace.asRelativePath(uri);
      const line = diag.range.start.line + 1;
      const sev = diag.severity === 0 ? 'error' : 'warning';
      const prompt = `Fix the ${sev} on line ${line} of ${rel}:\n\n"${diag.message}"\n\nRead the file, understand the root cause, then apply the minimal correct fix.`;
      await provider.focus();
      provider.askNavy(prompt, false, null, [uri.fsPath]);
    }),
    vscode.commands.registerCommand('navy.exportConversation', () => provider.view?.webview.postMessage({ type: 'requestExport' })),
    vscode.commands.registerCommand('navy.reviewPR', () => provider.generatePRReview()),
    vscode.commands.registerCommand('navy.testProvider', () => provider.testProviderConnection()),
    vscode.commands.registerCommand('navy.exportDiagnostics', () => provider.exportDiagnostics()),
    vscode.commands.registerCommand('navy.rewindConversation', () => provider.rewindConversation()),
    vscode.commands.registerCommand('navy.newSlashCommand', () => provider.createSlashCommand()),
    vscode.commands.registerCommand('navy.openSlashCommands', () => provider.openSlashCommandsFolder()),
    vscode.commands.registerCommand('navy.forgetProjects', () => provider.forgetProjectsFromList()),
    vscode.window.onDidChangeActiveTextEditor(editor => {
      if (editor) provider.applyGutterDecorations(editor);
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => provider.sendWorkspaceFolders()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('navy.mcpServers')) provider.reloadMcpServers();
      // navy.sandboxMode 'native' does nothing on Windows except refuse every
      // command. Failing closed is correct, but finding out one command at a
      // time — with the explanation attached to a command that just failed —
      // is not: say it at the moment the setting is changed.
      if (e.affectsConfiguration('navy.sandboxMode')) provider.warnIfSandboxUnavailable();
      // Navy no longer writes this setting, so a change to it is necessarily the
      // user's own edit — and therefore an instruction to switch project.
      if (e.affectsConfiguration('navy.projectRoot')) {
        provider.adoptConfiguredProjectRoot().catch(() => {});
      }
    }),
    { dispose: () => provider.dispose() }
  );

  // Connect configured MCP servers in the background — never blocks activation.
  provider.reloadMcpServers();
  // Watch the workspace so the repo-map/relevance/gitignore caches expire on
  // real changes instead of on a timer. Disposed via provider.dispose() above.
  provider._startFileWatcher();
}

// The global project catalog, moved out to src/projects.js. Mixed into the
// prototype rather than passed a provider instance: the methods keep using
// `this` exactly as they did when they were written inline, so the extraction
// changed no call site, no signature and no behaviour — which is the only way
// a move of this size stays reviewable.
// ── Extracted method groups ─────────────────────────────────────────────────
// Each module below holds a contiguous run of methods lifted out of this file
// verbatim. They are still methods on this class — `this` means what it always
// did — so no call site, signature or behaviour changed in the move.
//
// ── /audit: scan the project for supply-chain risk ───────────────────────────
// Walks the project (Navy's own code, not the model), scans each file through
// the pure scanners in src/supply-chain.js, then hands ONLY the findings to the
// model to triage. Built as one method returning a summary so a later trigger —
// on project open, or when a lockfile changes — can call it without the command
// plumbing. See src/supply-chain.js for why the deterministic/AI split is the
// whole point.
class SupplyChainScanMethods {
  // Files newer than the last audit, plus anything git reports as changed.
  // "Recently changed" is not a finding on its own, but an attack that just
  // landed is the one worth reading closely, so the scan marks them.
  async _recentlyChangedFiles(root) {
    const changed = new Set();
    try {
      const out = await this.runGit(['status', '--porcelain']);
      if (/^Refused:/.test(String(out))) return changed;   // untrusted: git does not run
      for (const line of String(out || '').split(/\r?\n/)) {
        const rel = line.slice(3).trim();
        if (rel) changed.add(rel.replace(/\\/g, '/'));
      }
    } catch { /* not a repo — the mtime pass below still runs */ }
    return changed;
  }

  // The walk. Bounded the same way search_files' fallback is: a skip list for
  // the directories that are always huge and never the answer, a per-file size
  // cap, and a ceiling on how many files one audit will read.
  async _walkForAudit(root) {
    const supply = require('./supply-chain.js');
    const MAX_FILES = 6000;
    const ignored = await this._gitIgnoredSet(root).catch(() => new Set());
    const changedSet = await this._recentlyChangedFiles(root);

    const findings = [];
    const manifests = [];   // package/lockfile/build files — the deep pass seeds on these
    const changed = [];     // recently-changed files, so the deep pass looks there first
    let scanned = 0;
    let capped = false;

    const walk = async (dir, depth) => {
      if (capped || depth > 12) return;
      let entries;
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
      catch { return; }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;   // a link can point outside the project
        if (capped) return;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!RELEVANCE_SKIP_DIRS.has(entry.name)) await walk(full, depth + 1);
          continue;
        }
        const kind = supply.classifyForScan(entry.name);
        if (!kind) continue;
        const rel = path.relative(root, full).replace(/\\/g, '/');
        if (ignored.has(rel)) continue;
        try {
          const stat = await fs.promises.stat(full);
          if (stat.size > supply.SCAN_MAX_BYTES) continue;
          const content = await fs.promises.readFile(full, 'utf8');
          if (content.slice(0, 1024).includes('\u0000')) continue; // binary
          scanned++;
          if (scanned >= MAX_FILES) capped = true;
          if (kind !== 'source' && manifests.length < 80) manifests.push(rel);
          if (changedSet.has(rel) && changed.length < 120) changed.push(rel);
          const hits = supply.scanFile({ name: entry.name, rel, content, changed: changedSet.has(rel) });
          for (const h of hits) findings.push(h);
        } catch { /* unreadable — skip, never fail the whole audit for one file */ }
      }
    };
    await walk(root, 0);
    return { findings, scanned, capped, manifests, changed };
  }


  // The command entry point. Runs the deterministic scan, shows the card, then
  // hands off to the model as an ordinary turn so the answer lands in the
  // transcript with history, approval and the rest exactly as any other reply.
  //
  // Two modes. `/audit` (deep=false) is the fast, reproducible path: the model
  // is only asked to TRIAGE the pattern hits, and a clean scan spends no model
  // call at all. `/audit deep` (deep=true) unleashes an agentic audit — the
  // model reads the project with read_file/list_files/git and reasons about
  // supply-chain risk in whatever language it actually finds, seeded by the
  // scan's hints but not capped by them. It runs even when the scan is clean,
  // because a fixed set of patterns having nothing to say proves little.
  async runProjectAudit(deep = false) {
    const root = this.projectRoot || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) {
      this.view?.webview.postMessage({ type: 'error', message: 'Navy: open a folder before running /audit — there is nothing to scan.' });
      return null;
    }
    const supply = require('./supply-chain.js');
    this.view?.webview.postMessage({ type: 'statusText', text: 'Scanning the project for supply-chain risk…' });

    let walkResult;
    try { walkResult = await this._walkForAudit(root); }
    catch (e) {
      this.view?.webview.postMessage({ type: 'error', message: 'Navy: the audit scan failed — ' + e.message });
      return null;
    }
    const summary = supply.summarizeScan(walkResult.findings, { scanned: walkResult.scanned, root });

    // The card is deterministic, so it is shown first and always — even for a
    // clean scan, and even when a deep pass is about to reason further.
    const auditMessage = {
      type: 'auditResult', headline: summary.headline, counts: summary.counts, deep,
      findings: summary.findings.map(f => ({ file: f.file, severity: f.severity, id: f.id, changed: Boolean(f.changed) })),
    };
    this.view?.webview.postMessage(auditMessage);
    // The card is drawn before any turn exists, so the turn that answers it
    // carries it, and a reopened chat still shows the scan above its answer.
    // Matched by prompt, so a message queued ahead of this one cannot take it.
    // A clean light scan starts no turn, so its card is not kept.
    const handOff = async (prompt) => {
      this._session.leadCards = { prompt, cards: [auditCardRecord(auditMessage)] };
      await this.askNavy(prompt, false, null, [], []);
    };

    if (deep) {
      // The agentic pass. Seeded with the hints, the recently-changed files and
      // the manifests the walk found; the model investigates from there.
      await handOff(supply.deepAuditPrompt(summary, walkResult));
      return summary;
    }

    // Light mode: a clean scan stops here. Spending a model call to confirm an
    // empty list would be theatre, and worse, would invite a manufactured
    // concern. When there IS something, the model triages the FINDINGS only —
    // it is told, in supply-chain.js, not to invent anything beyond the list.
    if (!summary.total) return summary;
    await handOff(supply.scanTriagePrompt(summary));
    return summary;
  }
}


// Class-prototype methods are non-enumerable, so Object.assign skips them: the
// descriptors are copied instead. That is what lets a block move as a class
// body with no retyping, which is the only way a move of this size stays
// reviewable.
function mixinPrototype(target, source) {
  for (const key of Object.getOwnPropertyNames(source)) {
    if (key === 'constructor') continue;
    Object.defineProperty(target, key, Object.getOwnPropertyDescriptor(source, key));
  }
}

Object.assign(NavyCoderViewProvider.prototype, PROJECT_CATALOG_METHODS);
mixinPrototype(NavyCoderViewProvider.prototype, RETRIEVAL_METHODS);
mixinPrototype(NavyCoderViewProvider.prototype, SANDBOX_METHODS);
mixinPrototype(NavyCoderViewProvider.prototype, BROWSER_TOOL_METHODS);
mixinPrototype(NavyCoderViewProvider.prototype, BACKGROUND_METHODS);
mixinPrototype(NavyCoderViewProvider.prototype, NET_SAFETY_METHODS);
mixinPrototype(NavyCoderViewProvider.prototype, UNDO_METHODS);
mixinPrototype(NavyCoderViewProvider.prototype, WEB_SEARCH_METHODS);
mixinPrototype(NavyCoderViewProvider.prototype, DIAGNOSTICS_METHODS);
mixinPrototype(NavyCoderViewProvider.prototype, COMMAND_METHODS);
mixinPrototype(NavyCoderViewProvider.prototype, PLAN_METHODS);
mixinPrototype(NavyCoderViewProvider.prototype, QuestionMethods.prototype);
mixinPrototype(NavyCoderViewProvider.prototype, SupplyChainScanMethods.prototype);
Object.assign(NavyCoderViewProvider.prototype, SLASH_COMMAND_METHODS);
Object.assign(NavyCoderViewProvider.prototype, SPECIALIST_METHODS);
Object.assign(NavyCoderViewProvider.prototype, SKILL_METHODS);
Object.assign(NavyCoderViewProvider.prototype, GOAL_METHODS);
Object.assign(NavyCoderViewProvider.prototype, AUTO_COMPACT_METHODS);

function deactivate() {}

// NavyCoderViewProvider is exported for the test suite (test/run.js drives its
// undo/redo/checkpoint logic against a mock vscode + real temp filesystem).
// sessionContext is exported so tests can directly verify that code running
// inside it stays bound to the session it started with, independent of
// mocking a full turn's model/tool call chain.
module.exports = { activate, deactivate, NavyCoderViewProvider, sessionContext, estimateCost, PRICING_AS_OF, resolveModelContext, contextWindowOptions,
  // Exported for the session-restore tests: what a card record keeps, and what
  // it deliberately drops, is what decides both how a reopened chat looks and
  // how large .navy/chats/<id>.json gets.
  makeCardRecord,
  // Exported for the semantic-index tests: the encoding is the part where a
  // silent corruption would be worst (a wrong-length vector compared against a
  // right-length one), so it is covered directly rather than only end-to-end.
  encodeVector, decodeVector, shardOf };
