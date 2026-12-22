'use strict';

// Asking the person, when the request could mean more than one thing.
//
// A model that misreads a request does not stop - it spends the whole turn
// building the wrong thing, confidently, and the person finds out at the end.
// The cost of asking is one exchange; the cost of guessing wrong is the turn.
//
// So ask_user puts the question in the chat as a card with the two to four
// readings the model actually sees, the one it would pick marked as the
// recommendation, and a box for an answer none of them covers. It is a
// question, not a permission gate: nothing is waiting on a decision about
// safety, so it never goes through the approval machinery, and the tool
// returns the answer as the tool result for the same turn to carry on with.
//
// The waiting is the same shape as an approval (a promise parked in a map on
// the session, resolved by a message from the panel), which is what makes Stop,
// closing the panel and switching chats already work: those paths cancel a
// pending question the same way they cancel a pending approval, and a cancelled
// question tells the model to decide for itself rather than leaving the turn
// hanging on an answer that is never coming.

//
// It is also how the model asks for what only the person has. A question
// with no options is a box to type into - a username, a URL, a path, a value -
// with `input.kind` saying what (a `secret` is masked everywhere but the
// model's own copy), and `suggestions` to fill it with one click. Several
// questions can share one card (`questions`), answered with one Send, so a
// model that needs three things asks once instead of three times; and
// `multiple` lets a choice take more than one option.

const QUESTION_MAX = 300;   // a question that needs more than this is not a question
const LABEL_MAX = 80;       // labels are buttons, and a button is not a paragraph
const DETAIL_MAX = 200;
const MIN_OPTIONS = 2;      // one option is a statement, not a choice
const MAX_OPTIONS = 6;
const MAX_QUESTIONS = 5;    // a card, not a questionnaire
const MAX_SUGGESTIONS = 6;
const SUGGESTION_MAX = 120;
const PLACEHOLDER_MAX = 80;
const INPUT_KINDS = ['text', 'long', 'secret', 'url', 'path', 'number', 'email'];
const SECRET_MASK = '••••••';

const NO_PANEL = 'Error: there is no chat panel to ask in. Choose the most reasonable option yourself, say which you chose and why, and carry on.';
const ALREADY_ASKING = 'Error: a question is already waiting for an answer. Wait for it rather than asking another.';

const CANCELLED = 'No answer: the question was cancelled (the turn was stopped, or the chat was closed). '
  + 'Do not ask again - choose the most reasonable option, say plainly which you chose and why, and carry on.';

// The options of one question: trimmed, bounded, de-duplicated, at most one
// recommended. An error when there are some, but too few to be a choice.
function normalizeOptions(raw) {
  const seen = new Set();
  const options = [];
  for (const o of raw) {
    // A model that sends plain strings means the same thing as {label}.
    const label = String((o && typeof o === 'object' ? o.label : o) || '').trim().slice(0, LABEL_MAX);
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const detail = String((o && typeof o === 'object' ? o.detail : '') || '').trim().slice(0, DETAIL_MAX);
    const option = { label };
    if (detail) option.detail = detail;
    if (o && typeof o === 'object' && o.recommended) option.recommended = true;
    options.push(option);
    if (options.length === MAX_OPTIONS) break;
  }
  if (options.length < MIN_OPTIONS) {
    return { error: `ask_user needs ${MIN_OPTIONS} to ${MAX_OPTIONS} distinct options — if there is only one way to read the request, there is nothing to ask about.` };
  }
  // At most one recommendation, or the badge says nothing.
  let marked = false;
  for (const o of options) {
    if (!o.recommended) continue;
    if (marked) delete o.recommended;
    marked = true;
  }
  return { options };
}

// What a typed answer is for: its kind, a placeholder, and values the person
// can fill it with in one click. `input` may be an object or just its kind.
function normalizeInput(raw) {
  const o = raw && typeof raw === 'object' ? raw : { kind: raw };
  const kind = INPUT_KINDS.includes(String(o.kind || '').toLowerCase()) ? String(o.kind).toLowerCase() : 'text';
  const input = { kind };
  const placeholder = String(o.placeholder || '').trim().slice(0, PLACEHOLDER_MAX);
  if (placeholder) input.placeholder = placeholder;
  // A suggestion is a value to type, so a secret has none - offering one
  // would mean the model already knows it.
  if (kind !== 'secret') {
    const seen = new Set();
    const suggestions = [];
    for (const s of Array.isArray(o.suggestions) ? o.suggestions : []) {
      const v = String(s ?? '').trim().slice(0, SUGGESTION_MAX);
      if (!v || seen.has(v.toLowerCase())) continue;
      seen.add(v.toLowerCase());
      suggestions.push(v);
      if (suggestions.length === MAX_SUGGESTIONS) break;
    }
    if (suggestions.length) input.suggestions = suggestions;
  }
  return input;
}

