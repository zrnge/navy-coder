'use strict';

// ── Auto-compact: summarise a long turn instead of re-sending all of it ─────
// Every step of a turn re-sends the whole conversation, so a long turn - a
// /goal above all, which does not end until the goal is met - costs more on
// every step it takes, and walks toward the edge of the context window. The
// only thing that used to bound it was _compactMessages, which waits until
// the request is at its ceiling (60% of the window - 120k tokens a step on a
// 200k model) and then throws information away: old tool output becomes
// "re-run the tool if you need this", old reasoning becomes one sentence. The
// model then re-reads what it lost, which costs more again.
//
// This compacts the way Claude Code does. Once the request passes
// navy.autoCompactAt percent of the window (never more than
// navy.autoCompactMaxTokens), the turn's OLDER steps are replaced by a summary
// the model writes of them - what was done, what was found, what failed, where
// it stands - while the request itself (a /goal brief included), Navy's exact
// record of files and commands, and the most recent steps stay word for word.
// The cut always falls just before one of the model's own messages, so a tool
// call is never separated from its result. A second compaction folds the first
// summary into a new one rather than stacking them. _compactMessages stays as
// the backstop behind it.
//
// Pure helpers here are tested in test/suite-compact.js; the method is mixed
// into NavyCoderViewProvider and requires vscode lazily for that reason.

const { describeEvidence } = require('./goal.js');
const { scrubSecrets } = require('./questions.js');

const DEFAULT_AT_PERCENT = 50;
const DEFAULT_MAX_TOKENS = 150000;
// What a model whose window Navy does not know is taken to have: the window
// the old fixed 240k-character floor corresponds to at 60% fill.
const UNKNOWN_WINDOW_TOKENS = 100000;
// The recent steps kept word for word: at least two, at most six, and no more
// than this share of the threshold between them.
const KEEP_FRACTION = 0.35;
const MIN_KEEP_STEPS = 2;
const MAX_KEEP_STEPS = 6;
// A compaction that would remove less than this share of the threshold is not
// worth a model call - it would run again a step later and save nothing.
const MIN_GAIN_FRACTION = 0.15;
// How much of the removed steps the summariser reads.
const RENDER_MAX_CHARS = 120000;
const SUMMARY_TIMEOUT_MS = 180_000;
const COMPACT_MARK = '[CONTEXT COMPACTED';

// A turn is compacted only once its OWN steps hold this share of the threshold,
// and again only after they have grown by COOLDOWN_FRACTION of it since the last
// compaction - so the summary calls are spaced by real growth, never one a step.
const MIN_TURN_FRACTION = 0.2;
const COOLDOWN_FRACTION = 0.25;
// Earlier turns are condensed at the start of a turn once they pass this share
// of the threshold, leaving the rest for the turn itself. They were allowed up
// to 50% of the window - the threshold itself - so a long chat sat at the
// threshold from its first step.
const HISTORY_SHARE = 0.5;

// The size of the turn's own steps: everything after the request.
function turnSize(messages, requestIdx) {
  let n = 0;
  for (let i = requestIdx + 1; i < messages.length; i++) n += sizeOf(messages[i]);
  return n;
}

function shouldCompactTurn({ turnChars, thresholdChars, turnCharsAfterLast }) {
  if (turnChars < thresholdChars * MIN_TURN_FRACTION) return false;
  if (turnCharsAfterLast !== undefined && turnChars - turnCharsAfterLast < thresholdChars * COOLDOWN_FRACTION) return false;
  return true;
}

// How much the summariser reads and writes, from its window: its input must
// fit in it, and its output must leave the turn room to go on.
function summarySizing(windowTokens, cpt = 4) {
  const win = Number(windowTokens) > 0 ? Number(windowTokens) : UNKNOWN_WINDOW_TOKENS;
  return {
    inputChars: Math.max(8000, Math.min(RENDER_MAX_CHARS, Math.floor(win * cpt * 0.4))),
    words: Math.max(150, Math.min(700, Math.round(win / 25))),
  };
}

// The token count past which the running turn is compacted, or 0 when it is
// switched off.
function compactThresholdTokens({ windowTokens, atPercent = DEFAULT_AT_PERCENT, maxTokens = DEFAULT_MAX_TOKENS } = {}) {
  const pct = Number(atPercent);
  if (!Number.isFinite(pct) || pct <= 0) return 0;
  const win = Number(windowTokens) > 0 ? Number(windowTokens) : UNKNOWN_WINDOW_TOKENS;
  let t = Math.floor(win * Math.min(pct, 95) / 100);
  const cap = Number(maxTokens);
  if (Number.isFinite(cap) && cap > 0) t = Math.min(t, Math.floor(cap));
  return Math.max(t, 2000);
}

