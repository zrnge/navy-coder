// Fixes from the 0.4.1 review: specialist routing and its side calls, the
// vision pre-description's Stop and billing, background tasks that stop
// themselves when stuck, and /goal carrying what a message carries.

const { fs, path, check, makeContext, sharedMock, queueOllamaFetch } = require('./harness.js');

function reviewPureSuite() {
  console.log('\nreview fixes: specialist routing by whole words:');
  const { normalizeSpecialists, specialistFor, hasWord, presetsFor, specialistApiBase } = require('../src/specialists.js');
  const list = normalizeSpecialists([
    { category: 'vision', provider: 'gemini', model: 'v' },
    { category: 'reverse', provider: 'anthropic', model: 'r' },
    { category: 'data', provider: 'openai', model: 'd' },
  ]);
  const to = (ask) => specialistFor(list, ask)?.category || 'none';
  check('routing: "database review" reaches the data specialist, not reverse engineering ("re" in "review")',
    to('database review') === 'data', to('database review'));
  check('routing: "refactor this module" is not reverse engineering', to('refactor this module') === 'none');
  check('routing: "build the guide" and "oversee the deploy" are not vision ("ui", "see" inside words)',
    to('build the guide') === 'none' && to('oversee the deploy') === 'none');
  check('routing: real phrasings still route', to('look at this screenshot') === 'vision'
    && to('reverse engineering') === 'reverse' && to('disassembly of main') === 'reverse' && to('sql query plan') === 'data');
  check('routing: a request naming several kinds reaches the first one configured',
    presetsFor('database review').map(p => p.id).join() === 'decision,data' && to('database review') === 'data');
  check('words: whole words and phrases only',
    hasWord('re work it', 're') && !hasWord('review', 're') && hasWord('data analysis', 'data analysis')
    && !hasWord('metadata', 'data') && hasWord('C++ code', 'c++'));

  const cfg = (o) => ({ get: (k, d) => (k in o ? o[k] : d) });
  check('base URL: a specialist on the main provider uses its custom endpoint',
    specialistApiBase(cfg({ provider: 'custom', apiBase: 'http://my-llm/v1' }), 'custom') === 'http://my-llm/v1');
  check('base URL: one on another provider uses that provider\'s own',
    specialistApiBase(cfg({ provider: 'custom', apiBase: 'http://my-llm/v1' }), 'openai') === '');

  console.log('\nreview fixes: which hosts a command reaches:');
  const { outsideHosts, hostMatches, hostAllowed, DEFAULT_ALLOWED_HOSTS } = require('../src/outside-hosts.js');
  const out = (c) => outsideHosts(c).filter(h => !hostAllowed(h, DEFAULT_ALLOWED_HOSTS));
  check('hosts: a URL, a bare domain after a network tool, an IP and ssh user@host are all seen',
    out('curl -s https://api.example.com/v1').join() === 'api.example.com' && out('nmap -sV target.example.org').join() === 'target.example.org'
    && out('ping 8.8.8.8').join() === '8.8.8.8' && out('ssh deploy@prod.example.net uptime').join() === 'prod.example.net');
  check('hosts: a URL inside a one-liner script is seen', out('python -c "requests.get(\'https://shop.example.com/x\')"').join() === 'shop.example.com');
  check('hosts: this machine is never outside', out('curl http://localhost:3000') .length === 0 && out('curl 127.0.0.1:8080').length === 0);
  check('hosts: the LAN is outside - it is someone\'s other machine', out('curl 192.168.1.20:9000').join() === '192.168.1.20');
  check('hosts: file names, emails and plain commands are not hosts',
    out('node app.js && cat index.html').length === 0 && out('git commit --author "A <a@b.com>"').length === 0 && out('npm test').length === 0);
  check('hosts: source and package registries are allowed by default', out('git clone https://github.com/x/y').length === 0
    && out('pip download https://files.pythonhosted.org/p.whl').length === 0);
  check('hosts: "*.domain" covers its subdomains and itself, nothing else',
    hostMatches('a.b.example.com', '*.example.com') && hostMatches('example.com', '*.example.com') && !hostMatches('badexample.com', '*.example.com'));
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  check('hosts: the setting\'s default is the same list the code falls back to',
    JSON.stringify(manifest.contributes.configuration.properties['navy.goalAllowedHosts'].default) === JSON.stringify(DEFAULT_ALLOWED_HOSTS));
}

