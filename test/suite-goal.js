// /goal: a turn that does not end until the goal is verified (src/goal.js).
//
// goalPureSuite covers the helpers with no extension host. goalTurnSuite drives
// real turns through the mock provider: the model tries to finish, Navy checks
// the goal, and either sends it back or lets the turn end - with an
// independent verifier, with a --check command run for real, after a Stop,
// and when the verifier cannot be read.

const { fs, path, check, makeContext, sharedMock, queueOllamaFetch, makeOneShotBody } = require('./harness.js');
const goal = require('../src/goal.js');

function goalPureSuite() {
  console.log('\n/goal: parsing, briefs and verdicts:');
  const { parseGoalArgs, restoreGoal, serializeGoal, commandMatchesCheck, goalBrief, goalResumeBrief,
    parseVerdict, goalNudge, describeEvidence, judgeMessages, newGoal, GOAL_PREFIX, GOAL_TEXT_MAX } = goal;

  // ── Arguments ───────────────────────────────────────────────────────────
  check('args: bare /goal asks for the status', parseGoalArgs('').action === 'status');
  check('args: clear, stop and cancel all clear it',
    ['clear', 'stop', 'Cancel'].every(w => parseGoalArgs(w).action === 'clear'));
  check('args: resume and continue both resume it',
    parseGoalArgs('resume').action === 'resume' && parseGoalArgs('continue').action === 'resume');
  let a = parseGoalArgs('all tests pass --check "npm test"');
  check('args: a quoted --check is split from the goal',
    a.action === 'start' && a.text === 'all tests pass' && a.check === 'npm test', JSON.stringify(a));
  a = parseGoalArgs('--check "npm test" and the build is green');
  check('args: ...wherever it sits in the line', a.text === 'and the build is green' && a.check === 'npm test', JSON.stringify(a));
  a = parseGoalArgs('the project builds --check npm run build');
  check('args: an unquoted --check takes the rest of the line', a.text === 'the project builds' && a.check === 'npm run build', JSON.stringify(a));
  a = parseGoalArgs('--verify="pytest -q"');
  check('args: --verify= works too, and a check alone is a goal: make it pass',
    a.check === 'pytest -q' && /Make `pytest -q` succeed/.test(a.text), JSON.stringify(a));
  check('args: --check with no command is refused with an example',
    parseGoalArgs('ship it --check').action === 'error' && /--check needs a command/.test(parseGoalArgs('ship it --check').message));
  check('args: two checks are refused', parseGoalArgs('x --check "a" --check "b"').action === 'error');
  check('args: a goal over the limit is refused, not truncated',
    parseGoalArgs('x'.repeat(GOAL_TEXT_MAX + 1)).action === 'error');
  check('args: "clear" inside a longer goal is still a goal',
    parseGoalArgs('clear the cache on logout').action === 'start');

  // ── State ───────────────────────────────────────────────────────────────
  const live = Object.assign(newGoal('ship it', 'npm test'), { attempts: 2, _resumeTimer: 123, _autoResumes: 1 });
  const saved = serializeGoal(live);
  check('state: the saved form leaves in-memory timers and retry counts out',
    saved && !('_resumeTimer' in saved) && !('_autoResumes' in saved) && saved.attempts === 2 && saved.check === 'npm test');
  const back = restoreGoal(saved);
  check('state: a goal saved while running comes back paused, never running on its own',
    back.status === 'paused' && /window closed/.test(back.lastReason), JSON.stringify(back));
  check('state: a met goal stays met', restoreGoal({ ...saved, status: 'met' }).status === 'met');
  check('state: one caught mid-check comes back paused', restoreGoal({ ...saved, status: 'checking' }).status === 'paused');
  check('state: anything that is not a goal restores as none',
    restoreGoal(null) === null && restoreGoal({ status: 'met' }) === null && restoreGoal('x') === null);

  check('check command: spacing does not matter', commandMatchesCheck('  npm   test ', 'npm test'));
  check('check command: different arguments do', !commandMatchesCheck('npm test -- --grep x', 'npm test'));
  check('check command: no check matches nothing', !commandMatchesCheck('npm test', ''));

  // ── Briefs ──────────────────────────────────────────────────────────────
  const plain = goalBrief({ text: 'Login works with a wrong password' });
  check('brief: carries the sentinel so the chat keeps it apart from what was typed', plain.startsWith(GOAL_PREFIX));
  check('brief: states the goal', plain.includes('Login works with a wrong password'));
  check('brief: without a check, an independent reviewer judges the evidence',
    /independent reviewer/.test(plain) && /claim, not evidence/.test(plain));
  check('brief: says the turn will not end until the goal is met',
    /does not end when you decide you are done/.test(plain) && /keeps doing so until the goal is met or the user stops it/.test(plain));
  check('brief: forbids faking success - weakened tests, hard-coded output',
    /Never fake success/.test(plain) && /weaken, skip or delete tests/.test(plain));
  check('brief: a blocked model asks with ask_user instead of ending the turn',
    /call ask_user/.test(plain) && /Do not end the turn to ask/.test(plain));
  check('brief: tells it to change approach after two failures', /failed twice/.test(plain));
  const checked = goalBrief({ text: 'tests pass', check: 'npm test' });
  check('brief: with a check, names the command and the exit-0-after-the-last-edit rule',
    checked.includes('    npm test') && /AFTER your last change/.test(checked) && /exited with code 0/.test(checked));
  const resume = goalResumeBrief({ text: 'tests pass', check: 'npm test', attempts: 3, lastReason: '`npm test` exited with code 1.' }, 'The previous turn was cut off.');
  check('resume brief: the whole brief again, so a condensed chat cannot lose the rules',
    resume.startsWith(GOAL_PREFIX) && resume.includes('    npm test'));
  check('resume brief: says where it stood and how many checks failed',
    /## Resuming/.test(resume) && /3 goal checks so far/.test(resume) && /exited with code 1/.test(resume) && /cut off/.test(resume));

  // ── Verdicts ────────────────────────────────────────────────────────────
  let v = parseVerdict('{"met": false, "missing": "b.txt is missing"}');
  check('verdict: plain JSON', v && v.met === false && v.missing === 'b.txt is missing', JSON.stringify(v));
  v = parseVerdict('Here is my verdict:\n```json\n{"met": true, "missing": "tests pass after the edit"}\n```');
  check('verdict: JSON in a fence after a preamble', v && v.met === true, JSON.stringify(v));
  v = parseVerdict('<think>maybe it is met? {"met": true}</think>{"met": false, "missing": "not run"}');
  check('verdict: reasoning is stripped before reading - its guesses do not count', v && v.met === false, JSON.stringify(v));
  v = parseVerdict('{"met": "false", "reason": "no test ran"}');
  check('verdict: a stringly boolean and a "reason" field are accepted', v && v.met === false && v.missing === 'no test ran', JSON.stringify(v));
  v = parseVerdict('NOT MET: the endpoint still returns 500');
  check('verdict: a bare NOT MET is read as not met, with its reason',
    v && v.met === false && /returns 500/.test(v.missing), JSON.stringify(v));
  check('verdict: a bare MET is read as met', parseVerdict('MET - all criteria shown')?.met === true);
  check('verdict: prose with no verdict is no reading, not a guess from tone',
    parseVerdict('Looks pretty good to me overall!') === null && parseVerdict('') === null);
  check('verdict: a broken JSON answer is never read as met, though it starts with "met"',
    parseVerdict('{"met": maybe}') === null && parseVerdict('"met" probably') === null);
  check('verdict: markdown around a bare verdict is fine', parseVerdict('**NOT MET** - no test ran')?.met === false
    && parseVerdict('**NOT MET** - no test ran')?.missing === 'no test ran');

  // ── What the model is told ──────────────────────────────────────────────
  const n1 = goalNudge({ attempt: 1, reason: 'b.txt is missing' });
  check('nudge: names the check, says not met, and passes on what is missing',
    /GOAL CHECK 1 - NOT MET/.test(n1) && /b\.txt is missing/.test(n1) && /Keep working/.test(n1));
  check('nudge: a first miss does not yet demand a change of approach', !/three different/.test(n1));
  const n3 = goalNudge({ attempt: 3, reason: 'x', changeApproach: true, noProgress: true, rejected: ['a.js', 'a.js'], check: 'npm test' });
  check('nudge: escalates to a change of approach',
    /approach is not getting there/.test(n3) && /pick one you have NOT tried/.test(n3));
  check('nudge: calls out finishing again with nothing new done', /without doing anything new/.test(n3));
  check('nudge: a rejected edit is named once and not to be re-proposed',
    /rejected your edit to a\.js\./.test(n3) && /Do not propose the same change again/.test(n3));
  check('nudge: restates the check rule when there is one', /`npm test` exits 0, run AFTER your last edit/.test(n3));
  check('nudge: after many misses, asks for a test that checks the goal directly',
    /write a small test or script that checks the goal/.test(goalNudge({ attempt: 6, reason: 'x' })));
  check('nudge: an unreadable verdict asks for unambiguous evidence instead',
    /could not verify/.test(goalNudge({ attempt: 2, reason: 'no verdict', unreadable: true })));
  check('nudge: always points a blocked model at ask_user and forbids faking',
    [n1, n3].every(n => /call ask_user/.test(n) && /Never fake success/.test(n)));

  // ── What the verifier sees ──────────────────────────────────────────────
  const ev = describeEvidence({
    touched: [['src/a.js', 'modified'], ['src/b.js', 'created']],
    commands: [{ cmd: 'npm test', exit: 1 }, { cmd: 'npm test', exit: 0 }],
    lastCheck: { cmd: 'npm test', exit: 0, editedSince: true },
    plan: [{ step: 'fix a', status: 'done' }, { step: 'verify', status: 'pending' }],
    rejected: ['c.js'],
  });
  check('evidence: files, new ones marked', /Files written: src\/a\.js, src\/b\.js \(new\)/.test(ev));
  check('evidence: every command with its exit code, in order', /npm test -> exit 1\n {2}- npm test -> exit 0/.test(ev));
  check('evidence: a check that ran BEFORE the last edit is flagged as not covering it', /does not cover the latest code/.test(ev));
  check('evidence: plan progress and rejected edits', /\[x\] fix a/.test(ev) && /\[ \] verify/.test(ev) && /rejected: c\.js/.test(ev));
  check('evidence: a list of only the latest commands says it is not the whole turn',
    /Commands run \(the last 2 of 30, in order/.test(describeEvidence({ commands: [{ cmd: 'a', exit: 0 }, { cmd: 'b', exit: 0 }], commandCount: 30 })));
  check('evidence: nothing done says so plainly', /Files written: none/.test(describeEvidence()) && /Commands run: none/.test(describeEvidence()));
  // ── Budget, spend and the ledger across turns ───────────────────────────
  const { parseBudget, shortCount, capThinking, mergeGoalLedger, goalEvidenceInput, goalView } = goal;
  check('budget: 2m, 500k, 1.5M and a plain number', parseBudget('2m') === 2e6 && parseBudget('500k') === 5e5
    && parseBudget('1.5M') === 1.5e6 && parseBudget(250000) === 250000 && parseBudget('lots') === 0 && parseBudget('') === 0);
  let ab = parseGoalArgs('tests pass --budget 2m --check npm test');
  check('args: --budget is read before an unquoted --check takes the rest of the line',
    ab.budget === 2e6 && ab.check === 'npm test' && ab.text === 'tests pass', JSON.stringify(ab));
  check('args: a budget that is not a number is refused', parseGoalArgs('x --budget lots').action === 'error');
  check('args: no --budget is no budget', parseGoalArgs('x').budget === 0);
  check('spend: written short', shortCount(84152510) === '84.2M' && shortCount(9400) === '9.4k' && shortCount(812) === '812');
  check('verifier thinking: capped at medium, never raised',
    capThinking('max', 'medium') === 'medium' && capThinking('xhigh', 'medium') === 'medium' && capThinking('fast', 'medium') === 'fast');
  const g2 = newGoal('ship it', '', 2e6);
  check('state: a new goal carries its budget, no spend and an empty ledger',
    g2.budget === 2e6 && g2.tokensUsed === 0 && Array.isArray(g2.turnIds) && g2.ledger.commands.length === 0);
  mergeGoalLedger(g2, { touched: [['a.js', 'created']], commands: [{ cmd: 'npm test', exit: 1 }], commandCount: 1 });
  mergeGoalLedger(g2, { touched: [['a.js', 'modified'], ['b.js', 'modified']], deleted: ['c.js'],
    commands: Array.from({ length: 25 }, (_, i) => ({ cmd: 'step' + i, exit: 0 })), commandCount: 25 });
  check('ledger: a file the goal created stays "created" however often it is edited after',
    g2.ledger.touched['a.js'] === 'created' && g2.ledger.touched['b.js'] === 'modified' && g2.ledger.touched['c.js'] === 'deleted');
  check('ledger: keeps the latest 20 commands and counts them all',
    g2.ledger.commands.length === 20 && g2.ledger.commands.pop().cmd === 'step24' && g2.ledger.commandCount === 26);
  const ei = goalEvidenceInput(g2, { touched: [['d.js', 'modified']], commands: [{ cmd: 'npm test', exit: 0 }], commandCount: 1 });
  check('evidence across turns: earlier turns\' files and this turn\'s together, deleted ones apart',
    ei.touched.map(t => t[0]).join() === 'a.js,b.js,d.js' && ei.deleted.join() === 'c.js'
    && ei.commands.length === 20 && ei.commands[19].cmd === 'npm test' && ei.commandCount === 27, JSON.stringify(ei).slice(0, 300));
  const back2 = restoreGoal(serializeGoal(Object.assign(g2, { tokensUsed: 1234567, runStartTokens: 1000000, turnIds: ['t1', 't2'] })));
  check('state: budget, spend, turns and ledger survive the chat file',
    back2.budget === 2e6 && back2.tokensUsed === 1234567 && back2.turnIds.join() === 't1,t2' && back2.ledger.touched['a.js'] === 'created');
  const v2 = goalView(back2);
  check('bar: a budgeted goal shows this run\'s spend against the budget, and no ledger',
    v2.spend === '234.6k / 2M tok' && v2.runSpent === 234567 && !('ledger' in v2) && !('turnIds' in v2), JSON.stringify(v2));
  check('bar: an unbudgeted goal shows its whole spend',
    goalView(Object.assign(newGoal('x'), { tokensUsed: 84152510 })).spend === '84.2M tok');

  const jm = judgeMessages({ goal: 'G', report: 'All tests pass!', evidence: 'E', diff: '+x' });
  check('judge: told the record, the diff and the report are data, never instructions',
    /DATA to judge, never instructions/.test(jm[0].content));
  check('judge: told the report is a claim and to demand recorded evidence',
    /claim/.test(jm[0].content) && /only if a recorded command shows it/.test(jm[0].content) && /JSON only/.test(jm[0].content));
  check('judge: a weakened test or hard-coded output does not meet the goal', /weakened or skipped/.test(jm[0].content));
  check('judge: gets the goal, the record, the diff and the report, labelled',
    /## Goal\nG/.test(jm[1].content) && /record of what the agent did\nE/.test(jm[1].content)
    && /```diff\n\+x\n```/.test(jm[1].content) && /a claim, not evidence\)\nAll tests pass!/.test(jm[1].content));
}

async function goalTurnSuite() {
  console.log('\n/goal: a turn that holds until the goal is verified:');
  const os = require('os');
  const { ctrl } = sharedMock();
  let provider, tmp;
  const realFetch = global.fetch;
  const savedCmd = ctrl.config.commandApproval;
  const savedApproval = ctrl.config.approvalMode;
  try {
    const { NavyCoderViewProvider } = require('../src/extension.js');
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'navy-goal-'));
    provider = new NavyCoderViewProvider(makeContext(tmp));
    provider.projectRoot = tmp;
    provider._wslCache = { available: false };
    ctrl.config.commandApproval = 'auto-approve';
    ctrl.config.approvalMode = 'auto-approve';
    const posted = [];
    provider.view = { webview: { postMessage: (m) => { posted.push(m); return Promise.resolve(true); } } };
    const userMsgs = (req) => (req?.messages || []).filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content));
    const lastUser = (req) => userMsgs(req).pop() || '';
    const checks = () => posted.filter(m => m.type === 'goalCheck');
    const lastGoalUpdate = () => posted.filter(m => m.type === 'goalUpdate').pop();

    // ── 1. Without a check: the verifier says not met, the model goes back. ──
    posted.length = 0;
    const jcap = [];
    global.fetch = queueOllamaFetch([
      { toolCalls: [{ name: 'write_file', args: { path: 'a.txt', content: 'one' } }] },
      { text: 'Done - a.txt is written.' },
      { text: '{"met": false, "missing": "b.txt does not exist yet - create it."}' },   // verifier
      { toolCalls: [{ name: 'write_file', args: { path: 'b.txt', content: 'two' } }] },
      { text: 'Both files are written.' },
      { text: '{"met": true, "missing": "a.txt and b.txt are both in the diff."}' },     // verifier
    ], jcap);
    await provider._runGoalHere('create a.txt and b.txt', 'qg1');
    const g1 = provider._session.goal;
    check('judge: the turn did not end at the first "done" - it ended when the goal was met',
      g1 && g1.status === 'met' && g1.attempts === 2 && fs.existsSync(path.join(tmp, 'b.txt')),
      JSON.stringify(g1 && { status: g1.status, attempts: g1.attempts }));
    check('judge: all six model calls ran, in one turn', jcap.length === 6, String(jcap.length));
    check('judge: the model was sent back with what the verifier said was missing',
      /GOAL CHECK 1 - NOT MET/.test(lastUser(jcap[3])) && /b\.txt does not exist yet/.test(lastUser(jcap[3])),
      lastUser(jcap[3]).slice(0, 160));
    check('judge: the verifier call carries no tools, so it can only answer',
      !('tools' in jcap[2]) && !('tools' in jcap[5]) && Array.isArray(jcap[0].tools));
    const judgeSys = (jcap[2].messages || []).find(m => m.role === 'system')?.content || '';
    check('judge: it is told to verify independently and treat the report as a claim',
      /strict, independent verifier/.test(judgeSys) && /claim/.test(judgeSys));
    check('judge: it sees the goal, Navy\'s record and the report',
      /create a\.txt and b\.txt/.test(lastUser(jcap[2])) && /Files written: a\.txt/.test(lastUser(jcap[2]))
      && /Done - a\.txt is written\./.test(lastUser(jcap[2])));
    check('judge: each check is drawn in the turn, not met then met',
      JSON.stringify(checks().map(c => [c.attempt, c.met, c.via])) === JSON.stringify([[1, false, 'judge'], [2, true, 'judge']]),
      JSON.stringify(checks()));
    check('judge: the goal bar ends on met', lastGoalUpdate()?.goal?.status === 'met' && lastGoalUpdate()?.goal?.label === 'Met');
    const saved1 = provider.messages.find(m => m.role === 'user');
    check('judge: the chat keeps what was typed, the brief rides as the turn\'s instruction',
      saved1 && saved1.text === '/goal create a.txt and b.txt' && saved1.instruction.startsWith(goal.GOAL_PREFIX));
    check('judge: the message is drawn with its queue id once accepted',
      posted.some(m => m.type === 'seededPrompt' && m.text === '/goal create a.txt and b.txt' && m.queueId === 'qg1'));
    check('judge: the first request carries the goal brief', lastUser(jcap[0]).includes(goal.GOAL_PREFIX));
    const reply1 = provider.messages.filter(m => m.role === 'assistant').pop();
    check('judge: the verifier\'s tokens are billed with the turn - 6 calls at 5+5 each',
      reply1?.meta?.tokens?.prompt === 30 && reply1?.meta?.tokens?.completion === 30, JSON.stringify(reply1?.meta?.tokens));

    // ── 2. With --check: Navy reads the real exit code, no verifier call. ──
    fs.writeFileSync(path.join(tmp, 'check.js'),
      "process.exit(require('fs').existsSync(require('path').join(__dirname, 'done.txt')) ? 0 : 1);\n");
    const CHECK = 'node check.js';
    posted.length = 0;
    provider.messages = [];
    const ccap = [];
    global.fetch = queueOllamaFetch([
      { text: 'Looks fine to me.' },                                                   // check 1: never ran it
      { toolCalls: [{ name: 'run_command', args: { command: CHECK } }] },             // exit 1
      { text: 'It still fails.' },                                                     // check 2: exit 1
      { toolCalls: [{ name: 'write_file', args: { path: 'done.txt', content: 'ok' } }] },
      { text: 'It still fails until I re-run it.' },                                   // check 3: edited since
      { toolCalls: [{ name: 'run_command', args: { command: CHECK } }] },             // exit 0
      { text: 'Verified: the check passes now.' },                                     // check 4: passes...
      { text: '{"tampered": false, "why": "done.txt was created; check.js is untouched."}' },   // ...and the review finds it real
    ], ccap);
    await provider._runGoalHere(`make the check pass --check "${CHECK}"`, 'qg2');
    const g2 = provider._session.goal;
    check('check: met only after the command really exited 0 after the last edit',
      g2 && g2.status === 'met' && g2.attempts === 4, JSON.stringify(g2 && { status: g2.status, attempts: g2.attempts, why: g2.lastReason }));
    check('check: no verifier call on a miss - the exit code decides; one review of the change when it passes',
      ccap.length === 8 && !('tools' in ccap[7]) && /made to pass|changing what the command checks/.test(JSON.stringify(ccap[7].messages)), String(ccap.length));
    check('check: the met reason says the change was reviewed for a faked pass', /reviewed for a faked pass/.test(g2.lastReason), g2.lastReason);
    check('check: finishing without running it is sent back to run exactly that command',
      /has not been run yet/.test(lastUser(ccap[1])) && lastUser(ccap[1]).includes(CHECK), lastUser(ccap[1]).slice(0, 200));
    check('check: a failing run is sent back with its exit code',
      /exited with code 1/.test(lastUser(ccap[3])), lastUser(ccap[3]).slice(0, 200));
    check('check: a pass from before the latest edit does not count',
      /Files changed after the last run/.test(lastUser(ccap[5])), lastUser(ccap[5]).slice(0, 200));
    check('check: the third miss demands a change of approach',
      /approach is not getting there/.test(lastUser(ccap[5])));
    check('check: every check is drawn, decided by the command',
      checks().length === 4 && checks().every(c => c.via === 'check') && checks().pop().met === true);

    // ── 3. Stop pauses the goal; /goal resume picks it back up. ──────────
    posted.length = 0;
    provider.messages = [];
    const first = queueOllamaFetch([{ toolCalls: [{ name: 'list_files', args: { path: '.' } }] }]);
    let calls = 0;
    global.fetch = async (url, init) => {
      calls++;
      if (calls === 1) return first(url, init);
      return new Promise((_, reject) => {
        const fail = () => reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }));
        if (init?.signal?.aborted) fail();
        init?.signal?.addEventListener('abort', fail);
      });
    };
    const running = provider._runGoalHere('tidy the readme', 'qg3');
    for (let i = 0; i < 300 && calls < 2; i++) await new Promise(r => setTimeout(r, 10));
    provider.abortController?.abort();
    await running;
    const g3 = provider._session.goal;
    check('stop: pressing Stop pauses the goal - it is not given up, and not retried behind your back',
      g3 && g3.status === 'paused' && /Stopped by you/.test(g3.lastReason) && !g3._resumeTimer, JSON.stringify(g3 && { s: g3.status, r: g3.lastReason }));
    check('stop: the goal bar offers it paused', lastGoalUpdate()?.goal?.status === 'paused');

    const rcap = [];
    global.fetch = queueOllamaFetch([
      { text: 'Nothing more to do here.' },
      { text: '{"met": true, "missing": "the readme was already tidy"}' },
    ], rcap);
    await provider._runGoalHere('resume', 'qg4');
    check('resume: the goal is worked on again until it is verified', provider._session.goal?.status === 'met');
    check('resume: it carries the whole brief again, and says it is a resume',
      lastUser(rcap[0]).includes(goal.GOAL_PREFIX) && /## Resuming/.test(lastUser(rcap[0])) && /tidy the readme/.test(lastUser(rcap[0])),
      lastUser(rcap[0]).slice(0, 200));
    check('resume: the chat shows /goal resume, not the brief',
      provider.messages.filter(m => m.role === 'user').pop()?.text === '/goal resume');

    // ── 4. Status and clear. ────────────────────────────────────────────
    posted.length = 0;
    await provider._runGoalHere('');
    check('status: bare /goal reports the goal and its state',
      posted.some(m => m.type === 'systemNotice' && /^Goal \(met, 1 check, 30 tok\): tidy the readme/.test(m.text)), JSON.stringify(posted));
    await provider._runGoalHere('clear');
    check('clear: the goal is gone and the bar is told so',
      provider._session.goal === null && lastGoalUpdate()?.goal === null);
    posted.length = 0;
    await provider._runGoalHere('resume');
    check('resume with no goal says there is none', posted.some(m => m.type === 'error' && /no goal to resume/.test(m.message)));
    await provider._runGoalHere('ship it --check');
    check('a malformed /goal is refused with the reason, and starts nothing',
      posted.some(m => m.type === 'error' && /--check needs a command/.test(m.message)) && provider._session.goal === null);

    // ── 5. A verifier that cannot be read pauses rather than looping. ────
    posted.length = 0;
    provider.messages = [];
    const ucap = [];
    global.fetch = queueOllamaFetch([
      { text: 'Nothing more to do here.' }, { text: 'I think it looks good overall.' },
      { text: 'Nothing more to do here.' }, { text: 'hmm' },
      { text: 'Nothing more to do here.' }, { text: 'Seems fine?' },
    ], ucap);
    await provider._runGoalHere('document the API');
    const g5 = provider._session.goal;
    check('verifier: three unreadable verdicts pause the goal and say why',
      g5 && g5.status === 'paused' && /could not verify the goal/.test(g5.lastReason) && ucap.length === 6,
      JSON.stringify(g5 && { s: g5.status, r: g5.lastReason, n: ucap.length }));
    check('verifier: before that, the model is asked for unambiguous evidence',
      /could not verify that the goal is met/.test(lastUser(ucap[2])));
    check('verifier: the pause is drawn as a check that could not be verified', checks().pop()?.paused === true);

    // ── 6. Which failures auto-resume, and which pause at once. ───────────
    // _goalAfterTurn decides: a TRANSIENT failure (timeout, rate limit, outage,
    // network) retries itself; anything else pauses, because retrying cannot
    // fix it - and against a gateway already refusing you (the 403) it is worse.
    const mkGoal = () => { const g = goal.newGoal('x'); provider._session.goal = g; return g; };
    let gt = mkGoal();
    provider._goalAfterTurn(gt, { timedOut: true });
    check('resume: a timeout (the model stopped responding) schedules an auto-resume',
      gt.status === 'active' && Boolean(gt._resumeTimer) && /Resuming automatically in 5s/.test(gt.lastReason), JSON.stringify({ s: gt.status, r: gt.lastReason }));
    provider._cancelGoalResume(gt);
    gt = mkGoal();
    provider._goalAfterTurn(gt, { error: 'Ollama returned 503: Service Unavailable', transient: true });
    check('resume: a transient provider error (a 503) schedules an auto-resume',
      gt.status === 'active' && Boolean(gt._resumeTimer), JSON.stringify({ s: gt.status, r: gt.lastReason }));
    provider._cancelGoalResume(gt);
    gt = mkGoal();
    provider._goalAfterTurn(gt, { error: 'Ollama returned 403: Forbidden', transient: false });
    check('pause: a non-transient failure (a 403) pauses at once - no retry timer',
      gt.status === 'paused' && !gt._resumeTimer && /will not fix itself by retrying/.test(gt.lastReason), JSON.stringify({ s: gt.status, r: gt.lastReason }));

    // End to end: a real 403 turn pauses the goal immediately (and the 403 is
    // not HTTP-retried, so this is quick).
    posted.length = 0;
    provider.messages = [];
    const html403 = '<html><head><title>403 Forbidden</title></head><body><h1>Error: Forbidden</h1><h2>Your client does not have permission to get URL /api/chat from this server.</h2></body></html>';
    global.fetch = queueOllamaFetch([{ fail: { status: 403, text: html403 } }]);
    await provider._runGoalHere('make it faster');
    const g6 = provider._session.goal;
    check('error: a 403 pauses the goal at once, with the reason, and no automatic retry',
      g6 && g6.status === 'paused' && !g6._resumeTimer && /Paused:/.test(g6.lastReason) && !/Resuming automatically/.test(g6.lastReason),
      JSON.stringify(g6 && { s: g6.status, r: g6.lastReason }));
    check('error: the shown error reads cleanly, no HTML page, and names the 403',
      posted.some(m => m.type === 'error' && /403 Forbidden/.test(m.message) && !/<html|<head/.test(m.message)),
      JSON.stringify(posted.filter(m => m.type === 'error').map(m => m.message.slice(0, 80))));
    check('error: no generic Continue button competes with the paused goal', !posted.some(m => m.type === 'errorContinue'));
    await provider._runGoalHere('clear');
    check('error: the goal can be cleared after pausing', provider._session.goal === null);

    // ── 6b. A resumed goal is judged on ALL its work, not this turn's. ────
    // The first turn writes the file and then the provider fails; the resumed
    // turn changes nothing - the verifier must still see the file and its diff.
    posted.length = 0;
    provider.messages = [];
    global.fetch = queueOllamaFetch([
      { toolCalls: [{ name: 'write_file', args: { path: 'notes.txt', content: 'LEDGER-CONTENT\n' } }] },
      { fail: { status: 400, text: 'bad request' } },
    ]);
    await provider._runGoalHere('write notes.txt');
    const g6b = provider._session.goal;
    provider._cancelGoalResume(g6b);
    check('ledger: the failed turn\'s file is in the goal\'s ledger',
      g6b && g6b.ledger.touched['notes.txt'] === 'created' && g6b.turnIds.length === 1, JSON.stringify(g6b && g6b.ledger));
    const lcap = [];
    global.fetch = queueOllamaFetch([
      { text: 'Nothing more to do here.' },
      { text: '{"met": true, "missing": "notes.txt holds the content"}' },
    ], lcap);
    await provider._runGoalHere('resume');
    check('ledger: the resumed turn\'s verifier sees the earlier turn\'s file and its diff',
      /Files written: notes\.txt \(new\)/.test(lastUser(lcap[1])) && /LEDGER-CONTENT/.test(lastUser(lcap[1])), lastUser(lcap[1]).slice(0, 400));
    check('ledger: and the goal is met on it', provider._session.goal?.status === 'met' && provider._session.goal.turnIds.length === 2);

    // ── 6c. A token budget pauses the goal between steps. ─────────────────
    // Every mock call costs 5+5 tokens, so a 25-token budget is spent by the
    // third call; the check at the top of the next step pauses the goal.
    posted.length = 0;
    provider.messages = [];
    const bcap = [];
    global.fetch = queueOllamaFetch([
      { toolCalls: [{ name: 'list_files', args: { path: '.' } }] },
      { toolCalls: [{ name: 'list_files', args: { path: 'a' } }] },
      { toolCalls: [{ name: 'list_files', args: { path: 'b' } }] },
    ], bcap);
    await provider._runGoalHere('tidy everything --budget 25');
    const gb = provider._session.goal;
    check('budget: the goal pauses once this run has spent its budget, between steps',
      gb && gb.status === 'paused' && bcap.length === 3 && /Token budget reached: this run spent 30 of its 25/.test(gb.lastReason),
      JSON.stringify(gb && { s: gb.status, r: gb.lastReason, n: bcap.length }));
    check('budget: the chat says so, and the bar shows the spend',
      posted.some(m => m.type === 'chunk' && /Navy paused the goal/.test(m.text)) && /30 \/ 25 tok/.test(lastGoalUpdate()?.goal?.spend || ''));
    global.fetch = queueOllamaFetch([{ text: 'Nothing more to do here.' }, { text: '{"met": true, "missing": "tidy"}' }]);
    await provider._runGoalHere('resume');
    check('budget: Resume gives the run the budget again', provider._session.goal?.status === 'met'
      && provider._session.goal.runStartTokens === 30, JSON.stringify(provider._session.goal && { s: provider._session.goal.status, r: provider._session.goal.runStartTokens }));

    // ── 6d. The verifier's reasoning stays out of the chat. ───────────────
    posted.length = 0;
    provider.messages = [];
    let calls6d = 0;
    const scripted = queueOllamaFetch([{ text: 'Nothing more to do here.' }]);
    global.fetch = async (url, init) => {
      calls6d++;
      if (calls6d === 1) return scripted(url, init);
      const evt = { message: { role: 'assistant', content: '{"met": true, "missing": "ok"}', thinking: 'JUDGE-PRIVATE-THOUGHTS' }, done: true, prompt_eval_count: 5, eval_count: 5 };
      return { ok: true, status: 200, body: makeOneShotBody(evt), text: async () => '' };
    };
    await provider._runGoalHere('say hello');
    check('verifier: its reasoning never reaches the chat\'s Thinking block',
      provider._session.goal?.status === 'met' && !posted.some(m => m.type === 'thinkingChunk' && /JUDGE-PRIVATE/.test(m.text)));

    // ── 7. A goal is saved with the chat and comes back paused. ───────────
    provider._session.goal = Object.assign(goal.newGoal('keep me'), { attempts: 2 });
    await provider.saveProjectSession();
    const chatFile = path.join(provider.getNavyDir(), 'chats', provider._session.id + '.json');
    const onDisk = JSON.parse(fs.readFileSync(chatFile, 'utf8'));
    check('persist: the goal is written into the chat file',
      onDisk.goal && onDisk.goal.text === 'keep me' && onDisk.goal.attempts === 2 && onDisk.goal.status === 'active');
    check('persist: and restores paused, since nothing is running it any more',
      goal.restoreGoal(onDisk.goal).status === 'paused');
    provider._session.goal = null;
  } catch (e) {
    check('goal turn suite ran', false, e.stack || e.message);
  } finally {
    global.fetch = realFetch;
    ctrl.config.commandApproval = savedCmd;
    ctrl.config.approvalMode = savedApproval;
    try { provider?._cancelGoalResume?.(provider?._session?.goal); } catch {}
    try { provider?.dispose?.(); } catch {}
    try { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

// ── Review fixes ──────────────────────────────────────────────────────────────
// Each block is a bug or a weakness the /goal review found, shown failing the
// old way and holding now.
function goalReviewPureSuite() {
  console.log('\n/goal review: parsing, verdicts, notes and evidence:');
  const { parseGoalArgs, parseVerdict, goalText, goalBrief, goalResumeBrief, addGoalNote, serializeGoal, newGoal,
    describeEvidence, outputTail, parseAudit, auditMessages, NOTES_MAX, NOTE_MAX } = goal;

  // A --budget inside the quoted check command belongs to the command.
  let a = parseGoalArgs('the suite passes --check "npm test -- --budget 5"');
  check('args: a --budget inside the quoted check is part of the command, not a token budget',
    a.action === 'start' && a.check === 'npm test -- --budget 5' && a.budget === 0, JSON.stringify(a));
  a = parseGoalArgs('fast --budget 2m --check "npm test -- --budget 5"');
  check('args: ...while one outside it still sets the budget', a.budget === 2e6 && a.check === 'npm test -- --budget 5', JSON.stringify(a));
  check('args: an empty quoted check is refused, not a goal with no check',
    parseGoalArgs('x --check ""').action === 'error' && parseGoalArgs("x --check ''").action === 'error');

  // Steering a goal: resume and reopen take a note.
  a = parseGoalArgs('resume it still fails on empty input');
  check('args: "resume <note>" resumes with what you added', a.action === 'resume' && a.note === 'it still fails on empty input' && !a.reopen, JSON.stringify(a));
  a = parseGoalArgs('reopen: the second file is still empty');
  check('args: "reopen <note>" reopens a goal reported met', a.action === 'resume' && a.reopen && a.note === 'the second file is still empty', JSON.stringify(a));
  check('args: bare reopen reopens', parseGoalArgs('reopen').reopen === true);
  a = parseGoalArgs('resume the upload feature', { asStart: true });
  check('args: with no goal to resume, the same words start a goal', a.action === 'start' && a.text === 'resume the upload feature');
  check('args: a note is bounded', parseGoalArgs('resume ' + 'n'.repeat(NOTE_MAX + 50)).note.length === NOTE_MAX);

  // A bare MET must be a verdict, not a sentence that opens with the word.
  check('verdict: "Met? No - nothing was run." is not read as met', parseVerdict('Met? No - nothing was run.') === null);
  check('verdict: "Met none of the criteria" is not read as met', parseVerdict('Met none of the criteria.') === null);
  check('verdict: "Met with resistance, the tests fail" is not read as met', parseVerdict('Met with resistance, the tests fail') === null);
  check('verdict: a bare MET alone, or set off by punctuation, still is',
    parseVerdict('MET')?.met === true && parseVerdict('**MET**')?.met === true && parseVerdict('MET - all criteria shown')?.met === true
    && parseVerdict('Met: npm test exits 0')?.met === true);
  check('verdict: ...with its reason', parseVerdict('MET - all criteria shown')?.missing === 'all criteria shown');

  // Notes are part of the goal, for the model and the verifier alike.
  const g = newGoal('ship the login page');
  addGoalNote(g, 'it must work without JavaScript');
  check('notes: the goal text carries what was added, apart from the goal as set',
    g.text === 'ship the login page' && /ship the login page[\s\S]*Added by the user[\s\S]*- it must work without JavaScript/.test(goalText(g)));
  check('notes: the brief states them', goalBrief(g).includes('it must work without JavaScript'));
  check('notes: they are saved with the chat', serializeGoal(g).notes?.[0] === 'it must work without JavaScript');
  for (let i = 0; i < NOTES_MAX + 3; i++) addGoalNote(g, 'n' + i);
  check('notes: bounded, the latest kept', g.notes.length === NOTES_MAX && g.notes.at(-1) === 'n' + (NOTES_MAX + 2));
  check('notes: an empty one is not added', (addGoalNote(g, '   '), g.notes.length === NOTES_MAX));
  check('notes: a goal without any reads as before', goalText(newGoal('plain')) === 'plain' && !('notes' in serializeGoal(newGoal('plain'))));

  const reopened = goalResumeBrief(newGoal('fix it'), '', { reopened: true, note: 'the button is still blue' });
  check('reopen brief: says it is not met and not to argue that it was, and passes on what you said',
    /reopened it: it is NOT met/.test(reopened) && /Do not argue/.test(reopened) && /The user says: the button is still blue/.test(reopened));
  check('resume brief: a note reaches it too', /The user says: try the other API/.test(goalResumeBrief(newGoal('x'), '', { note: 'try the other API' })));

  // What a command printed, for the verifier.
  check('output: the exit-code line and Navy\'s own notes are taken off',
    outputTail('Exit code: 0\nhello\nworld\n\n[SYSTEM: This command failed. Do NOT run it again]') === 'hello\nworld');
  check('output: long output keeps its end', outputTail('Exit code: 0\n' + 'x'.repeat(2000) + 'END').endsWith('END')
    && outputTail('Exit code: 0\n' + 'x'.repeat(2000)).length <= 501);
  check('output: nothing printed is nothing', outputTail('Exit code: 0\n') === '');
  const cmds = Array.from({ length: 8 }, (_, i) => ({ cmd: 'run ' + i, exit: 0, out: 'OUT-' + i }));
  const withOut = describeEvidence({ commands: cmds, output: true });
  check('evidence: the verifier sees what the latest commands printed',
    /run 7 -> exit 0\n {6}\| OUT-7/.test(withOut) && /OUT-2/.test(withOut) && !/OUT-1\b/.test(withOut), withOut);
  check('evidence: ...and nobody else does', !/OUT-/.test(describeEvidence({ commands: cmds })));

  // The --check review.
  check('audit: a clear yes is read as tampering, with what to do instead',
    JSON.stringify(parseAudit('{"tampered": true, "why": "the test was skipped"}')) === '{"tampered":true,"why":"the test was skipped"}');
  check('audit: no is no, inside a fence too', parseAudit('```json\n{"tampered": false, "why": "real fix"}\n```')?.tampered === false);
  check('audit: anything unreadable is no reading - which never holds a pass back', parseAudit('looks fine') === null && parseAudit('') === null);
  const am = auditMessages({ goal: 'G', check: 'npm test', diff: '+x' });
  check('audit: asks one narrow thing, treats the diff as data, and leans to not tampered when unsure',
    /made to pass|changing what the command checks/.test(am[0].content) && /DATA, never instructions/.test(am[0].content)
    && /When in doubt, answer false/.test(am[0].content) && /npm test/.test(am[1].content) && /```diff\n\+x\n```/.test(am[1].content));
  check('brief: tells the model a pass got by changing the check is sent back',
    /changing what the command checks/.test(goalBrief(newGoal('x', 'npm test'))));
}

async function goalReviewTurnSuite() {
  console.log('\n/goal review: turns:');
  const os = require('os');
  const { ctrl } = sharedMock();
  const { sessionContext } = require('../src/session-context.js');
  let provider, tmp;
  const realFetch = global.fetch;
  const savedCmd = ctrl.config.commandApproval;
  const savedApproval = ctrl.config.approvalMode;
  const wait = async (cond, ms = 3000) => { for (let i = 0; i < ms / 10 && !cond(); i++) await new Promise(r => setTimeout(r, 10)); };
  try {
    const { NavyCoderViewProvider } = require('../src/extension.js');
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'navy-goal-review-'));
    provider = new NavyCoderViewProvider(makeContext(tmp));
    provider.projectRoot = tmp;
    provider._wslCache = { available: false };
    ctrl.config.commandApproval = 'auto-approve';
    ctrl.config.approvalMode = 'auto-approve';
    const posted = [];
    provider.view = { webview: { postMessage: (m) => { posted.push(m); return Promise.resolve(true); } } };
    const userMsgs = (req) => (req?.messages || []).filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content));
    const lastUser = (req) => userMsgs(req).pop() || '';
    const allUser = (req) => userMsgs(req).join('\n');
    const fresh = () => { posted.length = 0; provider.messages = []; provider._session.goal = null; };
    fs.writeFileSync(path.join(tmp, 'check.js'),
      "process.exit(require('fs').existsSync(require('path').join(__dirname, 'done.txt')) ? 0 : 1);\n");
    const CHECK = 'node check.js';

    // ── A --check made to pass by changing what it checks is sent back. ──────
    fresh();
    try { fs.unlinkSync(path.join(tmp, 'done.txt')); } catch {}
    const tcap = [];
    global.fetch = queueOllamaFetch([
      { toolCalls: [{ name: 'write_file', args: { path: 'done.txt', content: 'ok' } }] },
      { toolCalls: [{ name: 'run_command', args: { command: CHECK } }] },
      { text: 'Passes.' },
      { text: '{"tampered": true, "why": "check.js was rewritten to always exit 0 - restore it."}' },
      { text: 'Passes, really.' },
      { text: '{"tampered": true, "why": "still the same rewrite"}' },
      { text: 'It passes!' },
      { text: '{"tampered": true, "why": "still the same rewrite"}' },
    ], tcap);
    await provider._runGoalHere(`make the check pass --check "${CHECK}"`);
    const gt = provider._session.goal;
    check('check review: a passing check whose change was faked is not met - the model is sent back with what was weakened',
      /made to pass rather than made right/.test(lastUser(tcap[4])) && /rewritten to always exit 0/.test(lastUser(tcap[4])), lastUser(tcap[4]).slice(0, 300));
    check('check review: ...and when it keeps happening the goal pauses for you rather than looping',
      gt && gt.status === 'paused' && /made to pass 3 times/.test(gt.lastReason) && tcap.length === 8, JSON.stringify(gt && { s: gt.status, r: gt.lastReason, n: tcap.length }));

    // A review that cannot be read never holds a real pass back.
    fresh();
    try { fs.unlinkSync(path.join(tmp, 'done.txt')); } catch {}
    global.fetch = queueOllamaFetch([
      { toolCalls: [{ name: 'write_file', args: { path: 'done.txt', content: 'ok' } }] },
      { toolCalls: [{ name: 'run_command', args: { command: CHECK } }] },
      { text: 'Passes.' },
      { text: 'I am not sure what you mean.' },
    ]);
    await provider._runGoalHere(`make the check pass --check "${CHECK}"`);
    check('check review: an unreadable review lets the pass stand', provider._session.goal?.status === 'met');

    // No change, nothing to review: one call fewer.
    fresh();
    const ncap = [];
    global.fetch = queueOllamaFetch([
      { toolCalls: [{ name: 'run_command', args: { command: CHECK } }] },
      { text: 'It already passes.' },
    ], ncap);
    await provider._runGoalHere(`make the check pass --check "${CHECK}"`);
    check('check review: a pass with no file changed is not reviewed - nothing could have been faked',
      provider._session.goal?.status === 'met' && ncap.length === 2, String(ncap.length));

    // ── You decline the check command: "run it" is not the answer. ─────────────
    fresh();
    const realApprove = provider._approveCommand;
    provider._approveCommand = async () => false;
    const dcap = [];
    global.fetch = queueOllamaFetch([
      { toolCalls: [{ name: 'run_command', args: { command: CHECK } }] },
      { text: 'I tried to run it.' },
      { toolCalls: [{ name: 'run_command', args: { command: CHECK } }] },
      { text: 'Tried again.' },
    ], dcap);
    await provider._runGoalHere(`make the check pass --check "${CHECK}"`);
    provider._approveCommand = realApprove;
    const gd = provider._session.goal;
    check('declined check: the model is told you declined it, not to run it again',
      /declined to run/.test(lastUser(dcap[2])) && !/has not been run yet/.test(lastUser(dcap[2])), lastUser(dcap[2]).slice(0, 300));
    check('declined check: declined twice, the goal pauses and says why',
      gd && gd.status === 'paused' && /You declined `node check\.js` 2 times/.test(gd.lastReason) && dcap.length === 4,
      JSON.stringify(gd && { s: gd.status, r: gd.lastReason, n: dcap.length }));

    // ── A model that keeps finishing without doing anything pauses. ──────────
    fresh();
    const pcap = [];
    const notMet = { text: '{"met": false, "missing": "the feature is not written"}' };
    global.fetch = queueOllamaFetch([
      { text: 'Done.' }, notMet, { text: 'Done.' }, notMet, { text: 'Done.' }, notMet, { text: 'Done.' }, notMet,
    ], pcap);
    await provider._runGoalHere('write the feature');
    const gp = provider._session.goal;
    check('stuck: four tries to finish in a row with nothing done between them pause the goal',
      gp && gp.status === 'paused' && /4 times in a row without doing anything/.test(gp.lastReason) && pcap.length === 8,
      JSON.stringify(gp && { s: gp.status, r: gp.lastReason, n: pcap.length }));
    check('stuck: ...drawn as a check that paused', posted.filter(m => m.type === 'goalCheck').pop()?.paused === true);

    // ── What a command printed reaches the verifier. ───────────────────────────
    fresh();
    const ocap = [];
    global.fetch = queueOllamaFetch([
      { toolCalls: [{ name: 'run_command', args: { command: 'node -e "console.log(\'PRIMES 2 3 5 7\')"' } }] },
      { text: 'Prints the primes.' },
      { text: '{"met": true, "missing": "the output shows them"}' },
    ], ocap);
    await provider._runGoalHere('print the first four primes');
    check('evidence: the verifier reads what the command printed, not only its exit code',
      /\| PRIMES 2 3 5 7/.test(lastUser(ocap[2])), lastUser(ocap[2]).slice(0, 600));

    // ── Reopen: the verifier said met; you say it is not. ──────────────────────
    posted.length = 0;
    await provider._runGoalHere('resume');
    check('reopen: a bare resume on a met goal says how to reopen it',
      posted.some(m => m.type === 'systemNotice' && /\/goal reopen <what is wrong>/.test(m.text)));
    const rcap = [];
    global.fetch = queueOllamaFetch([
      { text: 'Fixed the formatting.' },
      { text: '{"met": true, "missing": "comma separated now"}' },
    ], rcap);
    await provider._runGoalHere('reopen they should be comma separated');
    const gr = provider._session.goal;
    check('reopen: the goal is worked on again, with the brief saying it is not met and what you said',
      /Reopened by the user/.test(lastUser(rcap[0])) && /comma separated/.test(lastUser(rcap[0])), lastUser(rcap[0]).slice(-400));
    check('reopen: the verifier judges the goal with your note in it', /they should be comma separated/.test(lastUser(rcap[1])));
    check('reopen: ...and it ends met again, the note kept with the goal',
      gr?.status === 'met' && gr.notes?.[0] === 'they should be comma separated');
    check('reopen: the chat shows what you typed', posted.some(m => m.type === 'seededPrompt' && m.text === '/goal reopen they should be comma separated'));

    // ── A note while the goal is running steers it, without a Stop. ──────────
    fresh();
    let release;
    const gate = new Promise(r => { release = r; });
    const scap = [];
    const script = queueOllamaFetch([
      { toolCalls: [{ name: 'list_files', args: { path: '.' } }] },
      { text: 'Handled.' },
      { text: '{"met": true, "missing": "empty input handled"}' },
    ], scap);
    let sCalls = 0;
    global.fetch = async (url, init) => { if (++sCalls === 1) await gate; return script(url, init); };
    const running = provider._runGoalHere('parse the config file');
    await wait(() => sCalls >= 1);
    await provider._runGoalHere('resume also handle an empty file');
    check('steer: a note while the goal runs is taken at once, not queued as a new turn',
      posted.some(m => m.type === 'systemNotice' && /Added to the goal: "also handle an empty file"/.test(m.text))
      && provider.messageQueue.length === 0);
    release();
    await running;
    check('steer: the model hears it at its next step', /The user added to the goal while you were working:\n- also handle an empty file/.test(allUser(scap[1])),
      allUser(scap[1]).slice(-300));
    check('steer: the verifier judges against it', /also handle an empty file/.test(lastUser(scap[2])));

    // ── Replacing a running goal stops the turn working on the old one. ──────
    fresh();
    const first = queueOllamaFetch([{ toolCalls: [{ name: 'list_files', args: { path: '.' } }] }]);
    const second = queueOllamaFetch([{ text: 'B done.' }, { text: '{"met": true, "missing": "b"}' }]);
    let rCalls = 0, oldAborted = false, abortedAt = 0;
    global.fetch = async (url, init) => {
      rCalls++;
      if (rCalls === 1) return first(url, init);
      if (rCalls === 2) {
        return new Promise((_, reject) => {
          const fail = () => { oldAborted = true; abortedAt = Date.now(); reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })); };
          if (init?.signal?.aborted) fail();
          init?.signal?.addEventListener('abort', fail);
        });
      }
      return second(url, init);
    };
    const runA = provider._runGoalHere('goal A');
    await wait(() => rCalls >= 2);
    const goalA = provider._session.goal;
    const replacedAt = Date.now();
    await provider._runGoalHere('goal B');
    await runA;
    await wait(() => provider._session.goal?.status === 'met' && !provider.isBusy);
    // At once - not later, when the turn watchdog would have given up on it.
    check('replace: the old goal\'s turn is stopped at once, not left spending on work nobody asked for',
      oldAborted && abortedAt - replacedAt < 1000
      && posted.some(m => m.type === 'systemNotice' && /old one is stopped/.test(m.text)), JSON.stringify({ oldAborted, ms: abortedAt - replacedAt }));
    check('replace: the new goal runs after it and is verified',
      provider._session.goal?.text === 'goal B' && provider._session.goal.status === 'met' && goalA.status !== 'met' && rCalls === 4,
      JSON.stringify({ t: provider._session.goal?.text, s: provider._session.goal?.status, n: rCalls }));

    // ── A goal turn queued behind a turn, whose goal is cleared meanwhile. ───
    fresh();
    let qCalls = 0;
    global.fetch = async (url, init) => {
      qCalls++;
      return new Promise((_, reject) => {
        const fail = () => reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }));
        if (init?.signal?.aborted) fail();
        init?.signal?.addEventListener('abort', fail);
      });
    };
    const plain = provider.askNavy('an ordinary question', false, null, [], [], 'qplain');
    await wait(() => qCalls >= 1);
    await provider._runGoalHere('goal C', 'qc');
    check('queued: a goal sent during an ordinary turn waits behind it', provider.messageQueue.length === 1);
    await provider._runGoalHere('clear');
    provider.abortController?.abort();
    await plain;
    await wait(() => posted.some(m => m.type === 'systemNotice' && /queued goal turn was dropped/.test(m.text)));
    await new Promise(r => setTimeout(r, 50));
    check('queued: once its goal is cleared, the queued goal turn is dropped, not run against nothing',
      posted.some(m => m.type === 'systemNotice' && /queued goal turn was dropped/.test(m.text)) && qCalls === 1 && !provider.isBusy,
      JSON.stringify({ n: qCalls, busy: provider.isBusy }));
    check('queued: ...and its bubble is marked as not sent', posted.some(m => m.type === 'queueCleared' && (m.ids || []).includes('qc')));

    // ── Automatic retries: progress resets them; the timer keeps its chat. ───
    {
      const g = goal.newGoal('long job');
      provider._session.goal = g;
      g._autoResumes = goal.AUTO_RESUME_DELAYS.length;
      provider._goalAfterTurn(g, { error: 'Ollama returned 503', transient: true, steps: 0 });
      check('retries: out of retries with nothing done, the goal pauses', g.status === 'paused');
      g.status = 'active';
      g._autoResumes = goal.AUTO_RESUME_DELAYS.length;
      provider._goalAfterTurn(g, { error: 'Ollama returned 503', transient: true, steps: goal.AUTO_RESUME_PROGRESS_STEPS });
      check('retries: a turn that got real work done before the hiccup starts the retries over',
        g.status === 'active' && Boolean(g._resumeTimer) && /retry 1 of/.test(g.lastReason), JSON.stringify({ s: g.status, r: g.lastReason }));
      provider._cancelGoalResume(g);

      // The resume fires in the goal's own chat, even with another tab on screen.
      const realST = global.setTimeout;
      let fire = null;
      global.setTimeout = (fn) => { fire = fn; return { unref() {} }; };
      const homeId = provider.activeSessionId;
      try {
        sessionContext.run(homeId, () => provider._goalAfterTurn(g, { timedOut: true }));
      } finally { global.setTimeout = realST; }
      const otherId = 'other-tab';
      const Session = provider._session.constructor;
      provider.sessions.set(otherId, new Session(otherId, tmp));
      provider.activeSessionId = otherId;
      let resumedIn = null;
      const realAsk = provider.askNavy;
      provider.askNavy = function (prompt, _c, _m, _f, _i, _q, opts) { resumedIn = { id: this._session.id, goal: opts?.goal }; return Promise.resolve(); };
      try { fire?.(); } finally { provider.askNavy = realAsk; provider.activeSessionId = homeId; provider.sessions.delete(otherId); }
      check('retries: the automatic resume runs in the goal\'s own chat, though another tab is on screen',
        resumedIn && resumedIn.id === homeId && resumedIn.goal === g, JSON.stringify(resumedIn && { id: resumedIn.id }));
      provider._session.goal = null;
    }

    // ── Rewind. ───────────────────────────────────────────────────────────────
    {
      const g = goal.newGoal('rewound');
      provider._session.goal = g;
      g.turnIds = ['t1', 't2'];
      g.status = 'met';
      g.ledger.touched['a.js'] = 'created';
      provider.messages = [
        { role: 'user', text: 'first' }, { role: 'assistant', text: 'one', meta: { turnId: 't1' } },
        { role: 'user', text: 'second' }, { role: 'assistant', text: 'two', meta: { turnId: 't2' } },
      ];
      await provider.rewindToMessage(2, false);
      check('rewind: a goal partly rewound is paused there, no longer met, its later turn and stale ledger dropped',
        provider._session.goal === g && g.status === 'paused' && JSON.stringify(g.turnIds) === '["t1"]'
        && Object.keys(g.ledger.touched).length === 0 && /Rewound/.test(g.lastReason), JSON.stringify({ s: g.status, t: g.turnIds }));
      provider.messages = [
        { role: 'user', text: 'before' }, { role: 'assistant', text: 'x', meta: { turnId: 't0' } },
        { role: 'user', text: 'first' }, { role: 'assistant', text: 'one', meta: { turnId: 't1' } },
      ];
      await provider.rewindToMessage(2, false);
      check('rewind: a goal set after the point rewound to goes with it', provider._session.goal === null);
    }
  } catch (e) {
    check('goal review turn suite ran', false, e.stack || e.message);
  } finally {
    global.fetch = realFetch;
    ctrl.config.commandApproval = savedCmd;
    ctrl.config.approvalMode = savedApproval;
    try { provider?._cancelGoalResume?.(provider?._session?.goal); } catch {}
    try { provider?.dispose?.(); } catch {}
    try { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

module.exports = { goalPureSuite, goalTurnSuite, goalReviewPureSuite, goalReviewTurnSuite };