function sizeOf(m) {
  if (!m) return 0;
  const content = typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content || '').length;
  return content + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0);
}

// The turn's steps after the request: each starts at one of the model's own
// messages and runs up to the next - its tool results, any note Navy added,
// any screenshot - so a step is a unit that can be removed whole.
function stepGroups(messages, requestIdx) {
  const groups = [];
  for (let i = requestIdx + 1; i < messages.length; i++) {
    if (messages[i]?.role === 'assistant') groups.push({ start: i, end: i + 1, chars: 0 });
    else if (groups.length) groups[groups.length - 1].end = i + 1;
  }
  for (const g of groups) {
    for (let i = g.start; i < g.end; i++) g.chars += sizeOf(messages[i]);
  }
  return groups;
}

// Where to cut: everything between the request and `cut` is summarised, from
// `cut` on is kept. Null when the cut would not be worth making.
function chooseCut(messages, requestIdx, { keepChars, minDropChars }) {
  const groups = stepGroups(messages, requestIdx);
  // Anything between the request and the first step (a note Navy added before
  // the model's first call) goes with the first dropped step.
  let kept = 0;
  let keptChars = 0;
  for (let g = groups.length - 1; g >= 0; g--) {
    const next = keptChars + groups[g].chars;
    if (kept >= MIN_KEEP_STEPS && (kept >= MAX_KEEP_STEPS || next > keepChars)) break;
    kept++;
    keptChars = next;
  }
  const dropGroups = groups.length - kept;
  if (dropGroups < 1) return null;
  const cut = groups[dropGroups].start;
  let droppedChars = 0;
  for (let i = requestIdx + 1; i < cut; i++) droppedChars += sizeOf(messages[i]);
  if (droppedChars < minDropChars) return null;
  return { cut, droppedSteps: dropGroups, droppedChars, keptSteps: kept };
}

const clip = (s, n) => {
  const t = String(s || '');
  return t.length > n ? t.slice(0, n) + `… [${t.length - n} more chars]` : t;
};
const textOf = (content) => typeof content === 'string'
  ? content
  : Array.isArray(content)
    ? content.map(p => p.type === 'text' ? p.text : p.type === 'image_url' ? '[image]' : '').filter(Boolean).join('\n')
    : String(content || '');

function toolCallsOf(m) {
  return (m.tool_calls || []).map(tc => {
    const fn = tc.function || tc;
    const args = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments || {});
    return `${fn.name}(${clip(args, 300)})`;
  });
}

// The removed steps as a transcript the summariser can read. Bounded: when it
// is too long, the start and the end are kept - how the work began and where it
// had got to - and the middle is named as omitted.
function renderSteps(slice, maxChars = RENDER_MAX_CHARS) {
  const lines = [];
  for (const m of slice) {
    if (!m) continue;
    if (m.role === 'assistant') {
      const said = textOf(m.content).trim();
      if (said) lines.push('AGENT: ' + clip(said, 1500));
      for (const call of toolCallsOf(m)) lines.push('AGENT CALLS: ' + call);
    } else if (m.role === 'tool') {
      lines.push('TOOL RESULT: ' + clip(textOf(m.content), 2000));
    } else if (m.role === 'user') {
      const t = textOf(m.content);
      lines.push(t.startsWith('<tool_result') ? 'TOOL RESULT: ' + clip(t, 2000) : 'NAVY NOTE: ' + clip(t, 600));
    }
  }
  const all = lines.join('\n');
  if (all.length <= maxChars) return all;
  const head = Math.floor(maxChars * 0.3);
  const tail = maxChars - head;
  return all.slice(0, head) + `\n… [${all.length - maxChars} characters of the middle omitted] …\n` + all.slice(-tail);
}

