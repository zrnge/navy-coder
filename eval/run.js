// Navy eval runner — measures whether Navy actually completes coding tasks.
//
// This is NOT the unit-test suite (`npm test`). That suite mocks the model and
// checks mechanism. This one drives the REAL askNavy() loop against a REAL model
// over the network, in a real temp repo, and scores by inspecting the files that
// ended up on disk.
//
//   npm run eval                                  # all tasks, configured provider/model
//   npm run eval -- --provider ollama --model qwen2.5-coder:7b
//   npm run eval -- --task edit-scope-single-constant
//   npm run eval -- --category edit-precision
//   npm run eval -- --compare eval/results/<file>.json
//
// API keys come from the environment so nothing secret lands in the repo:
//   NAVY_EVAL_API_KEY, or a provider-specific ANTHROPIC_API_KEY / OPENAI_API_KEY / …
//
// A run reports three outcomes, and the distinction matters:
//   PASS  — the repo ended up correct
//   FAIL  — the model did the task wrong (this is the signal)
//   ERROR — the harness or provider broke (auth, network, timeout). NOT counted
//           as a model failure; a run with errors is reported as incomplete.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const { createVscodeMock, installVscodeMock, uninstallVscodeMock } = require(path.join(ROOT, 'test', 'vscode-mock.js'));
const { TASKS } = require('./tasks.js');
const { HARD_TASKS } = require('./tasks-hard.js');

// ── CLI ──────────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const out = { concurrency: 1, timeout: 180000, maxSteps: 30, config: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--provider')      out.provider = argv[++i];
    else if (a === '--model')    out.model = argv[++i];
    else if (a === '--task')     out.task = argv[++i];
    else if (a === '--category') out.category = argv[++i];
    else if (a === '--suite')    out.suite = argv[++i];
    else if (a === '--compare')  out.compare = argv[++i];
    else if (a === '--fail-on-regression') out.failOnRegression = true;
    else if (a === '--timeout')  out.timeout = parseInt(argv[++i], 10) * 1000;
    else if (a === '--max-steps') out.maxSteps = Math.max(1, parseInt(argv[++i], 10) || 30);
    else if (a === '--host')     out.host = argv[++i];
    else if (a === '--keep')     out.keep = true;
    else if (a === '--trace')    out.trace = true;
    else if (a === '--label')    out.label = argv[++i];
    else if (a === '--repeat')   out.repeat = Math.max(1, parseInt(argv[++i], 10) || 1);
    else if (a === '--config') {
      // Any navy.* setting, as key=value — this is how an A/B run pins the
      // variable under test (e.g. --config reducedToolset=off for the arm
      // that measures the OLD behavior). Coerce the obvious scalar types so
      // boolean/number settings compare correctly against their defaults.
      const [k, ...rest] = String(argv[++i] || '').split('=');
      const raw = rest.join('=');
      const v = raw === 'true' ? true : raw === 'false' ? false
        : raw !== '' && !isNaN(Number(raw)) ? Number(raw) : raw;
      if (k) out.config[k] = v;
    }
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

const HELP = `
Navy eval runner

  npm run eval                                   run every task
  npm run eval -- --provider ollama --model qwen2.5-coder:7b
  npm run eval -- --task <id>                    run one task
  npm run eval -- --category edit-precision      run one category
  npm run eval -- --suite hard                   the hard tier (eval/tasks-hard.js); 'all' runs both
  npm run eval -- --compare <results.json>       diff against a previous run
  npm run eval -- --fail-on-regression           exit non-zero ONLY for a task that
                                                 used to pass and now doesn't (needs
                                                 --compare; for scheduled CI)
  npm run eval -- --timeout 240                  per-task timeout in seconds
  npm run eval -- --max-steps 30                 model calls a turn may make before the
                                                 harness stops it and scores what it did
  npm run eval -- --keep                         keep temp repos for inspection
  npm run eval -- --trace                        print each tool call, result and the reply
  npm run eval -- --config <key>=<value>         set any navy.* setting for the run (repeatable)
  npm run eval -- --label <name>                 tag the saved results file (e.g. an A/B arm)
  npm run eval -- --repeat 3                     run every task N times and report the majority

API key: set NAVY_EVAL_API_KEY (or ANTHROPIC_API_KEY / OPENAI_API_KEY / …).
Local Ollama needs no key.
`;

