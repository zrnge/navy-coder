// Auto-compact (src/auto-compact.js): a long turn's older steps are replaced by
// a summary once the request passes the threshold, instead of every step
// re-sending all of them until the window's edge.

const { fs, path, check, makeContext, sharedMock, queueOllamaFetch } = require('./harness.js');
const ac = require('../src/auto-compact.js');

function compactPureSuite() {
  console.log('\nauto-compact: threshold, cut and summary:');
  const { compactThresholdTokens, stepGroups, chooseCut, renderSteps, summaryMessages, mechanicalSummary,
    compactBlock, withSummary, COMPACT_MARK } = ac;

  check('threshold: half of a 200k window by default', compactThresholdTokens({ windowTokens: 200000 }) === 100000);
  check('threshold: a 1M window is held to navy.autoCompactMaxTokens, not half a million a step',
    compactThresholdTokens({ windowTokens: 1000000 }) === 150000);
  check('threshold: no token cap means the percentage alone',
    compactThresholdTokens({ windowTokens: 1000000, maxTokens: 0 }) === 500000);
  check('threshold: 0 percent switches it off', compactThresholdTokens({ windowTokens: 200000, atPercent: 0 }) === 0);
  check('threshold: an unknown window is taken as 100k', compactThresholdTokens({ windowTokens: null }) === 50000);
  check('threshold: never above 95% of the window', compactThresholdTokens({ windowTokens: 100000, atPercent: 120, maxTokens: 0 }) === 95000);

  const call = (name, args) => ({ function: { name, arguments: JSON.stringify(args) } });
  const big = (tag, n) => tag + ' ' + 'x'.repeat(n);
  const msgs = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'the request' },
    { role: 'assistant', content: 'Reading a.', tool_calls: [call('read_file', { path: 'a.js' })] },
    { role: 'tool', content: big('A-OUT', 3000) },
    { role: 'assistant', content: '', tool_calls: [call('read_file', { path: 'b.js' })] },
    { role: 'tool', content: big('B-OUT', 3000) },
    { role: 'user', content: '[SYSTEM: a note Navy added]' },
    { role: 'assistant', content: '', tool_calls: [call('run_command', { command: 'npm test' })] },
    { role: 'tool', content: big('C-OUT', 3000) },
    { role: 'assistant', content: '', tool_calls: [call('read_file', { path: 'd.js' })] },
    { role: 'tool', content: big('D-OUT', 3000) },
  ];
  const groups = stepGroups(msgs, 1);
  check('steps: each starts at one of the model\'s messages and takes what follows it',
    groups.length === 4 && groups[1].start === 4 && groups[1].end === 7, JSON.stringify(groups.map(g => [g.start, g.end])));
  let pick = chooseCut(msgs, 1, { keepChars: 1000, minDropChars: 100 });
  check('cut: the two most recent steps are always kept', pick && pick.keptSteps === 2 && pick.cut === 7, JSON.stringify(pick));
  check('cut: it falls just before one of the model\'s messages, so no call loses its result',
    msgs[pick.cut].role === 'assistant' && msgs[pick.cut - 1].role !== 'assistant');
  pick = chooseCut(msgs, 1, { keepChars: 100000, minDropChars: 100 });
  check('cut: with room, up to six recent steps are kept - here all of them, so nothing to cut', pick === null);
  check('cut: not made when it would remove too little to be worth a model call',
    chooseCut(msgs, 1, { keepChars: 1000, minDropChars: 50000 }) === null);
  check('cut: a turn of two steps is never cut', chooseCut(msgs.slice(0, 6), 1, { keepChars: 0, minDropChars: 0 }) === null);

  const rendered = renderSteps(msgs.slice(2, 7));
  check('transcript: what the model said, what it called, what came back, and Navy\'s notes',
    /AGENT: Reading a\./.test(rendered) && /AGENT CALLS: read_file\(\{"path":"a\.js"\}\)/.test(rendered)
    && /TOOL RESULT: A-OUT/.test(rendered) && /NAVY NOTE: \[SYSTEM: a note/.test(rendered));
  check('transcript: a long tool result is clipped, saying how much', /more chars\]/.test(rendered));
  const huge = renderSteps(Array.from({ length: 200 }, (_, i) => ({ role: 'tool', content: `R${i} ` + 'y'.repeat(2000) })));
  check('transcript: bounded, keeping the start and the end of the work',
    huge.length < 125000 && /^TOOL RESULT: R0 /.test(huge) && /R199 /.test(huge) && /middle omitted/.test(huge));

  const sm = summaryMessages({ task: 'fix the login', previousSummary: 'EARLIER', transcript: 'T' });
  check('summary prompt: asks for what a model must not lose - findings, commands, dead ends, next step',
    ['## Done so far', '## Findings', '## Commands', '## Dead ends', '## Current state and next step'].every(s => sm[0].content.includes(s)));
  check('summary prompt: never invent, and fold an earlier summary in',
    /never invent/.test(sm[0].content) && /fold it in/.test(sm[0].content) && /Earlier summary \(fold this in\)\nEARLIER/.test(sm[1].content)
    && /## The request\nfix the login/.test(sm[1].content));

  const mech = mechanicalSummary(msgs.slice(2, 9));
  check('fallback: one line per step, from the transcript itself',
    /- Reading a\./.test(mech) && /called read_file/.test(mech) && /-> A-OUT/.test(mech) && /called run_command/.test(mech));

  // ── When to compact, and how big the summary may be ─────────────────────
  const { shouldCompactTurn, summarySizing, turnSize } = ac;
  check('gate: not before the turn\'s own steps hold a fifth of the threshold',
    !shouldCompactTurn({ turnChars: 1999, thresholdChars: 10000 }) && shouldCompactTurn({ turnChars: 2000, thresholdChars: 10000 }));
  check('gate: after a compaction, not again until the turn has grown by a quarter of the threshold',
    !shouldCompactTurn({ turnChars: 6000, thresholdChars: 10000, turnCharsAfterLast: 4000 })
    && shouldCompactTurn({ turnChars: 6500, thresholdChars: 10000, turnCharsAfterLast: 4000 }));
  check('turn size: only what comes after the request', turnSize(msgs, 1) === msgs.slice(2).reduce((n, m) => n + ac.sizeOf(m), 0));
  const small = summarySizing(8192, 4);
  check('sizing: an 8k model reads a summary input that fits its window, and writes a short one',
    small.inputChars === 13107 && small.words === 328, JSON.stringify(small));
  const wide = summarySizing(1000000, 4);
  check('sizing: a large window is capped at the usual 120k characters and 700 words', wide.inputChars === 120000 && wide.words === 700);
  check('sizing: a window Navy does not know is taken as 100k', summarySizing(null).words === 700);
  check('transcript: bounded by the size it is given',
    renderSteps(Array.from({ length: 50 }, () => ({ role: 'tool', content: 'z'.repeat(1000) })), 9000).length < 9200);
  check('summary prompt: the word limit follows the window', /At most about 328 words/.test(summaryMessages({ maxWords: 328 })[0].content));

  const block = compactBlock({ steps: 3, record: 'Files written: a.js', summary: 'S1' });
  check('block: says what happened, gives Navy\'s exact record, then the summary',
    block.startsWith(COMPACT_MARK) && /replaced 3 earlier steps/.test(block) && /## Navy's record of this turn\nFiles written: a\.js/.test(block)
    && /## Summary of the earlier steps\nS1$/.test(block) && /read it again/.test(block));
  check('block: says when the summary is only the step list', /could not be written/.test(compactBlock({ steps: 1, summary: 'x', mechanical: true })));
  check('request: a string request gets the block appended', withSummary('REQ', 'B') === 'REQ\n\nB');
  const parts = [{ type: 'text', text: 'REQ' }, { type: 'image_url', image_url: { url: 'data:' } }];
  const withParts = withSummary(parts, 'B');
  check('request: an image request keeps its parts and gains a text part, without changing the original',
    withParts.length === 3 && withParts[2].text === 'B' && parts.length === 2);
}

async function compactTurnSuite() {
  console.log('\nauto-compact: a long turn summarised mid-run:');
  const os = require('os');
  const { ctrl } = sharedMock();
  let provider, tmp;
  const realFetch = global.fetch;
  try {
    const { NavyCoderViewProvider } = require('../src/extension.js');
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'navy-compact-'));
    provider = new NavyCoderViewProvider(makeContext(tmp));
    provider.projectRoot = tmp;
    provider._wslCache = { available: false };
    const posted = [];
    provider.view = { webview: { postMessage: (m) => { posted.push(m); return Promise.resolve(true); } } };
    for (let i = 1; i <= 5; i++) fs.writeFileSync(path.join(tmp, `big${i}.txt`), `BIG${i}MARK ` + 'x'.repeat(5000) + '\n');
    const read = (i) => ({ toolCalls: [{ name: 'read_file', args: { path: `big${i}.txt` } }] });
    const req = (c) => JSON.stringify(c?.messages || []);
    const userTexts = (c) => (c?.messages || []).filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content));
    // A small threshold, so a test-sized turn crosses it: 3000 tokens, ~12k chars.
    ctrl.config.autoCompactMaxTokens = 3000;
    const SUM1 = '## Task\n- read the big files\n## Findings\n- big1.txt starts with BIG1MARK and is 5000 x characters\n## Current state and next step\n- keep reading';
    const SUM2 = '## Task\n- read the big files\n## Findings\n- big1 and big2 hold x characters\n## Current state and next step\n- read big4, then stop';

    // ── One compaction, then the turn carries on from the summary. ────────
    provider.messages = [];
    posted.length = 0;
    let cap = [];
    global.fetch = queueOllamaFetch([read(1), read(2), read(3), { text: SUM1 }, { text: 'Done reading.' }], cap);
    await provider.askNavy('look through the big files', false, null, [], []);
    check('turn: the summary call ran between the model\'s steps, and the turn finished', cap.length === 5, String(cap.length));
    const sumReq = cap[3];
    check('summary call: no tools - it can only write the summary',
      sumReq && !('tools' in sumReq) && /compact the working memory/.test(sumReq.messages?.[0]?.content || ''));
    check('summary call: it reads the removed step, not the kept ones',
      /BIG1MARK/.test(req(sumReq)) && !/BIG3MARK/.test(userTexts(sumReq).join('\n')));
    const after = cap[4];
    check('after: the removed step is gone from what the model is sent',
      !/BIG1MARK x/.test(req(after)) && !/big1\.txt\\"/.test(req(after)));
    check('after: ...replaced by the summary, under the compaction note and Navy\'s record',
      req(after).includes(ac.COMPACT_MARK) && req(after).includes('big1.txt starts with BIG1MARK') && /Navy's record of this turn/.test(req(after)));
    check('after: the most recent steps are sent word for word', /BIG2MARK x/.test(req(after)) && /BIG3MARK x/.test(req(after)));
    const roles = (after.messages || []).map(m => m.role);
    const reqAt = (after.messages || []).findIndex(m => m.role === 'user' && String(m.content).includes(ac.COMPACT_MARK));
    check('after: the request (with the summary) is followed by one of the model\'s own steps, so every tool call keeps its result',
      reqAt > 0 && roles[reqAt + 1] === 'assistant' && roles.slice(reqAt + 1).every((r, i, a) => r !== 'tool' || a[i - 1] === 'assistant' || a[i - 1] === 'tool'),
      JSON.stringify(roles));
    check('after: the request itself is still there, unchanged above the note',
      userTexts(after).some(t => t.includes('look through the big files') && t.indexOf('look through the big files') < t.indexOf(ac.COMPACT_MARK)));
    const note = posted.find(m => m.type === 'autoCompacted');
    check('panel: told what was compacted and roughly how much it saved',
      note && note.steps === 1 && note.after < note.before && note.summary.includes('BIG1MARK') && note.mechanical === false, JSON.stringify(note && { s: note.steps, b: note.before, a: note.after }));
    const reply = provider.messages.filter(m => m.role === 'assistant').pop();
    check('billing: the summary call is counted with the turn - 5 calls at 5+5', reply?.meta?.tokens?.prompt === 25, JSON.stringify(reply?.meta?.tokens));

    // ── A secret the person gave through ask_user is not restated. ────────
    // The summary would ride every later request; the value stays only where
    // the person put it.
    provider.messages = [];
    posted.length = 0;
    cap = [];
    const SECRET = 'tok_live_compact_9z8y7x';
    fs.writeFileSync(path.join(tmp, 'big1.txt'), `BIG1MARK key=${SECRET} ` + 'x'.repeat(5000) + '\n');
    provider._session.secretValues = [SECRET];
    global.fetch = queueOllamaFetch([read(1), read(2), read(3), { text: SUM1 + `\n- the key is ${SECRET}` }, { text: 'Done reading.' }], cap);
    await provider.askNavy('look through the big files', false, null, [], []);
    check('secret: the summariser is never shown it', cap[3] && !req(cap[3]).includes(SECRET) && req(cap[3]).includes('BIG1MARK'));
    check('secret: ...and a summary that echoes it anyway is scrubbed before it is kept',
      cap[4] && !req(cap[4]).includes(SECRET) && /the key is ••••••/.test(req(cap[4])));
    check('secret: ...in the chat\'s note too', !JSON.stringify(posted.filter(m => m.type === 'autoCompacted')).includes(SECRET));
    provider._session.secretValues = [];
    fs.writeFileSync(path.join(tmp, 'big1.txt'), 'BIG1MARK ' + 'x'.repeat(5000) + '\n');

    // ── A second compaction folds the first summary in, not on top. ───────
    provider.messages = [];
    posted.length = 0;
    cap = [];
    global.fetch = queueOllamaFetch([read(1), read(2), read(3), { text: SUM1 }, read(4), { text: SUM2 }, { text: 'Done reading.' }], cap);
    await provider.askNavy('look through the big files', false, null, [], []);
    check('twice: two compactions in one turn', posted.filter(m => m.type === 'autoCompacted').length === 2 && cap.length === 7, String(cap.length));
    check('twice: the second summary is written with the first one folded in',
      /Earlier summary \(fold this in\)/.test(req(cap[5])) && req(cap[5]).includes('big1.txt starts with BIG1MARK'));
    const final = req(cap[6]);
    check('twice: the model then sees one compaction note and the new summary only',
      final.split(ac.COMPACT_MARK).length === 2 && final.includes('read big4, then stop') && !final.includes('keep reading'));
    check('twice: the note counts every step removed so far', /replaced 2 earlier steps/.test(final));

    // ── A summary that comes back empty falls back to the step list. ──────
    provider.messages = [];
    posted.length = 0;
    cap = [];
    global.fetch = queueOllamaFetch([read(1), read(2), read(3), { text: '' }, { text: 'Done reading.' }], cap);
    await provider.askNavy('look through the big files', false, null, [], []);
    const mnote = posted.find(m => m.type === 'autoCompacted');
    check('fallback: the turn still compacts, from one line per step, and says so',
      mnote && mnote.mechanical === true && /called read_file/.test(mnote.summary) && /could not be written/.test(req(cap[4])));

    // A provider that answers the summariser itself (any request with no tools
    // whose system prompt is the compaction one) and the model from a script -
    // so a test does not depend on which step a compaction lands on.
    const smartFetch = (script, captured) => {
      const model = queueOllamaFetch(script, captured);
      const summarise = queueOllamaFetch(Array.from({ length: 20 }, (_, i) => ({ text: `## Task\n- summary number ${i + 1} of the steps so far, with every finding kept` })));
      return async (url, init) => {
        let body = {};
        try { body = JSON.parse(init?.body || '{}'); } catch {}
        const isSummary = !body.tools && /compact the working memory/.test(body.messages?.[0]?.content || '');
        if (isSummary) { summaryCalls++; return summarise(url, init); }
        return model(url, init);
      };
    };
    let summaryCalls = 0;

    // ── After a compaction, a file can be read again for real. ────────────
    // Bigger than the 6000 characters a repeat read is ever given back, so
    // without the cache being forgotten the re-read is refused.
    fs.writeFileSync(path.join(tmp, 'huge.txt'), 'HUGEMARK ' + 'h'.repeat(9000) + '\n');
    provider.messages = [];
    posted.length = 0;
    cap = [];
    summaryCalls = 0;
    global.fetch = smartFetch([
      { toolCalls: [{ name: 'read_file', args: { path: 'huge.txt' } }] },
      read(2), read(3),
      { toolCalls: [{ name: 'read_file', args: { path: 'huge.txt' } }] },
      { text: 'Done reading.' },
    ], cap);
    await provider.askNavy('look through the big files', false, null, [], []);
    const reRead = (cap[4]?.messages || []).filter(m => m.role === 'tool').map(m => String(m.content)).pop() || '';
    check('re-read: after the read was compacted away, reading the file again returns it',
      summaryCalls >= 1 && /HUGEMARK h/.test(reRead) && !/Already retrieved/.test(reRead), `summaries=${summaryCalls} ` + reRead.slice(0, 120));

    // ── Summaries are spaced by the turn's growth, not run every step. ────
    // Steps of ~2000 characters against a 12k-character threshold: compacting
    // on the total ran a summary on nearly every step from the third on.
    for (let i = 1; i <= 8; i++) fs.writeFileSync(path.join(tmp, `med${i}.txt`), `MED${i} ` + 'm'.repeat(1800) + '\n');
    provider.messages = [];
    posted.length = 0;
    summaryCalls = 0;
    global.fetch = smartFetch([
      ...Array.from({ length: 8 }, (_, i) => ({ toolCalls: [{ name: 'read_file', args: { path: `med${i + 1}.txt` } }] })),
      { text: 'Done reading.' },
    ]);
    await provider.askNavy('look through the medium files', false, null, [], []);
    const notes = posted.filter(m => m.type === 'autoCompacted');
    check('spacing: eight steps bring a few summaries, not one a step',
      summaryCalls >= 1 && summaryCalls <= 3 && notes.length === summaryCalls, `summaries=${summaryCalls}`);

    // ── Earlier turns are condensed below the compaction threshold. ───────
    check('history: with auto-compact on, earlier turns may fill half the threshold',
      provider._historyCharCap(10_000_000) === Math.floor(3000 * provider._charsPerToken() * ac.HISTORY_SHARE));
    ctrl.config.autoCompactAt = 0;
    check('history: with it off, the usual cap', provider._historyCharCap(10_000_000) === 10_000_000);
    delete ctrl.config.autoCompactAt;

    // ── Switched off, nothing is compacted. ───────────────────────────────
    ctrl.config.autoCompactAt = 0;
    provider.messages = [];
    posted.length = 0;
    cap = [];
    global.fetch = queueOllamaFetch([read(1), read(2), read(3), { text: 'Done reading.' }], cap);
    await provider.askNavy('look through the big files', false, null, [], []);
    check('off: navy.autoCompactAt 0 sends every step as it was',
      !posted.some(m => m.type === 'autoCompacted') && cap.length === 4 && /BIG1MARK x/.test(req(cap[3])));
  } catch (e) {
    check('auto-compact turn suite ran', false, e.stack || e.message);
  } finally {
    global.fetch = realFetch;
    delete ctrl.config.autoCompactAt;
    delete ctrl.config.autoCompactMaxTokens;
    try { provider?.dispose?.(); } catch {}
    try { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

module.exports = { compactPureSuite, compactTurnSuite };