function summaryMessages({ task = '', previousSummary = '', transcript = '', maxWords = 700 } = {}) {
  return [
    {
      role: 'system',
      content: 'You compact the working memory of an AI coding agent in the middle of a task. The agent will carry on from your summary and will NOT see the steps it replaces, so anything it still needs must be in it.\n'
        + 'Write these sections, each as terse bullets:\n'
        + '## Task - what was asked (and the goal, if there is one), in a line or two.\n'
        + '## Done so far - the changes made: which files, and what changed in each.\n'
        + '## Findings - facts learned that are still needed: file paths, function names, line numbers, error messages, config values, command output. Quote identifiers exactly.\n'
        + '## Commands - commands run and how they ended (pass/fail, the key output).\n'
        + '## Dead ends - approaches tried that failed, and why, so they are not tried again.\n'
        + '## Current state and next step - where the work stands and the very next action.\n'
        + 'Only what the transcript shows: never invent a result, a file or a fix. If an earlier summary is given, fold it in - the new summary replaces it. No preamble. At most about ' + maxWords + ' words.',
    },
    {
      role: 'user',
      content: (task ? `## The request\n${clip(task, 3000)}\n\n` : '')
        + (previousSummary ? `## Earlier summary (fold this in)\n${previousSummary}\n\n` : '')
        + `## Steps to summarise\n${transcript || '(none)'}`,
    },
  ];
}

// When the summary call fails: one line per step, from the transcript itself.
// Far smaller than the steps, and nothing in it is made up.
function mechanicalSummary(slice) {
  const lines = [];
  for (const m of slice) {
    if (m?.role === 'assistant') {
      const said = textOf(m.content).split('\n').map(l => l.trim()).find(Boolean);
      if (said) lines.push('- ' + clip(said, 160));
      for (const call of toolCallsOf(m)) lines.push('  - called ' + clip(call, 160));
    } else if (m?.role === 'tool' || (m?.role === 'user' && textOf(m.content).startsWith('<tool_result'))) {
      const first = textOf(m.content).replace(/^<tool_result[^>]*>\s*/, '').split('\n').map(l => l.trim()).find(Boolean);
      if (first) lines.push('    -> ' + clip(first, 160));
    }
  }
  return lines.join('\n');
}

function compactBlock({ steps = 0, record = '', summary = '', mechanical = false } = {}) {
  return `${COMPACT_MARK} - Navy replaced ${steps} earlier step${steps === 1 ? '' : 's'} of this turn with the summary below, to keep the conversation within the context window. `
    + 'Navy\'s record is exact; the summary was written from the removed steps. The most recent steps follow unchanged. '
    + 'If you need the exact contents of a file again, read it again - do not work from memory of it.]\n\n'
    + (record ? `## Navy's record of this turn\n${record}\n\n` : '')
    + `## Summary of the earlier steps${mechanical ? ' (one line per step - the summary could not be written)' : ''}\n${summary}`;
}

// The request with the compaction attached. Built from the ORIGINAL request
// each time, so a second compaction replaces the first block, not stacks on it.
function withSummary(content, block) {
  if (Array.isArray(content)) return [...content, { type: 'text', text: block }];
  return String(content || '') + '\n\n' + block;
}