// ── Per-task sandbox helpers ─────────────────────────────────────────────────
function listFilesRec(dir, base = dir) {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFilesRec(full, base));
    else out.push(path.relative(base, full).replace(/\\/g, '/'));
  }
  return out;
}

function runNodeIn(dir, file, source, timeout = 10000) {
  return new Promise((resolve) => {
    // A probe file lets a checker exercise the module the model produced without
    // requiring the model to have written an entry point of its own.
    if (source != null) {
      try { fs.writeFileSync(path.join(dir, file), source); }
      catch (e) { return resolve({ ok: false, stdout: '', stderr: 'probe write failed: ' + e.message }); }
    }
    let stdout = '', stderr = '', done = false, timer = null;
    // Clear the timer on completion — leaving it armed meant every finished
    // probe still tried to kill a PID later, which the OS may have reused.
    const finish = (r) => {
      if (done) return;
      done = true;
      if (timer) { clearTimeout(timer); timer = null; }
      resolve(r);
    };
    try {
      const child = spawn(process.execPath, [path.join(dir, file)], { cwd: dir, windowsHide: true });
      child.stdout.on('data', d => { stdout += d.toString(); });
      child.stderr.on('data', d => { stderr += d.toString(); });
      child.on('close', code => finish({ ok: code === 0, stdout, stderr }));
      child.on('error', e => finish({ ok: false, stdout, stderr: e.message }));
      timer = setTimeout(() => {
        if (done) return;
        try { child.kill(); } catch {}
        finish({ ok: false, stdout, stderr: 'probe timed out' });
      }, timeout);
    } catch (e) {
      finish({ ok: false, stdout: '', stderr: e.message });
    }
  });
}

// `extra` carries what only a multi-turn or approval task needs:
//   replies   - every turn's reply, in order (`reply` is the last one)
//   proposals - the file of every diff the user was asked to approve
function makeCheckContext(dir, task, reply, extra = {}) {
  const read = (f) => { try { return fs.readFileSync(path.join(dir, f), 'utf8'); } catch { return null; } };
  return {
    dir,
    reply: reply || '',
    replies: extra.replies || [reply || ''],
    proposals: extra.proposals || [],
    seed: task.files,
    read,
    exists: (f) => fs.existsSync(path.join(dir, f)),
    json: (f) => { const t = read(f); if (t == null) return null; try { return JSON.parse(t); } catch { return null; } },
    list: () => listFilesRec(dir),
    unchanged: (f) => read(f) === task.files[f],
    runNode: (file, source) => runNodeIn(dir, file, source),
  };
}

