'use strict';

// Cards that are not tool results: the diff card for every file change, the
// approval card for every command, browser launch or MCP call that asked
// first, and the reasoning block. The transcript draws each from its own
// message - pendingDiff/diffResolved, pendingCommand/commandResolved,
// thinkingChunk - so the card log a turn saves (the tool-result cards, see
// makeCardRecord in extension.js) never saw them, and a chat reopened after a
// reload came back without a single diff in it.
//
// They are recorded where every message to the webview already passes - the
// postMessage wrapper in resolveWebviewView - into the running turn's card
// log, in the order they were drawn, so they replay in place among the tool
// cards. A new place that posts one of these messages is recorded without
// anyone having to remember to. The /audit card is drawn before its turn
// starts, so runProjectAudit hands it to that turn itself (auditCardRecord).
//
// All of it is saved into .navy/chats/<id>.json, so it is bounded: a diff
// keeps its hunks rather than both whole files, the diffs of one turn share
// one budget, and reasoning is capped.

const { unifiedDiff, splitLines } = require('./text-diff.js');

const DIFF_CARD_MAX_LINES = 200;       // a live card draws up to 400 rows; a saved one keeps 200
const DIFF_CARD_MAX_CHARS = 12000;
const DIFF_CARD_TURN_BUDGET = 150000;  // every diff of one turn together; past it, counts only
const THINKING_CARD_MAX = 8000;
const APPROVAL_TEXT_MAX = 2000;
const AUDIT_FINDINGS_MAX = 40;         // as many as the live card draws

// A turn's start and end: the log the recorder appends to, and what ties a
// decision back to the card it decides.
function beginTurnCards(session, cardLog) {
  if (!session) return;
  session.turnCards = cardLog;
  session.turnCardIds = new Map();
  session.turnCardCalls = new Set();   // callIds whose tool card was kept
  session.turnThinking = null;
  session.turnThinkingChars = 0;
  session.turnThinkingGap = false;
  session.turnDiffChars = 0;
}

function endTurnCards(session) {
  if (!session) return;
  session.turnCards = null;
  session.turnCardIds = null;
  session.turnCardCalls = null;
  session.turnThinking = null;
  session.turnThinkingChars = 0;
  session.turnThinkingGap = false;
  session.turnDiffChars = 0;
}

// A diff card as it is saved: counts, the old file's length (for the
// "N unchanged lines" after the last hunk) and the hunks in diff -u form.
// `budget` is what is left of the turn's allowance; a diff that does not fit
// keeps its counts and says it was not kept.
function diffCardRecord(filePath, oldText, newText, budget = DIFF_CARD_TURN_BUDGET) {
  const record = {
    kind: 'diff', path: String(filePath || ''), status: 'pending',
    added: 0, removed: 0, lines: splitLines(oldText).length, hunks: '',
  };
  const d = unifiedDiff(oldText || '', newText || '', { maxLines: DIFF_CARD_MAX_LINES });
  if (!d) {
    record.rewritten = true;
    record.added = splitLines(newText).length;
    record.removed = record.lines;
    return record;
  }
  record.added = d.added;
  record.removed = d.removed;
  let hunks = d.text;
  let truncated = d.truncated;
  if (hunks.length > DIFF_CARD_MAX_CHARS) {
    const cut = hunks.lastIndexOf('\n', DIFF_CARD_MAX_CHARS);
    hunks = cut > 0 ? hunks.slice(0, cut) : '';
    truncated = true;
  }
  if (hunks.length > budget) {
    record.dropped = true;
    return record;
  }
  record.hunks = hunks;
  if (truncated) record.truncated = true;
  return record;
}

// The /audit card, from the auditResult message that drew it.
function auditCardRecord(message) {
  return {
    kind: 'audit',
    headline: String((message && message.headline) || ''),
    counts: (message && message.counts) || {},
    deep: Boolean(message && message.deep),
    findings: ((message && message.findings) || []).slice(0, AUDIT_FINDINGS_MAX),
  };
}