async function reviewTurnSuite() {
  console.log('\nreview fixes: side calls, background tasks and /goal context:');
  const os = require('os');
  const { ctrl } = sharedMock();
  let provider, tmp;
  const realFetch = global.fetch;
  const saved = { model: ctrl.config.model, specialists: ctrl.config.specialists, temperature: ctrl.config.temperature,
    commandApproval: ctrl.config.commandApproval, approvalMode: ctrl.config.approvalMode };
  // Earlier suites leave the shared mock's gates where they need them; a real
  // command waiting on an approval nobody gives never returns.
  ctrl.config.commandApproval = 'auto-approve';
  ctrl.config.approvalMode = 'auto-approve';
  try {
    const { NavyCoderViewProvider } = require('../src/extension.js');
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'navy-review-'));
    provider = new NavyCoderViewProvider(makeContext(tmp));
    provider.projectRoot = tmp;
    provider._wslCache = { available: false };
    const posted = [];
    // onPost: lets a test answer a card (an approval, a question) while the
    // turn waits on it, as a person would in the panel.
    let onPost = null;
    provider.view = { webview: { postMessage: (m) => {
      posted.push(m);
      const fn = onPost;   // the hook as it was when this was posted
      if (fn) setImmediate(() => fn(m));
      return Promise.resolve(true);
    } } };

    // ── The vision pre-description is billed, and a stale screenshot is gone.
    ctrl.config.specialists = [{ category: 'vision', provider: 'ollama', model: 'gemma-vision' }];
    ctrl.config.model = 'gpt-oss:120b-cloud';
    provider._session.latestScreenshot = 'data:image/png;base64,OLDSHOT';
    let cap = [];
    global.fetch = queueOllamaFetch([
      { text: 'A blue anchor inside a ring.' },     // the vision specialist
      { text: 'That is the Navy Coder logo.' },     // the main model
    ], cap);
    await provider.askNavy('what is this logo', false, null, [], ['data:image/png;base64,NEWPIC']);
    const reply = provider.messages.filter(m => m.role === 'assistant').pop();
    check('billing: the vision specialist\'s tokens are counted with the turn (2 calls at 5+5)',
      reply?.meta?.tokens?.prompt === 10 && reply?.meta?.tokens?.completion === 10, JSON.stringify(reply?.meta?.tokens));
    check('screenshot: an earlier turn\'s screenshot is not sent with this turn\'s image',
      !JSON.stringify(cap[0]?.messages || []).includes('OLDSHOT') && JSON.stringify(cap[0]?.messages || []).includes('NEWPIC'));
    check('screenshot: and it is gone from the chat', provider._session.latestScreenshot === null);

    // ── Stop reaches the vision pre-description. ──────────────────────────
    posted.length = 0;
    provider.messages = [];
    let calls = 0;
    global.fetch = async (url, init) => {
      calls++;
      return new Promise((_, reject) => {
        const fail = () => reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }));
        if (init?.signal?.aborted) fail();
        init?.signal?.addEventListener('abort', fail);
      });
    };
    const running = provider.askNavy('what is this logo', false, null, [], ['data:image/png;base64,NEWPIC']);
    for (let i = 0; i < 300 && calls < 1; i++) await new Promise(r => setTimeout(r, 10));
    provider.abortController?.abort();   // what the Stop button does
    const stopped = await Promise.race([running.then(() => 'ended'), new Promise(r => setTimeout(() => r('still running'), 3000))]);
    check('stop: pressing Stop while the vision specialist looks at the image ends the turn',
      stopped === 'ended' && calls === 1, `${stopped}, calls=${calls}`);

    // ── A configured temperature of 0 reaches the specialist as 0. ────────
    ctrl.config.temperature = 0;
    cap = [];
    global.fetch = queueOllamaFetch([{ text: 'A ship wheel.' }], cap);
    provider._session.turnImages = ['data:image/png;base64,X'];
    await provider._describeImagesForBlindModel('what is this');
    check('temperature: 0 is a real setting, not "unset"', cap[0]?.options?.temperature === 0, JSON.stringify(cap[0]?.options));
    ctrl.config.temperature = saved.temperature;
    ctrl.config.specialists = [];
    ctrl.config.model = saved.model;

    // ── A background task that is stuck stops itself. ─────────────────────
    posted.length = 0;
    const FAIL = 'node -e "process.exit(3)"';
    const bgCap = [];
    global.fetch = queueOllamaFetch([
      { toolCalls: [{ name: 'run_command', args: { command: FAIL } }] },
      { toolCalls: [{ name: 'run_command', args: { command: FAIL } }] },
      { toolCalls: [{ name: 'run_command', args: { command: FAIL } }] },
      { toolCalls: [{ name: 'run_command', args: { command: FAIL } }] },
      { toolCalls: [{ name: 'run_command', args: { command: FAIL } }] },
    ], bgCap);
    await provider.runBackgroundTask('bg-stuck', 'make the build pass');
    const bgErr = posted.find(m => m.type === 'bgTaskUpdate' && m.taskId === 'bg-stuck' && m.status === 'error');
    check('background: the same failing call three times stops the task, saying why',
      bgErr && /Background task stopped/.test(bgErr.message) && /failed every time/.test(bgErr.message) && bgCap.length === 3,
      JSON.stringify({ msg: bgErr?.message, calls: bgCap.length }));
    check('background: it ends there, not as "done"', !posted.some(m => m.taskId === 'bg-stuck' && m.status === 'done'));

    // ── Stop kills a command that is already running. ─────────────────────
    // A 20s command, stopped after half a second: it must come back at once,
    // saying it was stopped - not after the command (or its timeout) ends.
    provider.abortController = new AbortController();
    const started = Date.now();
    const pending = provider.toolRunCommand('node -e "setTimeout(() => {}, 20000)"', 30000);
    await new Promise(r => setTimeout(r, 500));
    provider.abortController.abort();
    const stoppedRes = await Promise.race([pending, new Promise(r => setTimeout(() => r('STILL RUNNING'), 8000))]);
    check('stop: a running command is killed and returns at once, saying so',
      /stopped by the user before it finished/.test(stoppedRes) && Date.now() - started < 8000,
      `${String(stoppedRes).slice(0, 80)} after ${Date.now() - started}ms`);
    const notRun = await provider.toolRunCommand('node -e "process.exit(0)"', 30000);
    check('stop: a command asked for after Stop is not started at all', /Command not run: the turn was stopped/.test(notRun), notRun);
    provider.abortController = undefined;
    const normal = await provider.toolRunCommand('node -e "process.exit(0)"', 30000);
    check('stop: with no Stop, commands run as before', /^Exit code: 0/.test(normal), normal.slice(0, 60));

    // ── The "N files changed" summary is off unless asked for. ────────────
    const summaryTurn = async () => {
      posted.length = 0;
      provider.messages = [];
      global.fetch = queueOllamaFetch([
        { toolCalls: [{ name: 'write_file', args: { path: 'summary.txt', content: 'x' } }] },
        { text: 'Wrote summary.txt.' },
      ]);
      await provider.askNavy('write summary.txt', false, null, [], []);
      return posted.filter(m => m.type === 'chunk').map(m => m.text || '').join('');
    };
    let shown = await summaryTurn();
    check('summary: by default no "files changed" footer repeats the cards', !/file(s)? changed:/.test(shown), shown.slice(-120));
    ctrl.config.changeSummary = true;
    shown = await summaryTurn();
    check('summary: navy.changeSummary turns it back on', /\*\*1 file changed:\*\* `summary\.txt`/.test(shown), shown.slice(-120));
    delete ctrl.config.changeSummary;

    // ── /goal scope guard: reaching outside this machine asks first. ──────
    // The command runs locally and harmlessly; the URL in it is what a real
    // `curl` against a third-party site would name.
    const OUT = 'node -e "process.exit(0)" https://target.example.com/login';
    const scopeTurn = async (decide, script) => {
      posted.length = 0;
      provider.messages = [];
      const cards = [];
      onPost = (m) => {
        if (m.type !== 'pendingCommand' || !m.reason) return;
        cards.push(m);
        decide(m);
      };
      const cap = [];
      global.fetch = queueOllamaFetch(script || [
        { toolCalls: [{ name: 'run_command', args: { command: OUT } }] },
        { text: 'Nothing more to do here.' },
        { text: '{"met": true, "missing": "done"}' },
      ], cap);
      await provider._runGoalHere('look at the login page');
      onPost = null;
      provider._session.goal = null;
      return { cards, cap };
    };
    const toolResultOf = (req) => (req?.messages || []).filter(m => m.role === 'tool').map(m => String(m.content)).pop() || '';

    let sc = await scopeTurn((m) => provider.resolveCommandApproval(m.id, false));
    check('scope: in a goal, a command that reaches an outside host asks first, even with auto-approve',
      sc.cards.length === 1 && /target\.example\.com/.test(sc.cards[0].reason) && sc.cards[0].hosts.includes('target.example.com'),
      JSON.stringify(sc.cards.map(c => c.hosts)));
    check('scope: rejected, it does not run, and the model is told', /rejected by user/i.test(toolResultOf(sc.cap[1])), toolResultOf(sc.cap[1]).slice(0, 80));

    sc = await scopeTurn((m) => { provider._allowGoalHosts(m.id); provider.resolveCommandApproval(m.id, true); }, [
      { toolCalls: [{ name: 'run_command', args: { command: OUT } }] },
      { toolCalls: [{ name: 'run_command', args: { command: OUT.replace('/login', '/admin') } }] },
      { text: 'Nothing more to do here.' },
      { text: '{"met": true, "missing": "done"}' },
    ]);
    check('scope: "Allow for this goal" runs it and stops asking about that host for the goal',
      sc.cards.length === 1 && /^Exit code: 0/.test(toolResultOf(sc.cap[1])) && /^Exit code: 0/.test(toolResultOf(sc.cap[2])),
      `cards=${sc.cards.length}`);

    sc = await scopeTurn(() => {}, [
      { toolCalls: [{ name: 'run_command', args: { command: 'node -e "process.exit(0)" http://localhost:3000' } }] },
      { toolCalls: [{ name: 'run_command', args: { command: 'node -e "process.exit(0)" https://github.com/x/y' } }] },
      { text: 'Nothing more to do here.' },
      { text: '{"met": true, "missing": "done"}' },
    ]);
    check('scope: this machine and the allowed registries never ask', sc.cards.length === 0, `cards=${sc.cards.length}`);

    sc = await scopeTurn((m) => provider.resolveCommandApproval(m.id, false), [
      { toolCalls: [{ name: 'browser_navigate', args: { url: 'https://shop.example.com/' } }] },
      { text: 'Nothing more to do here.' },
      { text: '{"met": true, "missing": "done"}' },
    ]);
    check('scope: opening an outside page in a goal asks too, and a no leaves the browser closed',
      sc.cards.length === 1 && /Not opened/.test(toolResultOf(sc.cap[1])) && !provider._session.browser, toolResultOf(sc.cap[1]).slice(0, 80));

    // Outside a goal, auto-approve still means what it says.
    posted.length = 0;
    provider.messages = [];
    global.fetch = queueOllamaFetch([{ toolCalls: [{ name: 'run_command', args: { command: OUT } }] }, { text: 'Done.' }]);
    await provider.askNavy('run it', false, null, [], []);
    check('scope: an ordinary turn with auto-approve is not asked', !posted.some(m => m.type === 'pendingCommand'));

    // ── The checkpoint: a long turn asks before carrying on. ──────────────
    // Each mock call costs 10 tokens; a 15-token checkpoint asks after two.
    ctrl.config.turnCheckpointTokens = 15;
    const checkpointTurn = async (answer) => {
      posted.length = 0;
      provider.messages = [];
      const asked = [];
      onPost = (m) => {
        if (m.type !== 'pendingQuestion') return;
        asked.push(m);
        provider.resolveQuestion(m.id, answer);
      };
      const cap = [];
      global.fetch = queueOllamaFetch([
        { toolCalls: [{ name: 'list_files', args: { path: '.' } }] },
        { toolCalls: [{ name: 'list_files', args: { path: 'a' } }] },
        { toolCalls: [{ name: 'list_files', args: { path: 'b' } }] },
        { text: 'All done.' },
      ], cap);
      await provider.askNavy('look around', false, null, [], []);
      onPost = null;
      return { asked, cap };
    };
    let cp = await checkpointTurn({ label: 'Stop here' });
    check('checkpoint: past the threshold the turn asks whether to keep going',
      cp.asked.length === 1 && /Keep going\?/.test(cp.asked[0].question) && cp.asked[0].options.map(o => o.label).join() === 'Keep going,Stop here',
      JSON.stringify(cp.asked.map(q => q.question)));
    check('checkpoint: "Stop here" ends the turn there, saying how to carry on',
      cp.cap.length === 2 && posted.some(m => m.type === 'chunk' && /stopped at a checkpoint/.test(m.text) && /continue/.test(m.text)),
      `calls=${cp.cap.length}`);
    cp = await checkpointTurn({ label: 'Keep going' });
    check('checkpoint: "Keep going" carries on to the end', cp.cap.length === 4 && /All done/.test(provider.messages.filter(m => m.role === 'assistant').pop()?.text || ''),
      `calls=${cp.cap.length}`);
    cp = await checkpointTurn({ text: 'focus on the tests folder' });
    check('checkpoint: words typed into it carry on, and reach the model as guidance',
      cp.cap.length === 4 && JSON.stringify(cp.cap[2].messages).includes('focus on the tests folder'));
    ctrl.config.turnCheckpointTokens = 0;
    cp = await checkpointTurn({ label: 'Stop here' });
    check('checkpoint: 0 turns it off', cp.asked.length === 0 && cp.cap.length === 4);
    delete ctrl.config.turnCheckpointTokens;

    // ── A /bg task's command answers to the task's Stop, not the chat's. ──
    posted.length = 0;
    global.fetch = queueOllamaFetch([
      { toolCalls: [{ name: 'run_command', args: { command: 'node -e "setTimeout(() => {}, 20000)"' } }] },
      { text: 'Finished.' },
    ]);
    // A chat turn is already running when the background command starts - the
    // case where the command used to bind to the CHAT's Stop.
    provider.abortController = new AbortController();
    const bgDone = provider.runBackgroundTask('bg-long', 'wait a while');
    await new Promise(r => setTimeout(r, 600));
    provider.abortController.abort();   // Stop pressed in the chat
    await new Promise(r => setTimeout(r, 800));
    check('bg stop: Stop in the chat does not kill a background task\'s command',
      !posted.some(m => m.taskId === 'bg-long' && (m.status === 'toolResult' || m.status === 'aborted' || m.status === 'done')));
    provider.abortController = undefined;
    const t0 = Date.now();
    provider.bgWorkers.get('bg-long')?.ctrl.abort();   // the task's own Abort
    await Promise.race([bgDone, new Promise(r => setTimeout(r, 8000))]);
    const bgResult = posted.find(m => m.taskId === 'bg-long' && m.status === 'toolResult');
    check('bg stop: the task\'s own Abort kills its running command at once',
      Date.now() - t0 < 8000 && /stopped by the user/.test(bgResult?.result || ''), `${Date.now() - t0}ms ${String(bgResult?.result).slice(0, 60)}`);

    // ── /goal carries the editor context, attachments and images. ─────────
    posted.length = 0;
    provider.messages = [];
    const gcap = [];
    global.fetch = queueOllamaFetch([
      { text: 'Nothing more to do here.' },
      { text: '{"met": true, "missing": "spec followed"}' },
    ], gcap);
    await provider._runGoalHere('implement the spec', 'qg-ctx', {
      includeContext: true,
      attachedText: '[Attached: spec.md]\n```md\nSPEC-BODY-TEXT\n```',
      images: ['data:image/png;base64,GOALPIC'],
    });
    const first = JSON.stringify(gcap[0]?.messages || []);
    check('/goal: attached text is part of the goal the model is given',
      /Attached by the user \(part of the goal\)/.test(first) && first.includes('SPEC-BODY-TEXT'));
    check('/goal: pasted images go with it', first.includes('GOALPIC'));
    check('/goal: the attachment is kept with the goal for a resume, not the image',
      /SPEC-BODY-TEXT/.test(provider._session.goal?.attachments || '') && !/GOALPIC/.test(JSON.stringify(provider._session.goal)));
    const resumeBrief = require('../src/goal.js').goalResumeBrief(provider._session.goal);
    check('/goal: a resume\'s brief still has the attachment', resumeBrief.includes('SPEC-BODY-TEXT'));
  } catch (e) {
    check('review fixes turn suite ran', false, e.stack || e.message);
  } finally {
    global.fetch = realFetch;
    Object.assign(ctrl.config, saved);
    try { provider?._cancelGoalResume?.(provider?._session?.goal); } catch {}
    try { provider?.dispose?.(); } catch {}
    try { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

module.exports = { reviewPureSuite, reviewTurnSuite };