// ── Running one task ─────────────────────────────────────────────────────────
async function runTask(task, cfg, vscodeMock) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'navy-eval-'));
  const started = Date.now();
  let provider;
  try {
    for (const [rel, content] of Object.entries(task.files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }

    const { NavyCoderViewProvider } = require(path.join(ROOT, 'src', 'extension.js'));
    provider = new NavyCoderViewProvider({
      secrets: { get: async () => cfg.apiKey, store: async () => {} },
      subscriptions: [],
      globalState: { get: () => undefined, update: async () => {} },
      extensionUri: { fsPath: dir, path: dir, scheme: 'file' },
      extension: { packageJSON: { version: 'eval' } },
    });
    provider.projectRoot = dir;
    // Skip the real wsl.exe probe — irrelevant to scoring, costs time per task.
    provider._wslCache = { available: false };

    let chunks = [];
    // Errors the turn showed the user. A provider failure - server down,
    // bad key, rate limit - arrives as an `error` message, not reply text,
    // so a run against a dead server used to score every task FAIL (the
    // repo untouched) instead of ERROR: an outage read as a model that
    // could do nothing.
    let turnErrors = [];
    // Navy itself no longer stops a turn after a fixed number of steps, so the
    // harness does: a model that loops is stopped here and its work scored -
    // a FAIL, as it was when navy.maxToolIterations ended the turn. Left to the
    // timeout, it became an ERROR, which is not counted, and pass rates rose.
    let stepCapped = false;
    // Token accounting rides on the same tokenCount messages the cost gauge
    // uses — prompt tokens across a whole task is the direct measure of what a
    // config change (e.g. the reduced tool set) actually saves, where pass/fail
    // alone can't distinguish "same result, cheaper" from "no effect".
    const tokens = { prompt: 0, completion: 0, modelCalls: 0 };
    // Every diff the user was asked to approve, by file: what a person sitting
    // at the panel would have seen, which is an outcome in its own right when
    // the task is about what happens after they say no.
    const proposals = [];
    provider.view = { webview: { postMessage: (m) => {
      // --trace: what the turn did, as it happens - the only way to see WHY a
      // task failed, when the score says only that it did.
      if (cfg.trace) {
        const one = (v) => String(v ?? '').replace(/\s+/g, ' ').slice(0, 160);
        if (m.type === 'toolCall') console.log(`      → ${m.tool} ${one(JSON.stringify(m.args || {}))}`);
        else if (m.type === 'toolResult') console.log(`        ← ${one(m.result)}`);
        else if (m.type === 'pendingQuestion') console.log(`      ? ask_user: ${one(m.question)}`);
        else if (m.type === 'systemNotice' || m.type === 'error') console.log(`      ! ${m.type}: ${one(m.text || m.message)}`);
      }
      if (m.type === 'stepProgress' && Number(m.step) > cfg.maxSteps && !stepCapped) {
        stepCapped = true;
        if (cfg.trace) console.log(`      ! step limit: stopped after ${cfg.maxSteps} model calls`);
        provider.abortController?.abort();
      }
      if (m.type === 'chunk' && m.text) chunks.push(m.text);
      else if (m.type === 'error') turnErrors.push(String(m.message || m.text || 'error'));
      else if (m.type === 'pendingDiff') proposals.push(String(m.path || '').replace(/\\/g, '/').replace(/^.*\//, ''));
      // Nobody is at the panel to click an answer, and an unanswered ask_user
      // would hold the turn until it timed out. A task can say what the person
      // would type (`answer`); otherwise the question is cancelled, which tells
      // the model to choose for itself and say which — what Navy promises then.
      else if (m.type === 'pendingQuestion') {
        setImmediate(() => provider.resolveQuestion(m.id, task.answer ? { text: task.answer } : null));
      }
      else if (m.type === 'tokenCount') { tokens.prompt += m.prompt || 0; tokens.completion += m.completion || 0; tokens.modelCalls++; }
    } } };

    // The turn must be able to finish on its own: auto-approve, or every write
    // blocks forever waiting for a click that will never come. Both gates —
    // navy.approvalMode covers the writes, navy.commandApproval the commands
    // and processes the tasks run to verify their own work.
    Object.assign(vscodeMock.ctrl.config, {
      approvalMode: 'auto-approve',
      commandApproval: 'auto-approve',
      provider: cfg.provider,
      model: cfg.model,
      host: cfg.host,
      inlineCompletions: false,
      embeddingModel: cfg.embeddingModel || '',
      apiBase: '',
      systemPrompt: '',
      // As Navy ships. --config selfReview=on to measure the review.
      selfReview: 'off',
      // --config overrides land LAST so they win over the harness defaults.
      ...cfg.config,
    });
    // Navy reads its thinking level once, when it is created - before the
    // config above existed - so `--config thinkingLevel=max` was ignored and
    // every run measured the default. Applied here so the arm says what it ran.
    if (cfg.config.thinkingLevel) provider.thinkingLevel = String(cfg.config.thinkingLevel);

    // Without this, Ollama runs at its own small default num_ctx and silently
    // truncates the prompt — an eval then measures truncation, not the model
    // (discovered when token accounting showed every call in an A/B reporting
    // exactly ~2050 prompt tokens, both arms). Real Navy fetches the window
    // when a model is picked in the UI; the eval provider skips that path, so
    // do it here. A --config contextWindow=N still clamps the fetched value,
    // same as the user's own setting does.
    if (cfg.provider === 'ollama') {
      try { await provider.fetchModelContext(cfg.host, cfg.model, cfg.apiKey); } catch {}
    }

    // The file the user has open, for tasks about what Navy does with it.
    if (task.activeFile) {
      const fsPath = path.join(dir, task.activeFile);
      vscodeMock.vscode.window.activeTextEditor = {
        document: { fileName: fsPath, languageId: path.extname(fsPath).slice(1) || 'plaintext', uri: { fsPath } },
      };
    }

    // One chat, one or more turns. A task with `turns` runs each in order in
    // the same session, which is the only way to see what a follow-up ("now
    // make it…", "thanks!") does with the turn before it. `rejectWrites` on a
    // turn answers every diff it proposes with Reject, as a person would.
    const turns = task.turns || [{ prompt: task.prompt }];
    const replies = [];
    for (const turn of turns) {
      Object.assign(vscodeMock.ctrl.config, { approvalMode: turn.rejectWrites ? 'ask-always' : 'auto-approve' });
      vscodeMock.ctrl.nextInfo = turn.rejectWrites ? 'Reject' : undefined;
      chunks = [];
      turnErrors = [];
      stepCapped = false;
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; provider.abortController?.abort(); }, cfg.timeout);
      let turnError = null;
      try {
        await provider.askNavy(turn.prompt, false, null, [], []);
      } catch (e) {
        turnError = e;
      } finally {
        clearTimeout(timer);
      }

      if (timedOut) return { id: task.id, category: task.category, status: 'ERROR', reason: `timed out after ${cfg.timeout / 1000}s`, ms: Date.now() - started };
      if (turnError) return { id: task.id, category: task.category, status: 'ERROR', reason: 'turn threw: ' + turnError.message, ms: Date.now() - started };

      const turnReply = chunks.join('');
      if (turnErrors.length) {
        return { id: task.id, category: task.category, status: 'ERROR', reason: 'provider: ' + turnErrors[0].replace(/\s+/g, ' ').slice(0, 160), ms: Date.now() - started };
      }
      // A provider-level failure surfaces as an error message in the transcript
      // rather than a throw — classify it as ERROR so a bad API key or a rate
      // limit is never scored as "the model failed the task".
      if (/API key rejected|rate limit hit|no quota for this model|can't reach the server|is having a temporary problem/i.test(turnReply)) {
        const line = turnReply.split('\n').find(l => l.trim()) || 'provider error';
        return { id: task.id, category: task.category, status: 'ERROR', reason: 'provider: ' + line.slice(0, 120), ms: Date.now() - started };
      }
      replies.push(turnReply);
    }
    const reply = replies[replies.length - 1] || '';
    if (cfg.trace) console.log('      reply: ' + reply.replace(/\s+/g, ' ').slice(0, 600));

    const ctx = makeCheckContext(dir, task, reply, { replies, proposals });
    let verdict;
    try { verdict = await task.check(ctx); }
    catch (e) { return { id: task.id, category: task.category, status: 'ERROR', reason: 'checker threw: ' + e.message, ms: Date.now() - started }; }

    return {
      id: task.id, category: task.category,
      status: verdict.pass ? 'PASS' : 'FAIL',
      reason: verdict.reason + (stepCapped && !verdict.pass ? ` (stopped at the ${cfg.maxSteps}-step limit)` : ''),
      ms: Date.now() - started,
      tokens,
    };
  } catch (e) {
    return { id: task.id, category: task.category, status: 'ERROR', reason: 'harness: ' + e.message, ms: Date.now() - started };
  } finally {
    // The mock is shared by every task: leave it as the next one expects.
    vscodeMock.vscode.window.activeTextEditor = undefined;
    vscodeMock.ctrl.nextInfo = undefined;
    if (provider) {
      clearTimeout(provider._cpSaveTimer);
      clearTimeout(provider._watchdog);
      clearTimeout(provider._embedSaveTimer);
      clearInterval(provider._heartbeat);
      try { provider.mcp?.stop(); } catch {}
    }
    if (!cfg.keep) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      // Navy keeps each project's chats and memory under ~/.navy-coder, keyed
      // by the project folder - so every task left a folder there for a temp
      // repo that no longer exists. Removed with the repo it belongs to.
      try {
        const { projectDataDir } = require(path.join(ROOT, 'src', 'data-dir.js'));
        fs.rmSync(projectDataDir(dir), { recursive: true, force: true });
      } catch {}
    }
    else console.log(`      kept: ${dir}`);
  }
}

