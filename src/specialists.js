// ── Specialist model routing ────────────────────────────────────────────────
// A "main" model (navy.model / navy.provider) drives every turn, as always.
// On top of it the user can configure SPECIALIST models — one per task kind —
// each on whatever provider they have an API key for:
//
//   navy.specialists: [
//     { category: 'vision',  provider: 'gemini',    model: 'gemini-3-pro' },
//     { category: 'audio',   provider: 'openai',    model: 'gpt-4o-audio' },
//     { category: 'reverse', provider: 'anthropic', model: 'claude-opus-5-5' },
//   ]
//
// The main model keeps control of the turn and hands ONE sub-task at a time to
// a specialist with the `consult_specialist` tool, getting the answer back to
// continue with. The headline case: a main model that cannot see images (gpt-oss)
// hands the picture plus its own note to the user's vision model, reads the
// answer, and carries on. The specialist runs as a single, isolated call on its
// own provider+model (reusing the escalation plumbing, _streamWithFallback's
// `primary` override) and has no memory of the conversation.
//
// This is a context/quality feature, never a permission one: a specialist is
// read-only (it is given no tools), and nothing it says bypasses a gate.

const path = require('path');

// The preset task kinds the UI offers and the router understands out of the
// box, each with the words a model (or the user) is likely to use for it, so a
// rule written as "vision" and a call asking for "image" still meet. A custom
// category the user types is matched on its own text too (see specialistFor).
const PRESET_CATEGORIES = [
  { id: 'vision',   label: 'Vision (see images)',        synonyms: ['image', 'images', 'picture', 'screenshot', 'see', 'visual', 'ocr', 'diagram', 'ui', 'look'] },
  { id: 'audio',    label: 'Audio (hear sound/voice)',   synonyms: ['sound', 'voice', 'speech', 'transcribe', 'transcription', 'listen', 'music', 'recording'] },
  { id: 'web',      label: 'Web development',            synonyms: ['frontend', 'front-end', 'website', 'html', 'css', 'react', 'webdev', 'web dev', 'ui dev'] },
  { id: 'terminal', label: 'Terminal / benchmarks',      synonyms: ['shell', 'command', 'commands', 'cli', 'benchmark', 'devops', 'bash'] },
  { id: 'reverse',  label: 'Reverse engineering',        synonyms: ['re', 'binary', 'disassembly', 'decompile', 'reverse-engineering', 'reverse engineering'] },
  { id: 'game',     label: 'Game development',           synonyms: ['gamedev', 'game dev', 'unity', 'godot', 'unreal', 'game'] },
  { id: 'security', label: 'Security / cyber',           synonyms: ['cyber', 'cybersec', 'pentest', 'exploit', 'vulnerability', 'ctf', 'cyber gym'] },
  { id: 'decision', label: 'Planning / decisions',       synonyms: ['planning', 'architecture', 'reasoning', 'judge', 'review', 'design'] },
  { id: 'docs',     label: 'Docs / writing',             synonyms: ['documentation', 'writing', 'readme', 'prose'] },
  { id: 'data',     label: 'Data / databases',           synonyms: ['sql', 'database', 'dataframe', 'analytics', 'data analysis'] },
];

const norm = (s) => String(s || '').trim().toLowerCase();

// Turns whatever is in settings into a clean list, dropping entries that could
// not route (no category / provider / model). Pure.
function normalizeSpecialists(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    const category = norm(r.category || r.when || r.task);
    const provider = norm(r.provider);
    const model = String(r.model || '').trim();
    if (!category || !provider || !model) continue;
    // One model per category — the first wins, matching "first rule that fits".
    if (seen.has(category)) continue;
    seen.add(category);
    out.push({ category, provider, model });
  }
  return out;
}

// The specialist configured for a requested category, or null. Matched in order
// of certainty: the exact category, then a preset whose id OR synonyms cover
// both the request and a configured category, then a loose substring either
// way — so "look at this image" finds the "vision" rule, and a custom "shaders"
// rule is found by asking for "shaders".
function specialistFor(list, category) {
  const want = norm(category);
  if (!want || !Array.isArray(list) || !list.length) return null;

  const exact = list.find(s => s.category === want);
  if (exact) return exact;

  // Every preset the request names - by id or synonym, as whole words - and
  // then the first of those the user configured. Matching inside words sent
  // "database review" to reverse engineering ("re" in "review") and "build
  // the guide" to vision ("ui" in "build"); and stopping at the FIRST preset
  // named lost the data specialist for "database review", which names
  // planning ("review") first.
  const wanted = presetsFor(want);
  for (const preset of wanted) {
    const byPreset = list.find(s => s.category === preset.id || presetsFor(s.category).some(p => p.id === preset.id));
    if (byPreset) return byPreset;
  }

  // Loose: a configured category named in the request as a word, or the
  // request named in the category.
  return list.find(s => hasWord(want, s.category) || hasWord(s.category, want)) || null;
}