const AUTO_COMPACT_METHODS = {
  // The compaction threshold for the active model, in tokens; 0 when off.
  _autoCompactThreshold() {
    const vscode = require('vscode');
    const cfg = vscode.workspace.getConfiguration('navy');
    return compactThresholdTokens({
      windowTokens: this.modelContextLength,
      atPercent: cfg.get('autoCompactAt', DEFAULT_AT_PERCENT),
      maxTokens: cfg.get('autoCompactMaxTokens', DEFAULT_MAX_TOKENS),
    });
  },

  // How many characters of earlier turns may be replayed into a turn: the
  // usual cap, or less when auto-compact is on - see HISTORY_SHARE.
  _historyCharCap(usualCap) {
    const threshold = this._autoCompactThreshold();
    if (!threshold) return usualCap;
    return Math.min(usualCap, Math.floor(threshold * this._charsPerToken() * HISTORY_SHARE));
  },

  // Compacts the running turn when it has grown past the threshold. `st` is
  // the turn's compaction state: { requestIdx, requestMessage, task, summary,
  // compactions, compactedSteps, host, model, signal, record() }. Returns what
  // it did, or null when nothing needed doing.
  async _maybeAutoCompact(messages, st) {
    const threshold = this._autoCompactThreshold();
    if (!threshold) return null;
    const cpt = this._charsPerToken();
    const thresholdChars = threshold * cpt;
    // The tool schemas go with every request as well (st.overheadChars).
    const measure = () => messages.reduce((n, m) => n + sizeOf(m), 0) + (Number(st.overheadChars) || 0);
    const beforeChars = measure();
    if (beforeChars / cpt < threshold) return null;
    // Only the turn's own steps can be summarised away. Gate on THEM, not the
    // total: when the system prompt, tools and earlier turns alone fill the
    // threshold - a small local model, a long chat - the total stays over it
    // whatever is done, and compacting on the total ran a summary call on
    // nearly every step to save almost nothing.
    const turnChars = turnSize(messages, st.requestIdx);
    if (!shouldCompactTurn({ turnChars, thresholdChars, turnCharsAfterLast: st.turnCharsAfter })) return null;
    const pick = chooseCut(messages, st.requestIdx, {
      keepChars: thresholdChars * KEEP_FRACTION,
      minDropChars: thresholdChars * MIN_GAIN_FRACTION,
    });
    if (!pick) return null;
    const windowTokens = Number(this.modelContextLength) > 0 ? Number(this.modelContextLength) : UNKNOWN_WINDOW_TOKENS;

    // st.silent: a background task's compaction - nothing of it belongs in the
    // chat (its notes, the context bar) or on the chat turn's bill.
    const post = (m) => { if (!st.silent) this.view?.webview.postMessage(m); };
    const dropped = messages.slice(st.requestIdx + 1, pick.cut);
    post({ type: 'statusText', text: 'Compacting context…' });
    const secrets = this._session?.secretValues || [];
    let summary = '';
    try {
      // A real model call on the user's account: counted with the turn, like
      // delegate_research and the /goal verifier - see subAgentTokens.
      const onUsage = (t) => {
        if (st.silent || !this.subAgentTokens) return;
        this.subAgentTokens.prompt += Number(t.prompt) || 0;
        this.subAgentTokens.completion += Number(t.completion) || 0;
      };
      // Sized to the model doing the summarising: its input must fit its own
      // window (120k characters is four times a small local model's), and the
      // summary must leave the turn room to continue.
      const sizing = summarySizing(windowTokens, cpt);
      // A secret the person typed into an ask_user card is the model's to use,
      // not the summary's to restate: it would sit in every later request.
      const transcript = scrubSecrets(renderSteps(dropped, sizing.inputChars), secrets);
      summary = await this._completeOnce(st.host, st.model,
        summaryMessages({ task: st.task, previousSummary: st.summary, transcript, maxWords: sizing.words }),
        // Quiet: its reasoning is not the agent's. Fast: a summary needs no
        // deep reasoning, and at Max every compaction was an expensive one.
        { noTools: true, signal: st.signal, timeoutMs: SUMMARY_TIMEOUT_MS, onUsage, quiet: true, thinkingLevel: 'fast' });
    } catch (e) {
      if (st.signal?.aborted) throw e;
      this.log?.('auto-compact summary failed (using the step list): ' + e.message);
    }
    let mechanical = false;
    if (!summary || summary.trim().length < 80) {
      mechanical = true;
      summary = (st.summary ? st.summary + '\n' : '') + mechanicalSummary(dropped);
    }
    summary = scrubSecrets(summary, secrets).trim();
    // The turn may have been stopped while the summary was written; a stopped
    // turn is not edited under the catch that is about to save it.
    if (st.signal?.aborted) return null;

    st.summary = summary;
    st.compactions = (st.compactions || 0) + 1;
    st.compactedSteps = (st.compactedSteps || 0) + pick.droppedSteps;
    const block = compactBlock({ steps: st.compactedSteps, record: st.record ? st.record() : '', summary, mechanical });
    messages.splice(st.requestIdx + 1, pick.cut - (st.requestIdx + 1));
    messages[st.requestIdx] = { ...st.requestMessage, content: withSummary(st.requestMessage.content, block) };
    // The next compaction waits for the turn to grow again - see shouldCompactTurn.
    st.turnCharsAfter = turnSize(messages, st.requestIdx);

    const before = Math.round(beforeChars / cpt);
    const after = Math.round(measure() / cpt);
    post({ type: 'statusText', text: '' });
    post({ type: 'autoCompacted', steps: pick.droppedSteps, before, after, summary, mechanical });
    if (this.modelContextLength && !st.silent) {
      this._session.lastContextUsed = after;
      post({ type: 'contextUsage', used: after, max: this.modelContextLength, estimated: true });
    }
    return { steps: pick.droppedSteps, before, after, mechanical };
  },
};

module.exports = {
  DEFAULT_AT_PERCENT, DEFAULT_MAX_TOKENS, UNKNOWN_WINDOW_TOKENS, KEEP_FRACTION, MIN_KEEP_STEPS, MAX_KEEP_STEPS,
  MIN_GAIN_FRACTION, COMPACT_MARK, MIN_TURN_FRACTION, COOLDOWN_FRACTION, HISTORY_SHARE,
  compactThresholdTokens, sizeOf, stepGroups, chooseCut, renderSteps, summaryMessages, mechanicalSummary,
  turnSize, shouldCompactTurn, summarySizing,
  compactBlock, withSummary, AUTO_COMPACT_METHODS,
};