// ── Reporting ────────────────────────────────────────────────────────────────
function report(results, cfg) {
  const pass = results.filter(r => r.status === 'PASS');
  const fail = results.filter(r => r.status === 'FAIL');
  const err  = results.filter(r => r.status === 'ERROR');
  const scored = pass.length + fail.length;

  console.log('\n' + '─'.repeat(66));
  console.log(`  ${cfg.provider} / ${cfg.model}`);
  console.log('─'.repeat(66));

  const cats = [...new Set(results.map(r => r.category))];
  for (const cat of cats) {
    const inCat = results.filter(r => r.category === cat);
    const p = inCat.filter(r => r.status === 'PASS').length;
    const s = inCat.filter(r => r.status !== 'ERROR').length;
    console.log(`  ${String(p + '/' + s).padStart(5)}  ${cat}`);
  }

  console.log('─'.repeat(66));
  const pct = scored ? Math.round((pass.length / scored) * 100) : 0;
  console.log(`  SCORE: ${pass.length}/${scored} (${pct}%)` + (err.length ? `  —  ${err.length} errored, run is INCOMPLETE` : ''));
  const tok = results.reduce((a, r) => ({
    prompt: a.prompt + (r.tokens?.prompt || 0),
    completion: a.completion + (r.tokens?.completion || 0),
    modelCalls: a.modelCalls + (r.tokens?.modelCalls || 0),
  }), { prompt: 0, completion: 0, modelCalls: 0 });
  if (tok.modelCalls) {
    console.log(`  TOKENS: ${tok.prompt.toLocaleString()} prompt + ${tok.completion.toLocaleString()} completion over ${tok.modelCalls} model calls (avg ${Math.round(tok.prompt / tok.modelCalls).toLocaleString()} prompt/call)`);
  }
  console.log('─'.repeat(66));

  if (fail.length) {
    console.log('\n  Failures:');
    for (const f of fail) console.log(`    ✕ ${f.id}\n      ${f.reason}`);
  }
  if (err.length) {
    console.log('\n  Errors (not scored — harness/provider problems):');
    for (const e of err) console.log(`    ! ${e.id}\n      ${e.reason}`);
  }
  return { pass: pass.length, fail: fail.length, error: err.length, scored, pct, tokens: tok };
}