// One question: a choice (options, maybe `multiple`), or a box to type an
// answer into (`input`, or simply no options - the model is asking for a value,
// not offering readings). A choice also gets a box for an answer none of the
// options covers.
function normalizeOne(q = {}) {
  const question = String(q.question || '').trim().slice(0, QUESTION_MAX);
  if (!question) return { error: 'ask_user needs a question.' };
  const out = { question };
  const rawOptions = Array.isArray(q.options) ? q.options : [];
  if (rawOptions.length) {
    const n = normalizeOptions(rawOptions);
    if (n.error) return n;
    out.options = n.options;
    if (q.multiple) out.multiple = true;
  }
  if (q.input || !out.options) out.input = normalizeInput(q.input || 'text');
  if (q.optional) out.optional = true;
  return out;
}

// What the model sent, as a card the panel can draw: trimmed, bounded,
// de-duplicated, and rejected with a reason when it is not a real question.
//   - the classic card: one question, 2-6 options, pick one. Unchanged, and
//     what a model that knows nothing of the rest still sends.
//   - anything else - typed answers, several picks, several questions - comes
//     back with `questions`, which the panel draws as a short form.
function normalizeQuestion(args = {}) {
  if (Array.isArray(args.questions) && args.questions.length) {
    const title = String(args.question || args.title || '').trim().slice(0, QUESTION_MAX);
    const questions = [];
    for (const [i, q] of args.questions.slice(0, MAX_QUESTIONS).entries()) {
      const n = normalizeOne(q);
      if (n.error) return { error: `question ${i + 1}: ${n.error}` };
      questions.push(n);
    }
    return { question: title || (questions.length === 1 ? questions[0].question : 'A few questions'), options: [], questions };
  }
  const one = normalizeOne(args);
  if (one.error) return one;
  if (one.options && !one.multiple && !one.input && !one.optional) return { question: one.question, options: one.options };
  return { question: one.question, options: one.options || [], questions: [one] };
}

// A form's answers as the model reads them - or, `masked`, as the chat shows
// and saves them: a secret's value is the model's alone.
function formAnswerText(answers, questions, masked = false) {
  const list = Array.isArray(answers) ? answers : [];
  const lines = questions.map((q, i) => {
    const a = list[i] || {};
    const labels = Array.isArray(a.labels) ? a.labels.map(l => String(l).trim()).filter(Boolean) : [];
    const typed = String(a.text ?? '').trim();
    let v;
    if (labels.length) v = 'chose ' + labels.map(l => `"${l}"`).join(', ');
    else if (a.label) v = `chose "${String(a.label).trim()}"`;
    else if (typed && q.input?.kind === 'secret') {
      v = masked ? SECRET_MASK
        : `gave a secret, for you alone - never repeat it in a reply, a plan or a summary, and write it into a file only if that is what it is for: ${typed}`;
    } else if (typed) v = `"${typed}"`;
    else v = '(left blank)';
    return `${i + 1}. ${q.question} -> ${v}`;
  });
  return 'The person answered:\n' + lines.join('\n') + '\nCarry on with that.';
}

// The answer as the chat may show and keep it: a secret's value replaced.
function maskAnswer(answer, questions) {
  if (!answer || !Array.isArray(answer.answers) || !Array.isArray(questions)) return answer;
  return {
    ...answer,
    answers: answer.answers.map((a, i) => (questions[i]?.input?.kind === 'secret' && a && String(a.text ?? '').trim()
      ? { ...a, text: SECRET_MASK } : a)),
  };
}

// The secret values a form's answer holds - so anything that re-shows the turn
// (an auto-compaction summary) can scrub them.
function secretValues(answer, questions) {
  if (!answer || !Array.isArray(answer.answers) || !Array.isArray(questions)) return [];
  return answer.answers
    .map((a, i) => (questions[i]?.input?.kind === 'secret' ? String(a?.text ?? '').trim() : ''))
    .filter(v => v.length >= 4);   // shorter would scrub ordinary words
}

// `text` with every known secret replaced by the mask.
function scrubSecrets(text, values) {
  let out = String(text ?? '');
  for (const v of values || []) {
    if (v && v.length >= 4) out = out.split(v).join(SECRET_MASK);
  }
  return out;
}