// Whether `phrase` appears in `text` as whole words: "re" is in "re work" but
// not in "review", "data" is in "data analysis" but not in "metadata".
function hasWord(text, phrase) {
  const p = norm(phrase);
  if (!p) return false;
  const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`).test(norm(text));
}

// The presets a piece of text names, in preset order.
function presetsFor(text) {
  const t = norm(text);
  if (!t) return [];
  return PRESET_CATEGORIES.filter(p => p.id === t || hasWord(t, p.id) || p.synonyms.some(syn => hasWord(t, syn)));
}

// A short, human label for a configured category — the preset's name if it is
// one, else the raw text the user typed.
function categoryLabel(category) {
  const preset = PRESET_CATEGORIES.find(p => p.id === norm(category));
  return preset ? preset.label : String(category || '').trim();
}

// How many characters of the specialist's own reply ride back into the main
// model's context as the tool result. A specialist answer is a focused finding,
// not a document; past this it is almost always the model repeating itself.
const SPECIALIST_REPLY_CHARS = 8000;
// How long a specialist may take to answer - as long as the turn's watchdog
// allows a silent model call.
const SPECIALIST_TIMEOUT_MS = 180_000;

// A reply from a model that took the image but cannot see it ("I can't view the
// image", "no image was attached").
const SPECIALIST_BLIND_REPLY = new RegExp(
  '\\b(?:can(?:no|\u2019|\')t|cannot|unable to|not able to|don(?:\u2019|\')t have the ability to)\\s+(?:actually\\s+|directly\\s+)?(?:see|view|access|process|open|analy[sz]e|look at)\\b[^.\\n]{0,60}\\b(?:image|picture|photo|attachment|screenshot)'
  + '|\\bno (?:image|picture|photo|attachment)\\b[^.\\n]{0,40}(?:attach|provid|includ|visible|came through)'
  + '|\\b(?:image|picture|photo)\\b[^.\\n]{0,30}(?:was not|wasn\u2019t|wasn\'t|is not|isn\u2019t|isn\'t) (?:provided|attached|included|visible)', 'i');

// A provider error that means "this model takes no images" (same family of
// messages extension.js recognises as isImageRejection, plus Ollama's own
// "image input is not supported" / missing mmproj).
const SPECIALIST_IMAGE_REJECTION = /image input is not supported|mmproj|does not support image|image input|images? (?:are|is) not supported|vision (?:is )?not supported|multimodal|no(?:t)? support(?:s)? images/i;

// navy.apiBase belongs to the main provider: a specialist on that same
// provider (a custom endpoint above all) uses it, one on any other provider
// uses that provider's own. Listing and consulting used to disagree - the list
// came from the main provider's URL, the call went to the default one.
function specialistApiBase(config, provider) {
  return norm(provider) === norm(config.get('provider', 'ollama')) ? String(config.get('apiBase', '') || '') : '';
}

const SPECIALIST_METHODS = {
  // The configured specialists, cleaned. Cached per turn is unnecessary — it is
  // read once per consult, which is rare.
  _specialists() {
    const vscode = require('vscode');
    return normalizeSpecialists(vscode.workspace.getConfiguration('navy').get('specialists', []));
  },

  _hasSpecialists() {
    return this._specialists().length > 0;
  },

  // The configured vision specialist, or null — so the "you can't see this
  // image" notes can offer the model a way through instead of a dead end.
  _visionSpecialist() {
    return specialistFor(this._specialists(), 'vision');
  },

  // Whether the model driving the turn should be treated as unable to see, with
  // a vision specialist other than itself to look instead. Known-blind (the
  // provider said so, or it rejected an image earlier) or a model family known
  // to be text-only: gpt-oss accepts an image and ignores it, so it can never
  // be learnt from a rejection. A vision specialist is never routed to itself.
  _mainModelIsBlind(model) {
    const spec = this._visionSpecialist();
    if (!spec || spec.model === model) return false;
    return !this._modelSeesImages(model) || /gpt-oss/i.test(String(model || ''));
  },

  // The automatic half of vision routing. The main model cannot see the images
  // attached to this turn, so the vision specialist looks at them first and the
  // main model gets its description to work from. Relying on the main model to
  // call consult_specialist itself did not work: gpt-oss, told the image had
  // been removed, asked the user to describe it instead. Returns the note to
  // put where the images were, or '' when there is no vision specialist or no
  // image.
  async _describeImagesForBlindModel(userText) {
    const spec = this._visionSpecialist();
    const images = Array.isArray(this._session?.turnImages) ? this._session.turnImages : [];
    if (!spec || !images.length) return '';
    const many = images.length > 1;
    const ask = `The user attached ${many ? `${images.length} images` : 'an image'} to this message: "${String(userText || '').trim().slice(0, 1500)}"\n\n`
      + `Describe ${many ? 'each image' : 'the image'} in full detail: any text exactly as written, logos and brand names (name the brand if you recognise it), people, objects, colours, layout, charts, code or UI shown — focusing on what matters for the user's message. If you can answer their question from the image, answer it too.`;
    const r = await this._consultSpecialist(spec, 'vision', ask);
    if (r.ok) {
      this.view?.webview.postMessage({ type: 'systemNotice', text: `↩ **${spec.model}** looked at the ${many ? 'images' : 'image'} (${r.chars} characters) and passed it to the main model.` });
      return `[You cannot see images, so Navy had the vision specialist look at the attached ${many ? 'images' : 'image'} for you.\n\n${r.text}\n\n`
        + `Work from this description as if you had seen the image yourself. Do not ask the user to describe or re-upload it.]`;
    }
    // Failed: say so to the user, with the reason, and to the main model,
    // honestly - an error must never reach it dressed as a description.
    if (r.stopped) return '';
    this.view?.webview.postMessage({ type: 'systemNotice', text: `⚠️ The Vision specialist could not look at the image: ${r.problem}` });
    return `[The user attached ${many ? 'images' : 'an image'}, which you cannot see, and the vision specialist could not read ${many ? 'them' : 'it'}: ${r.problem}\n\n`
      + `Tell the user plainly that the image could not be read and why, and what to change. Do not guess what the image shows.]`;
  },

  // One sentence appended to a can't-see-image note when a vision specialist
  // exists, telling the main model exactly how to get the image looked at.
  _visionConsultHint() {
    const spec = this._visionSpecialist();
    return spec
      ? ` You CAN see it indirectly: call consult_specialist("vision", "<what you need to know about the image, and why>") and ${spec.model} will look at it and tell you.`
      : '';
  },

  // Appended to the wire tool schema (see llm.js) only when specialists exist
  // and we are not already inside a specialist call — a specialist is a plain
  // Q&A and must not be able to consult further.
  _specialistToolsApi() {
    if (this._session?._inSpecialistConsult) return [];
    if (!this._hasSpecialists()) return [];
    const { CONSULT_SPECIALIST_API } = require('./providers/tools.js');
    return CONSULT_SPECIALIST_API ? [CONSULT_SPECIALIST_API] : [];
  },

  // Lists the models available on ANY provider (not just the active one), using
  // that provider's own saved API key — so the Specialists UI can fill a rule's
  // model dropdown for whatever provider the user picked. Posts the result to
  // the webview; returns nothing. Reuses the same request builder and fetcher
  // as the main model picker, so a provider that lists there lists here too.
  async getSpecialistModels(provider) {
    const vscode = require('vscode');
    const { ollamaAuthHeaders } = require('./providers/endpoints.js');
    const prov = norm(provider);
    if (!prov) return;
    const config = vscode.workspace.getConfiguration('navy');
    const apiKey = await this.context.secrets.get('navy.apiKey.' + prov)
                || await this.context.secrets.get('navy.apiKey') || '';
    const host = config.get('host', 'http://localhost:11434').replace(/\/$/, '');
    try {
      let models;
      if (prov === 'ollama') {
        const base = this._ollamaBase();
        const res = await fetch(base + '/api/tags', { headers: ollamaAuthHeaders(apiKey) });
        if (!res.ok) throw new Error('Ollama returned ' + res.status);
        const data = await res.json();
        models = (data.models || []).map(m => m.name || m.model).filter(Boolean).sort();
      } else {
        const req = this._modelListRequest(prov, specialistApiBase(config, prov), host, apiKey);
        const raw = new Map();
        models = this._sanitizeModelList(prov, await this._fetchModelList(req.url, req.headers, null, raw) || [], raw);
        this._noteLivePrices(prov, raw);
      }
      this.view?.webview.postMessage({ type: 'specialistModels', provider: prov, models: models || [] });
    } catch (e) {
      this.view?.webview.postMessage({ type: 'specialistModels', provider: prov, models: [], error: e.message });
    }
  },

  // The tool. Routes `category` to a configured model, runs the question on it,
  // and returns its answer for the main model to continue with.
  async toolConsultSpecialist(category, question) {
    const q = String(question || '').trim();
    if (!q) return 'Error: question is required — tell the specialist what you need and why, in full.';
    const list = this._specialists();
    if (!list.length) {
      return 'No specialist models are configured. The user can add them in Settings → Specialists (a category, a provider, and a model). Until then, do this yourself or tell the user what you need.';
    }
    const spec = specialistFor(list, category);
    if (!spec) {
      const names = list.map(s => `"${s.category}"`).join(', ');
      return `No specialist is configured for "${String(category || '').trim()}". Configured categories: ${names}. Ask for one of those, or do it yourself.`;
    }
    return await this._runSpecialistConsult(spec, String(category || '').trim(), q);
  },

  // Runs one isolated call on the specialist's own provider+model. Vision and
  // any image-bearing category get the current turn's image(s) attached so the
  // specialist can actually look; everything else is text. Tracks the tokens
  // onto the turn (same billing channel as delegate_research) and tells the
  // user which model took the sub-task.
  // The string form, for the consult_specialist tool result: the answer, or the
  // reason there was none.
  async _runSpecialistConsult(spec, category, question) {
    const r = await this._consultSpecialist(spec, category, question);
    return r.ok ? r.text : r.problem;
  },

  // One isolated call. Returns { ok, text, chars } or { ok:false, problem }.
  async _consultSpecialist(spec, category, question) {
    const vscode = require('vscode');
    const { streamAssistant } = require('./providers/llm.js');
    const config = vscode.workspace.getConfiguration('navy');
    const host = config.get('host', 'http://localhost:11434').replace(/\/$/, '');
    const label = categoryLabel(spec.category);

    // Tell the user, plainly, who is handling this — the feature the request
    // asked for ("a simple message like the name of the model handling it").
    this.view?.webview.postMessage({
      type: 'systemNotice',
      text: `🔀 Consulting **${spec.model}** (${spec.provider}) for ${label}: ${question.slice(0, 120)}${question.length > 120 ? '…' : ''}`,
    });

    // Attach images when the kind is visual and the turn carried some. Reusing
    // the OpenAI-compatible content-array shape the main turn already builds.
    // Only a visual task gets the images: matched as words, so "requirements"
    // ("ui") or "oversee" ("see") no longer sends a text-only specialist the
    // turn's pictures - which it then refused, with an error about Vision.
    const isVision = (text) => presetsFor(text).some(p => p.id === 'vision');
    const wantsImages = isVision(category) || isVision(spec.category);
    const turnImages = Array.isArray(this._session?.turnImages) ? this._session.turnImages : [];
    const shot = this._session?.latestScreenshot ? [this._session.latestScreenshot] : [];
    const images = wantsImages ? [...turnImages, ...shot] : [];
    const sys = `You are a ${label} specialist model, consulted for ONE focused task by another AI agent inside the Navy Coder editor. You have NO memory of their conversation — what is below is all you know. Answer only what is asked, concisely and concretely, in plain text; do not ask follow-up questions. If an image is attached, examine it closely and describe exactly what is relevant to the question.`;
    const userContent = images.length
      ? [{ type: 'text', text: question }, ...images.map(url => ({ type: 'image_url', image_url: { url } }))]
      : question;
    const messages = [{ role: 'system', content: sys }, { role: 'user', content: userContent }];

    // Same Ollama server the Specialists list was fetched from (_ollamaBase):
    // Ollama Cloud when that is the configured mode, else the local host.
    const override = { aiProvider: spec.provider, apiBase: specialistApiBase(config, spec.provider), ollamaMode: config.get('ollamaMode', 'local') };
    // A configured 0 (fully deterministic) is a real choice, not "unset".
    const t = Number(config.get('temperature', 0.2));
    const temperature = Number.isFinite(t) ? t : 0.2;

    // Guard against a specialist being handed the consult tool (no recursion),
    // and pass an empty tool set so it just answers.
    const prevFlag = this._session ? this._session._inSpecialistConsult : false;
    if (this._session) this._session._inSpecialistConsult = true;
    // Its own controller: Stop reaches it through the turn's, and a provider
    // that never answers is given up on rather than holding the turn forever
    // (the turn's watchdog is not running while a tool works).
    const parent = this.abortController?.signal || null;
    const ctrl = new AbortController();
    const onStop = () => ctrl.abort();
    if (parent) { if (parent.aborted) ctrl.abort(); else parent.addEventListener('abort', onStop, { once: true }); }
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, SPECIALIST_TIMEOUT_MS);
    try {
      const streamed = await streamAssistant(
        this, host, spec.model, messages, temperature,
        ctrl.signal, () => {}, override, []);
      const tc = streamed.tokenCounts || { prompt: 0, completion: 0 };
      if (this.subAgentTokens) { this.subAgentTokens.prompt += tc.prompt; this.subAgentTokens.completion += tc.completion; }
      const text = String(streamed.text || '').trim();
      if (!text) {
        return { ok: false, problem: `[${spec.model} returned no answer${images.length ? '' : ' (no image was attached — if this needed one, note that none was available)'}.]` };
      }
      // A model without vision often ACCEPTS the image and answers "I can't see
      // it" - that is a failed consult, not a description to hand on.
      if (images.length && text.length < 700 && SPECIALIST_BLIND_REPLY.test(text)) {
        return { ok: false, problem: `${spec.model} (${spec.provider}) replied that it cannot see the image, so it is not a vision-capable model. Choose one that is for Vision in Settings → Specialists.` };
      }
      const clipped = text.length > SPECIALIST_REPLY_CHARS
        ? text.slice(0, SPECIALIST_REPLY_CHARS) + '\n\n[…specialist answer truncated.]'
        : text;
      return { ok: true, text: `${spec.model} (${label}) says:\n\n${clipped}`, chars: text.length };
    } catch (e) {
      if (parent?.aborted) return { ok: false, stopped: true, problem: '[Specialist consult interrupted by Stop.]' };
      if (timedOut) {
        return { ok: false, problem: `${spec.model} (${spec.provider}) did not answer within ${Math.round(SPECIALIST_TIMEOUT_MS / 60000)} minutes, so Navy stopped waiting. Do this yourself or tell the user.` };
      }
      // The provider refusing an image is the commonest way a non-vision model
      // shows up; say what to do about it rather than echoing the raw error.
      if (images.length && SPECIALIST_IMAGE_REJECTION.test(String(e.message || ''))) {
        return { ok: false, problem: `${spec.model} (${spec.provider}) cannot take images, so it cannot be the Vision specialist. Choose a vision-capable model for Vision in Settings → Specialists.` };
      }
      // A model the provider doesn't know: almost always a name typed or saved
      // for a different server (Ollama local names cloud models "x:cloud").
      if (/\b404\b|not found/i.test(String(e.message || ''))) {
        return { ok: false, problem: `${spec.provider} has no model named "${spec.model}". Pick it again from the list in Settings → Specialists, so the name matches what the provider serves.` };
      }
      return { ok: false, problem: `Could not reach the ${label} specialist (${spec.provider}/${spec.model}): ${e.message}. Do this yourself or tell the user.` };
    } finally {
      clearTimeout(timer);
      parent?.removeEventListener('abort', onStop);
      if (this._session) this._session._inSpecialistConsult = prevFlag;
    }
  },
};

// streamAssistant (llm.js) and CONSULT_SPECIALIST_API (tools.js) are required
// lazily INSIDE the methods that use them, resolved at call time against the
// already-loaded module cache — so this file stays pure for its unit tests
// (normalizeSpecialists / specialistFor need no vscode and no provider).

module.exports = {
  SPECIALIST_METHODS, PRESET_CATEGORIES,
  normalizeSpecialists, specialistFor, categoryLabel, SPECIALIST_REPLY_CHARS, presetsFor, hasWord, specialistApiBase,
};