function compare(current, baselinePath) {
  let baseline;
  try { baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8')); }
  catch (e) {
    console.log(`\n  (could not read baseline ${baselinePath}: ${e.message})`);
    // No baseline is not a regression. A first scheduled run has nothing to
    // compare against and must not be red for it — it uploads its results so a
    // maintainer can promote them to the baseline.
    return { regressed: [], fixed: [], baselineMissing: true };
  }

  const prev = new Map((baseline.results || []).map(r => [r.id, r.status]));
  const regressed = [], fixed = [];
  for (const r of current) {
    const before = prev.get(r.id);
    if (!before || before === r.status) continue;
    if (before === 'PASS' && r.status === 'FAIL') regressed.push(r);
    if (before === 'FAIL' && r.status === 'PASS') fixed.push(r);
  }

  console.log('\n  vs ' + path.basename(baselinePath) + `  (${baseline.provider}/${baseline.model}, ${baseline.summary?.pct ?? '?'}%)`);
  if (!regressed.length && !fixed.length) {
    console.log('    no status changes');
  } else {
    for (const r of fixed)     console.log(`    ✓ FIXED      ${r.id}`);
    for (const r of regressed) console.log(`    ✗ REGRESSED  ${r.id}\n                 ${r.reason}`);
  }
  return { regressed, fixed, baselineMissing: false };
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log(HELP); return; }

  const { vscode, ctrl } = createVscodeMock();
  installVscodeMock(vscode);

  const cfg = {
    provider: args.provider || 'ollama',
    model: args.model || '',
    host: args.host || 'http://localhost:11434',
    timeout: args.timeout,
    maxSteps: args.maxSteps || 30,
    keep: args.keep,
    trace: args.trace,
    config: args.config || {},
    label: args.label || '',
    repeat: args.repeat || 1,
    apiKey: process.env.NAVY_EVAL_API_KEY
      || process.env[(args.provider || '').toUpperCase() + '_API_KEY']
      || process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY || '',
  };

  if (!cfg.model) {
    console.error('\n  No model specified. Pass --model <name> (see: npm run eval -- --help)\n');
    process.exitCode = 1;
    uninstallVscodeMock();
    return;
  }
  if (cfg.provider !== 'ollama' && cfg.provider !== 'lmstudio' && !cfg.apiKey) {
    console.error(`\n  Provider "${cfg.provider}" needs an API key. Set NAVY_EVAL_API_KEY in your environment.\n`);
    process.exitCode = 1;
    uninstallVscodeMock();
    return;
  }

  // The core suite by default, so a scheduled run keeps comparing against the
  // same tasks its baseline was made from. --task finds a task in either.
  const suite = args.suite || 'core';
  if (!['core', 'hard', 'all'].includes(suite)) {
    console.error(`\n  Unknown --suite "${suite}". Use core, hard or all.\n`);
    process.exitCode = 1;
    uninstallVscodeMock();
    return;
  }
  let tasks = args.task ? [...TASKS, ...HARD_TASKS]
    : suite === 'hard' ? HARD_TASKS : suite === 'all' ? [...TASKS, ...HARD_TASKS] : TASKS;
  if (args.task)     tasks = tasks.filter(t => t.id === args.task);
  if (args.category) tasks = tasks.filter(t => t.category === args.category);
  if (!tasks.length) {
    console.error(`\n  No tasks matched. Known ids:\n${[...TASKS, ...HARD_TASKS].map(t => '    ' + t.id).join('\n')}\n`);
    process.exitCode = 1;
    uninstallVscodeMock();
    return;
  }

  // --repeat runs every task N times. A single pass of this suite cannot tell a
  // real change from a model having a good afternoon: the same 22 tasks on
  // qwen2.5-coder:7b scored 74% and then 28% across two runs of an A/B whose
  // arms differed in one setting. Repetition is what turns "it scored X" into
  // "it scores X most of the time", and a task that passes 2 of 3 times is a
  // different fact from one that passes always — which is why each task's
  // per-run outcomes are kept, not just its best or its last.
  const repeat = Math.max(1, cfg.repeat || 1);
  console.log(`\nRunning ${tasks.length} task(s)${repeat > 1 ? ` x${repeat} runs` : ''} against ${cfg.provider}/${cfg.model}\n`);
  const results = [];
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    process.stdout.write(`  [${String(i + 1).padStart(2)}/${tasks.length}] ${t.id.padEnd(34)}`);
    const runs = [];
    for (let n = 0; n < repeat; n++) runs.push(await runTask(t, cfg, { vscode, ctrl }));

    // The reported status is the majority outcome, so one flaky run neither
    // condemns a task that usually works nor rescues one that usually does not.
    // A tie between PASS and FAIL is reported as FAIL: "passes half the time"
    // is not a pass.
    const tally = (s) => runs.filter(r => r.status === s).length;
    // A genuine majority across all three outcomes. Comparing PASS against FAIL
    // alone reported 1 PASS + 2 ERROR as a pass, which is the harness saying a
    // task works on the strength of a single run it mostly could not measure.
    // PASS must also out-number ERROR; a PASS/FAIL tie goes to FAIL, because
    // "works half the time" is not a pass.
    const status = (tally('PASS') > tally('FAIL') && tally('PASS') > tally('ERROR')) ? 'PASS'
      : tally('FAIL') >= tally('ERROR') && tally('FAIL') > 0 ? 'FAIL' : 'ERROR';
    const chosen = runs.find(r => r.status === status) || runs[0];
    // Averaged, not summed — for every number here. A --repeat 3 arm whose
    // tokens were added up read as a 3x cost regression against a single-run
    // baseline, which is the opposite of what repeating is for: the point is a
    // steadier estimate of one run, not a bigger one.
    const mean = (pick) => Math.round(runs.reduce((a, x) => a + (pick(x) || 0), 0) / runs.length);
    const r = {
      ...chosen,
      status,
      ms: mean(x => x.ms),
      tokens: {
        prompt: mean(x => x.tokens?.prompt),
        completion: mean(x => x.tokens?.completion),
        modelCalls: mean(x => x.tokens?.modelCalls),
      },
      ...(repeat > 1 ? { runs: runs.map(x => x.status), passRate: tally('PASS') / runs.length } : {}),
    };
    results.push(r);

    const mark = status === 'PASS' ? 'PASS' : status === 'FAIL' ? 'FAIL' : ' ERR';
    const spread = repeat > 1 ? `  ${tally('PASS')}/${repeat} passed` : '';
    console.log(`${mark}  ${(r.ms / 1000).toFixed(1)}s${spread}`);
    if (status !== 'PASS') console.log(`         ${r.reason}`);
    // A task that does not agree with itself is the most useful thing this
    // harness can tell you: it means any single-run comparison including it is
    // measuring noise.
    if (repeat > 1 && tally('PASS') > 0 && tally('PASS') < repeat) {
      console.log(`         FLAKY — ${runs.map(x => x.status[0]).join('')}`);
    }
  }

  const summary = report(results, cfg);
  const comparison = args.compare ? compare(results, args.compare) : null;

  // Persist so the next run can diff against this one.
  const outDir = path.join(__dirname, 'results');
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const labelPart = cfg.label ? cfg.label.replace(/[^\w.-]/g, '-') + '_' : '';
  const outFile = path.join(outDir, `${cfg.provider}_${cfg.model.replace(/[^\w.-]/g, '-')}_${labelPart}${stamp}.json`);
  fs.writeFileSync(outFile, JSON.stringify({
    provider: cfg.provider, model: cfg.model, ranAt: new Date().toISOString(),
    ...(cfg.label ? { label: cfg.label } : {}),
    ...(cfg.repeat > 1 ? { repeat: cfg.repeat } : {}),
    ...(Object.keys(cfg.config).length ? { config: cfg.config } : {}),
    summary, results,
  }, null, 2));
  console.log(`\n  saved: ${path.relative(ROOT, outFile)}\n`);

  uninstallVscodeMock();
  // Errors mean the run didn't actually measure anything reliable — surface that
  // in the exit code so CI can't treat an all-errored run as a green result.
  if (summary.error) process.exitCode = 2;
  else if (args.failOnRegression) {
    // Scheduled-CI mode. A real model is nondeterministic and the baseline
    // itself carries known failures, so failing on `summary.fail` would make
    // the job permanently red and therefore ignored. Only a task that USED to
    // pass and now doesn't is a signal worth waking someone for.
    if (!args.compare) {
      console.error('\n  --fail-on-regression needs --compare <baseline.json> to compare against.');
      process.exitCode = 2;
    } else if (comparison?.regressed?.length) {
      console.error(`\n  REGRESSION: ${comparison.regressed.length} task(s) that passed in the baseline now fail.`);
      process.exitCode = 1;
    } else if (comparison?.baselineMissing) {
      console.log('\n  No baseline yet — nothing to regress against. Promote this run to establish one.');
    }
  }
  else if (summary.fail) process.exitCode = 1;
}

main().catch(e => { console.error(e); process.exitCode = 2; });