// The answer as the model reads it. A typed answer is quoted as the person's
// own words; a chosen option carries the detail it was chosen with.
function answerText(answer, questions) {
  if (!answer) return CANCELLED;
  if (Array.isArray(answer.answers) && Array.isArray(questions)) return formAnswerText(answer.answers, questions);
  if (answer.text) return `The person answered: "${String(answer.text).trim()}". Carry on with that.`;
  const label = String(answer.label || '').trim();
  if (!label) return CANCELLED;
  const detail = String(answer.detail || '').trim();
  return `The person chose: "${label}"${detail ? ` (${detail})` : ''}. Carry on with that.`;
}

class QuestionMethods {
  // Ask, and wait. The turn is paused here on purpose: the point is to not
  // spend it on the wrong reading.
  async toolAskUser(args = {}) {
    const norm = normalizeQuestion(args);
    if (norm.error) return 'Error: ' + norm.error;
    const webview = this.view?.webview;
    if (!webview) return NO_PANEL;
    if (this.pendingQuestions.size) return ALREADY_ASKING;

    const id = this.generateId();
    webview.postMessage({
      type: 'pendingQuestion', id, question: norm.question, options: norm.options,
      ...(norm.questions ? { questions: norm.questions } : {}),
    });
    const answer = await new Promise((resolve) => {
      this.pendingQuestions.set(id, { resolve, questions: norm.questions || null });
    });
    if (norm.questions && answer && Array.isArray(answer.answers)) {
      const text = formAnswerText(answer.answers, norm.questions);
      const shown = formAnswerText(answer.answers, norm.questions, true);
      if (text === shown) return text;
      // A secret: the model gets it, the chat and the saved chat show the
      // mask, and an auto-compaction summary of this turn scrubs it.
      const s = this._session;
      if (s) s.secretValues = [...new Set([...(s.secretValues || []), ...secretValues(answer, norm.questions)])].slice(-50);
      return { __display: shown, text };
    }
    return answerText(answer);
  }

  // A question Navy itself asks (a turn checkpoint), not the model: the same
  // card, the same ways to answer, but the raw answer comes back - the option
  // chosen, the words typed, or null when it was cancelled (Stop, a closed
  // panel). Null too when there is no panel or a question is already open.
  async _askUserRaw(args = {}) {
    const norm = normalizeQuestion(args);
    if (norm.error) return null;
    const webview = this.view?.webview;
    if (!webview || this.pendingQuestions.size) return null;
    const id = this.generateId();
    webview.postMessage({ type: 'pendingQuestion', id, question: norm.question, options: norm.options });
    return await new Promise((resolve) => {
      this.pendingQuestions.set(id, { resolve });
    });
  }

  // The one place an answer lands, whoever sent it: the panel, a typed reply,
  // or a cancellation. Telling the panel is part of it, so the card settles
  // even when the answer came from somewhere else.
  resolveQuestion(id, answer) {
    const pending = this.pendingQuestions.get(id);
    if (!pending) return false;
    this.pendingQuestions.delete(id);
    pending.resolve(answer || null);
    // The chat (and the chat file it is saved to) gets the answer with any
    // secret masked; only the waiting tool call had the value.
    this.view?.webview.postMessage({ type: 'questionResolved', id, answer: maskAnswer(answer || null, pending.questions) });
    return true;
  }

  // Typing an answer instead of clicking one. People do this - the composer is
  // right there and the question is in the chat - and without this the typed
  // message would queue behind a turn that is itself waiting for the answer,
  // which is a deadlock the person cannot see.
  answerPendingQuestion(text) {
    const answer = String(text || '').trim();
    if (!answer || !this.pendingQuestions.size) return false;
    const [id] = this.pendingQuestions.keys();
    return this.resolveQuestion(id, { text: answer });
  }

  // Stop, a closed panel, a cleared chat: the turn is going away, so the
  // question goes with it rather than parking the turn forever.
  cancelPendingQuestions() {
    for (const id of [...this.pendingQuestions.keys()]) this.resolveQuestion(id, null);
  }
}

module.exports = {
  QuestionMethods, normalizeQuestion, answerText, formAnswerText, maskAnswer, secretValues, scrubSecrets,
  QUESTION_MAX, LABEL_MAX, DETAIL_MAX, MIN_OPTIONS, MAX_OPTIONS, MAX_QUESTIONS, MAX_SUGGESTIONS, INPUT_KINDS, SECRET_MASK,
  NO_PANEL, ALREADY_ASKING, CANCELLED,
};