// Called with every message on its way to the webview. Only the kinds above
// are recorded, and only while a turn is running in the chat the message
// belongs to: outside a turn there is no reply for a card to belong to.
function recordTranscriptCard(session, message) {
  const log = session && session.turnCards;
  if (!log || !message || typeof message !== 'object') return;
  const ids = session.turnCardIds;
  switch (message.type) {
    case 'pendingDiff': {
      const left = DIFF_CARD_TURN_BUDGET - (session.turnDiffChars || 0);
      const record = diffCardRecord(message.path, message.oldText, message.newText, left);
      session.turnDiffChars = (session.turnDiffChars || 0) + record.hunks.length;
      log.push(record);
      if (message.id && ids) ids.set(message.id, record);
      return;
    }
    case 'pendingCommand': {
      const record = { kind: 'approval', command: String(message.command || '').slice(0, APPROVAL_TEXT_MAX), status: 'pending' };
      log.push(record);
      if (message.id && ids) ids.set(message.id, record);
      return;
    }
    case 'diffResolved':
    case 'commandResolved': {
      const record = ids && ids.get(message.id);
      if (!record) return;
      record.status = message.approved
        ? (record.kind === 'diff' ? 'applied' : 'approved')
        : 'rejected';
      ids.delete(message.id);
      return;
    }
    case 'pendingQuestion': {
      const record = {
        kind: 'question', status: 'pending',
        question: String(message.question || '').slice(0, APPROVAL_TEXT_MAX),
        options: (message.options || []).slice(0, 6),
      };
      // A form: the questions already arrive normalized and bounded by
      // questions.js, and the answer that settles it arrives masked.
      if (Array.isArray(message.questions) && message.questions.length) {
        record.questions = message.questions.slice(0, 5);
      }
      log.push(record);
      if (message.id && ids) ids.set(message.id, record);
      return;
    }
    case 'questionResolved': {
      const record = ids && ids.get(message.id);
      if (!record) return;
      record.status = message.answer ? 'answered' : 'cancelled';
      if (message.answer) record.answer = message.answer;
      ids.delete(message.id);
      return;
    }
    case 'toolImage': {
      // A screenshot or visual diff shown in the chat: the card keeps the
      // file's path, and the extension turns it into a URI the panel may load
      // each time the chat is redrawn (_messagesForPanel in extension.js).
      //
      // It belongs under the tool that took it, so it is kept only when that
      // tool's card was: past the turn's card cap the tool cards stop being
      // saved, and the thumbnails used to carry on - a long playthrough came
      // back with dozens of pictures and nothing above them.
      if (message.callId && session.turnCardCalls && !session.turnCardCalls.has(message.callId)) return;
      log.push({ kind: 'image', tool: message.tool, file: message.file, caption: String(message.caption || '') });
      return;
    }
    // A tool call or a reply between two stretches of reasoning: noted, so
    // the next stretch is set apart from this one by a blank line. Whether it
    // also starts a new block is decided by what the SAVED log holds - below.
    case 'toolCall':
    case 'chunk':
      if (session.turnThinking && (message.type === 'toolCall' || String(message.text || '').trim())) {
        session.turnThinkingGap = true;
      }
      return;
    case 'thinkingChunk': {
      // One block per stretch of reasoning, in place among the turn's other
      // cards - the transcript draws it the same way. It used to be one block
      // per turn, so every later round of reasoning was added to the block at
      // the very top, and reading what the model thought before its last edit
      // meant scrolling back to where the turn began.
      //
      // A new block only when something that is SAVED came after the last
      // one: a tool card, a diff, an approval. Not everything shown live is
      // saved - tool cards stop after CARD_LOG_MAX in a turn, and the text the
      // model writes mid-turn is not kept at all - and starting a block for
      // those left a reopened chat with dozens of Thinking blocks stacked with
      // nothing between them. Stretches with nothing saved between them stay
      // one block, apart by a blank line.
      const text = String(message.text || '');
      if (!text) return;
      let record = session.turnThinking;
      if (record && log[log.length - 1] !== record) record = null;
      let lead = '';
      if (!record) {
        record = { kind: 'thinking', text: '' };
        session.turnThinking = record;
        log.push(record);
      } else if (session.turnThinkingGap && record.text) {
        lead = '\n\n';
      }
      session.turnThinkingGap = false;
      // One allowance for all of a turn's reasoning together, as before: split
      // into blocks, a long turn would otherwise save many times the cap.
      const used = session.turnThinkingChars || 0;
      const room = THINKING_CARD_MAX - used;
      const piece = lead + text;
      if (piece.length > room) record.truncated = true;
      if (room > 0) {
        const kept = piece.slice(0, room);
        record.text += kept;
        session.turnThinkingChars = used + kept.length;
      }
      return;
    }
    default:
  }
}

module.exports = {
  beginTurnCards, endTurnCards, recordTranscriptCard, diffCardRecord, auditCardRecord,
  DIFF_CARD_MAX_LINES, DIFF_CARD_MAX_CHARS, DIFF_CARD_TURN_BUDGET, THINKING_CARD_MAX,
};
