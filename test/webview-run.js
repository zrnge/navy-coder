// Chat-rendering tests: bubbles, edit cards, task cards, running cards.
//
// These drive the REAL media/main.js inside jsdom via the REAL webview HTML,
// using the same message protocol the extension host uses — so a pass here is
// a statement about the shipped file, not about a reimplementation.

const { createWebview, closeAllWebviews } = require('./webview-harness.js');

let passed = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  PASS ' + name); }
  else { failures.push(name); console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); }
}

// Reads a source file for inspection, with line endings normalised to LF.
//
// Git checks out with CRLF on Windows by default, so these tests run against
// different bytes on the two CI runners. That is not hypothetical: themeTokenSuite
// finds the end of the :root block by searching for a newline, a closing brace
// and a newline, which matches nothing in a CRLF file — so its `rules` slice
// became a single character and eleven assertions failed on windows-latest while
// ubuntu-latest stayed green.
//
// Line endings are not what any of these tests are about, so they are removed at
// the door rather than guarded against at every call site.
function readSource(...parts) {
  return require('fs')
    .readFileSync(require('path').join(__dirname, '..', ...parts), 'utf8')
    .split('\r\n').join('\n');
}

function run(steps) {
  const w = createWebview();
  for (const s of steps) w.post(s);
  return w;
}

// ── Card ordering ───────────────────────────────────────────────────────────
// Every card used to be appended to #messages as a SIBLING after the assistant
// message, while text and activity logs were appended INSIDE it — so anything
// written after a card rendered above it.
function orderingSuite() {
  console.log('\nchat: cards render where they happened:');

  let w = run([
    { type: 'start' },
    { type: 'toolCall', tool: 'read_file', args: { path: 'a.js' }, callId: 'c1' },
    { type: 'toolResult', tool: 'read_file', result: 'ok', callId: 'c1' },
    { type: 'chunk', text: 'I read the file.' },
    { type: 'done' },
  ]);
  check('a turn that starts with a tool puts its explanation BELOW the activity',
    JSON.stringify(w.flow()) === JSON.stringify(['activity-log', 'text:I read the file.']),
    JSON.stringify(w.flow()));
  w.close();

  w = run([
    { type: 'start' },
    { type: 'toolCall', tool: 'run_command', args: { command: 'npm test' }, callId: 'c1' },
    { type: 'toolResult', tool: 'run_command', result: 'Exit code: 0', callId: 'c1' },
    { type: 'chunk', text: 'Tests pass.' },
    { type: 'done' },
  ]);
  check('a command card comes before the text explaining it',
    JSON.stringify(w.flow()) === JSON.stringify(['term-card', 'text:Tests pass.']),
    JSON.stringify(w.flow()));
  w.close();

  w = run([
    { type: 'start' },
    { type: 'chunk', text: 'Editing.' },
    { type: 'pendingDiff', id: 'd1', path: '/p/a.js', oldText: 'a\n', newText: 'b\n' },
    { type: 'chunk', text: 'Edited it.' },
    { type: 'done' },
  ]);
  check('a diff card sits between the text before and after it',
    JSON.stringify(w.flow()) === JSON.stringify(['text:Editing.', 'diff-card', 'text:Edited it.']),
    JSON.stringify(w.flow()));
  w.close();

  w = run([
    { type: 'start' },
    { type: 'chunk', text: 'Step one.' },
    { type: 'toolCall', tool: 'run_command', args: { command: 'ls' }, callId: 'c1' },
    { type: 'toolResult', tool: 'run_command', result: 'Exit code: 0', callId: 'c1' },
    { type: 'chunk', text: 'Step two.' },
    { type: 'toolCall', tool: 'read_file', args: { path: 'a.js' }, callId: 'c2' },
    { type: 'toolResult', tool: 'read_file', result: 'ok', callId: 'c2' },
    { type: 'chunk', text: 'Step three.' },
    { type: 'done' },
  ]);
  check('a multi-phase turn reads in the order things actually happened',
    JSON.stringify(w.flow()) === JSON.stringify(
      ['text:Step one.', 'term-card', 'text:Step two.', 'activity-log', 'text:Step three.']),
    JSON.stringify(w.flow()));
  w.close();

  w = run([
    { type: 'start' },
    { type: 'chunk', text: 'Running it.' },
    { type: 'runProjectStart', projectName: 'demo', command: 'npm start' },
    { type: 'chunk', text: 'Server is up.' },
    { type: 'done' },
  ]);
  check('the run-project card lands inline, not after everything else',
    JSON.stringify(w.flow()) === JSON.stringify(['text:Running it.', 'run-project-card', 'text:Server is up.']),
    JSON.stringify(w.flow()));
  w.close();
}

// ── Terminal cards ──────────────────────────────────────────────────────────
function terminalSuite() {
  console.log('\nrunning cards: terminal output routing:');

  let w = run([
    { type: 'start' },
    { type: 'toolCall', tool: 'run_command', args: { command: 'a' }, callId: 'c1' },
    { type: 'toolCall', tool: 'run_command', args: { command: 'b' }, callId: 'c2' },
    { type: 'shellChunk', chunk: 'output-for-A', streamId: 'c1' },
    { type: 'shellChunk', chunk: 'output-for-B', streamId: 'c2' },
  ]);
  const cards = [...w.document.querySelectorAll('.term-card')];
  check('two concurrent commands get their own cards', cards.length === 2);
  check('each command\'s output goes to its OWN card',
    cards[0].querySelector('.term-out').textContent === 'output-for-A'
    && cards[1].querySelector('.term-out').textContent === 'output-for-B',
    cards.map(c => c.querySelector('.term-out').textContent).join(' | '));

  w.post({ type: 'toolResult', tool: 'run_command', result: 'Exit code: 0', callId: 'c1' });
  check('finishing one command does not finalize the other',
    cards[0].querySelector('.term-status').textContent === 'exit 0'
    && cards[1].querySelector('.term-status').textContent === 'running…');
  w.close();

  // Output whose stream belongs to nothing on screen (a background task's
  // command) must not be dumped into an unrelated card.
  w = run([
    { type: 'start' },
    { type: 'toolCall', tool: 'run_command', args: { command: 'a' }, callId: 'c1' },
    { type: 'shellChunk', chunk: 'from-a-background-task', streamId: 'other-stream' },
  ]);
  check('output from an unknown stream never contaminates a visible card',
    !w.document.querySelector('.term-out').textContent.includes('from-a-background-task'));
  check('…it falls through to the shell panel instead',
    (w.document.querySelector('#shellOutput')?.textContent || '').includes('from-a-background-task'));
  w.close();

  // Stop must finalize every open card, not just the most recent.
  w = run([
    { type: 'start' },
    { type: 'toolCall', tool: 'run_command', args: { command: 'a' }, callId: 'c1' },
    { type: 'toolCall', tool: 'run_command', args: { command: 'b' }, callId: 'c2' },
    { type: 'aborted' },
  ]);
  check('Stop leaves no terminal card spinning at "running…"',
    [...w.document.querySelectorAll('.term-status')].every(s => s.textContent !== 'running…'),
    [...w.document.querySelectorAll('.term-status')].map(s => s.textContent).join(','));
  w.close();

  // stderr styling must survive the output cap.
  w = run([
    { type: 'start' },
    { type: 'toolCall', tool: 'run_command', args: { command: 'a' }, callId: 'c1' },
    { type: 'shellChunk', chunk: 'E'.repeat(200), isStderr: true, streamId: 'c1' },
    { type: 'shellChunk', chunk: 'o'.repeat(31000), streamId: 'c1' },
    { type: 'shellChunk', chunk: 'LATE-ERROR', isStderr: true, streamId: 'c1' },
  ]);
  check('stderr stays styled after the output cap trims the card',
    w.document.querySelector('.term-out .term-stderr') !== null);
  check('the cap actually bounds the retained output',
    w.document.querySelector('.term-out').textContent.length <= 31500);
  w.close();

  w = run([
    { type: 'start' },
    { type: 'toolCall', tool: 'run_command', args: { command: 'npm test' }, callId: 'c1' },
    { type: 'shellChunk', chunk: 'all good', streamId: 'c1' },
  ]);
  w.document.querySelector('.term-copy-btn').dispatchEvent(new w.window.Event('click'));
  const copied = w.sent.find(m => m.type === 'copy');
  check('a terminal card can be copied, command and output together',
    copied && copied.text.includes('npm test') && copied.text.includes('all good'),
    JSON.stringify(copied));
  w.close();
}

// ── Task cards (activity rows + background tasks) ───────────────────────────
function taskSuite() {
  console.log('\ntask cards: rows, results and background tasks:');

  // Parallel read-only tools with NO callId (the XML fallback path) must not
  // all resolve onto whichever row was created last.
  let w = run([
    { type: 'start' },
    { type: 'toolCall', tool: 'read_file', args: { path: 'a.js' } },
    { type: 'toolCall', tool: 'search_files', args: { query: 'x' } },
    { type: 'toolResult', tool: 'search_files', result: 'found' },
  ]);
  let rows = [...w.document.querySelectorAll('.activity-row')];
  check('a result with no id resolves the row for ITS OWN tool',
    rows[1].classList.contains('is-done') && rows[0].classList.contains('running'),
    rows.map(r => r.className).join(' | '));
  w.close();

  // A background task that finishes while you are on another tab must still
  // show its answer when you come back.
  w = run([
    { type: 'bgTaskUpdate', taskId: 't1', status: 'start', prompt: 'do a thing' },
    { type: 'cleared' },
    { type: 'bgTaskUpdate', taskId: 't1', status: 'chunk', text: 'the answer' },
    { type: 'bgTaskUpdate', taskId: 't1', status: 'done' },
  ]);
  const bg = w.document.querySelector('.message-bg-task');
  check('a background task card is rebuilt after its view was cleared', bg !== null);
  check('…and its final answer is not lost',
    bg && bg.querySelector('.bg-task-text').textContent.includes('the answer'),
    bg && bg.querySelector('.bg-task-text').textContent);
  w.close();
}

// ── Running cards: background processes and run-project ─────────────────────
function runningSuite() {
  console.log('\nrunning cards: processes and the dev server:');

  let w = run([
    { type: 'bgProcessOutput', id: 'server', chunk: 'listening' },
  ]);
  const stop = w.document.querySelector('.bg-proc-stop');
  check('a background process panel has a stop control', stop !== null);
  stop?.dispatchEvent(new w.window.Event('click'));
  check('…that asks the extension to kill that process',
    w.sent.some(m => m.type === 'killBgProcess' && m.id === 'server'));
  w.close();

  // Exit status must appear even if the panel was cleared by a tab switch.
  w = run([
    { type: 'bgProcessOutput', id: 'server', chunk: 'listening' },
    { type: 'cleared' },
    { type: 'bgProcessDone', id: 'server', exitCode: 3 },
  ]);
  check('a process exiting while the view was cleared still reports its status',
    (w.document.querySelector('.message-bg-process .bg-task-status')?.textContent || '').includes('3'),
    w.document.querySelector('.message-bg-process .bg-task-status')?.textContent);
  w.close();

  // Restarting supersedes the old card rather than stacking up.
  w = run([
    { type: 'runProjectStart', projectName: 'demo', command: 'npm start' },
    { type: 'runProjectStopped', exitCode: 0 },
    { type: 'runProjectStart', projectName: 'demo', command: 'npm start' },
    { type: 'runProjectStopped', exitCode: 1 },
    { type: 'runProjectStart', projectName: 'demo', command: 'npm start' },
  ]);
  check('restarting the dev server does not pile up stopped cards',
    w.document.querySelectorAll('.run-project-card').length === 1,
    String(w.document.querySelectorAll('.run-project-card').length));
  w.close();

  // Output arriving after the process is reported dead is the output that
  // explains WHY it died — it must not be dropped.
  w = run([
    { type: 'runProjectStart', projectName: 'demo', command: 'npm start' },
    { type: 'runProjectStopped', exitCode: 1 },
    { type: 'runProjectOutput', chunk: 'FATAL: port in use' },
  ]);
  check('output after a crash is still shown on the card',
    (w.document.querySelector('.rp-log')?.textContent || '').includes('FATAL: port in use'),
    w.document.querySelector('.rp-log')?.textContent);
  check('a second stop message does not overwrite the crash status',
    (w.document.querySelector('.rp-status')?.textContent || '').includes('Crashed'));
  w.close();
}

// ── Bubbles, history and copy ───────────────────────────────────────────────
// ── Underscores in identifiers ──────────────────────────────────────────────
// Emphasis with `_` used to fire inside words. Every reply a coding assistant
// writes is full of snake_case — read_file, apply_edit, MAX_RETRIES — so the
// underscore in one identifier opened emphasis and the one in the next closed
// it: both underscores disappeared and everything between them, often most of a
// paragraph, rendered italic. Seen in the wild as "read readfile(...)" with the
// rest of the line in italics.
function snakeCaseSuite() {
  console.log('\nmarkdown: underscores inside words are not emphasis:');

  const render = (text) => {
    const w = run([{ type: 'start' }, { type: 'chunk', text }, { type: 'done' }]);
    const html = w.document.querySelector('#messages .message.assistant .message-bubble').innerHTML;
    w.close();
    return html;
  };

  let h = render('Use apply_edit or write_file next.');
  check('a pair of snake_case names is left alone',
    h.includes('apply_edit') && h.includes('write_file') && !h.includes('<em>'), h);

  h = render('Set MAX_RETRIES and MIN_DELAY.');
  check('SCREAMING_CASE constants survive too',
    h.includes('MAX_RETRIES') && h.includes('MIN_DELAY') && !h.includes('<em>'), h);

  h = render('read read_file(c:/x/scene.js); ran "echo EXITOK || echo EXIT_FAIL" (exit 0)');
  check('the line from the bug report renders verbatim',
    h.includes('read_file(c:/x/scene.js)') && h.includes('EXIT_FAIL') && !h.includes('<em>'), h);

  h = render('see https://example.com/a_b_c/d_e_f now');
  check('a URL full of underscores is not italicised', !h.includes('<em>'), h);

  // The feature still has to work where it is genuinely meant to.
  h = render('this is _emphasised_ and this is __really bold__ text');
  check('real _emphasis_ still renders', /<em>emphasised<\/em>/.test(h), h);
  check('real __bold__ still renders', /<strong>really bold<\/strong>/.test(h), h);

  // Two deliberate departures from CommonMark, both for the same reason: the
  // spec is written for prose, and this panel is full of Python and shell.
  // Anything genuinely ambiguous can be written in backticks, which are lifted
  // out before any emphasis rule runs.
  h = render('the __init__ method');
  check('a dunder is an identifier here, not bold — CommonMark says bold',
    h.includes('__init__') && !h.includes('<strong>'), h);
  h = render('a*b*c and 2*3*4 and **real bold**');
  check('`*` is NOT intraword here — CommonMark allows it, multiplication wins',
    h.includes('a*b*c') && h.includes('2*3*4') && !h.includes('<em>')
    && /<strong>real bold<\/strong>/.test(h), h);

  // Globs are the `*` version of the same bug, and just as common in this
  // panel: "delete *.log and *.tmp" rendered as "delete <em>.log and </em>.tmp".
  // A `*` against whitespace or a slash is a path, not emphasis.
  h = render('Delete *.log and *.tmp files.');
  check('a pair of globs is left alone',
    h.includes('*.log') && h.includes('*.tmp') && !h.includes('<em>'), h);
  h = render('Run tests on **/*.spec.js and src/*.ts');
  check('a recursive glob survives intact',
    h.includes('**/*.spec.js') && h.includes('src/*.ts') && !h.includes('<em>'), h);
  h = render('Match **/*.a and **/*.b now');
  check('two double-star globs do not become bold',
    !h.includes('<strong>') && !h.includes('<em>'), h);
  h = render('def f(*args, **kwargs): pass');
  check('Python star-args survive',
    h.includes('*args') && h.includes('**kwargs') && !h.includes('<em>'), h);

  // A `*` standing in for an index or an argument. The guard for this was
  // written on the wrong side of the delimiter — a lookahead placed before the
  // run only ever inspected the `*` itself, so it never rejected anything and
  // these still emphasised.
  h = render('Set data[*], then read items[*].');
  check('a star used as an index is not emphasis',
    h.includes('data[*]') && h.includes('items[*]') && !h.includes('<em>'), h);
  h = render('Call f(*), g(*) next');
  check('…nor one standing in for an argument',
    h.includes('f(*)') && h.includes('g(*)') && !h.includes('<em>'), h);
  h = render('**Note:** delete *.log now');
  check('real bold still works beside a glob',
    /<strong>Note:<\/strong>/.test(h) && h.includes('*.log') && !h.includes('<em>'), h);

  // Bold whose CONTENT ends in a slash — which every URL does. The first
  // version of the glob guard refused any closing run preceded by `/`, so
  // "running at **http://localhost:5173/my-app/**" rendered with its asterisks
  // showing. The glob shapes are stopped by the OPENING guard instead: `**/`
  // starts a path, `/**` merely ends one.
  h = render('running at **http://localhost:5173/my-app/**.');
  check('bold around a URL ending in a slash still renders',
    /<strong>http:\/\/localhost:5173\/my-app\/<\/strong>/.test(h), h);
  h = render('see **src/lib/** now');
  check('…and bold around a directory path does too',
    /<strong>src\/lib\/<\/strong>/.test(h), h);

  // The emphasis rules use nested quantifiers, which is how this repo got a
  // 14.5-second renderer freeze once before (see the fenced-code regex note).
  // A reply is rendered on every chunk, so anything superlinear here is felt as
  // the panel locking up mid-answer, not as a slow function.
  const hostile = [
    '*'.repeat(5000),
    '*a'.repeat(3000),
    '**'.repeat(4000),
    'rm *.log '.repeat(3000),
  ];
  // Timed without reading the DOM back: a reply of pure asterisks can render to
  // nothing at all, and 'done' drops an empty bubble — the cost is what is being
  // measured here, not the output.
  const started = Date.now();
  for (const t of hostile) {
    const w = run([{ type: 'start' }, { type: 'chunk', text: t }, { type: 'done' }]);
    w.close();
  }
  const elapsed = Date.now() - started;
  check('pathological asterisk runs do not backtrack catastrophically',
    elapsed < 3000, elapsed + 'ms for ' + hostile.length + ' renders');
}

// ── Property: code-ish text passes through untouched ────────────────────────
// Every renderer bug found so far was the same failure — characters that were
// not markup disappeared, and emphasis appeared where none was asked for. That
// is checkable without enumerating cases: take lines whose `_` and `*` are all
// parts of identifiers, globs and argument lists, and assert that NOTHING goes
// missing and NO emphasis is invented.
//
// This is the test that generalises. Run against the renderer as it shipped in
// 0.2.9 it fails on 17 of these 19 lines, including the exact text from the bug
// report; the enumerated cases above would each have had to be predicted.
function noContentLossSuite() {
  console.log('\nmarkdown property: identifiers, globs and args survive intact:');

  // Whitespace and the characters that only ever act as block structure here.
  const IGNORE = /[\s#>|+]|(?:^|\n)\s*-+|\[|\]|\(|\)|`/g;
  const counts = (s) => {
    const m = new Map();
    for (const ch of s.replace(IGNORE, '')) m.set(ch, (m.get(ch) || 0) + 1);
    return m;
  };

  const CODEISH = [
    'Call apply_edit then write_file on src/app_main.js',
    'Delete *.log and *.tmp files from the build',
    'Run tests on **/*.spec.js and src/*.ts now',
    'def f(*args, **kwargs): return kwargs',
    'Set MAX_RETRIES=5 and MIN_DELAY=0.25 in config_prod.json',
    'The read_file tool and the write_file tool differ',
    'Open C:\\Users\\me\\src\\app_v2.js next',
    'Override __init__ and __repr__ in my_class.py',
    'Rename user_id to account_id across the codebase',
    'Match a_b_c and d_e_f and g_h_i in one line',
    'Globs: *.json *.yaml *.toml all match',
    'Shell: rm -rf build/*.o && make all',
    'Python: items[*], data["a_b"], func(*seq)',
    'Env: $HOME_DIR and ${OTHER_VAR} and %APPDATA%',
    'Regex needs a_b\\d+ and c_d\\w*',
    'snake_case_one, snake_case_two, snake_case_three',
    'EXIT_OK or EXIT_FAIL decides the branch',
    'A trailing underscore_ and a _leading one',
    'Multiply 2*3*4 and compare a*b',
    'Set data[*], then read items[*].',
    'Call f(*), g(*) next',
    'Paths: **/*.ts, src/*.js, build/*.o',
  ];

  const mangled = [];
  for (const input of CODEISH) {
    const w = run([{ type: 'start' }, { type: 'chunk', text: input }, { type: 'done' }]);
    const el = w.document.querySelector('#messages .message.assistant');
    const text = [...el.querySelectorAll('.message-bubble')].map(b => b.textContent || '').join(' ');
    const want = counts(input);
    const got = counts(text);
    const missing = [];
    for (const [ch, n] of want) {
      if ((got.get(ch) || 0) < n) missing.push(JSON.stringify(ch));
    }
    const invented = el.querySelector('.message-bubble em, .message-bubble strong');
    if (missing.length || invented) {
      mangled.push(input.slice(0, 40) + (missing.length ? ' [lost ' + missing.join(',') + ']' : ' [invented emphasis]'));
    }
    w.close();
  }
  check('no code-ish line loses a character or gains emphasis',
    mangled.length === 0, mangled.slice(0, 4).join(' | '));

  // The other half of the property: emphasis that IS asked for must still work,
  // or "lose nothing" would be trivially satisfiable by rendering plain text.
  const emphasis = [
    ['make it *fast*', '<em>fast</em>'],
    ['make it **fast**', '<strong>fast</strong>'],
    ['make it ***fast***', '<strong><em>fast</em></strong>'],
    ['this is _em_ here', '<em>em</em>'],
    ['__really important__ note', '<strong>really important</strong>'],
    ['**Done:** all good', '<strong>Done:</strong>'],
    ['a *multi word phrase* here', '<em>multi word phrase</em>'],
    ['~~struck~~ out', '<del>struck</del>'],
  ];
  const broken = [];
  for (const [input, expected] of emphasis) {
    const w = run([{ type: 'start' }, { type: 'chunk', text: input }, { type: 'done' }]);
    const html = w.document.querySelector('#messages .message.assistant .message-bubble').innerHTML;
    if (!html.includes(expected)) broken.push(input + ' -> ' + html);
    w.close();
  }
  check('…while every form of real emphasis still renders',
    broken.length === 0, broken.join(' | '));
}

// ── Streaming must not change the result ────────────────────────────────────
// A reply arrives in chunks whose boundaries fall wherever the provider put
// them — mid-word, mid-fence, mid-table. Whatever the reader ends up looking at
// has to be what the same text rendered in one piece would have produced, or a
// reply is silently different depending on network timing.
function streamConsistencySuite() {
  console.log('\nmarkdown: a streamed reply renders the same as a whole one:');

  const DOC = [
    'Here is the plan.',
    '',
    '1. Read src/app_main.js',
    '   ```js',
    '   const x = 1;',
    '   ```',
    '2. Delete *.log files',
    '',
    '| col | val |',
    '|-----|-----|',
    '| a   | 1   |',
    '',
    '**Done:** see [docs](https://ex.com/a_(b)) for more.',
  ].join('\n');

  const deliver = (chunks) => {
    const w = run([{ type: 'start' }, ...chunks.map(text => ({ type: 'chunk', text })), { type: 'done' }]);
    const html = w.document.querySelector('#messages .message.assistant').innerHTML;
    w.close();
    return html;
  };

  const whole = deliver([DOC]);
  for (const size of [1, 3, 17, 64]) {
    const parts = [];
    for (let i = 0; i < DOC.length; i += size) parts.push(DOC.slice(i, i + size));
    check(`a reply split into ${size}-character chunks renders identically`,
      deliver(parts) === whole);
  }
}

// ── Ordered lists interrupted by code ───────────────────────────────────────
// Anything that is not a list line ends the list, and a fenced code block
// between two steps is the common shape here — so numbered instructions came
// out as "1." then "1." again, because each fragment started a fresh <ol>.
function listNumberingSuite() {
  console.log('\nmarkdown: numbered steps keep counting past a code block:');

  const render = (text) => {
    const w = run([{ type: 'start' }, { type: 'chunk', text }, { type: 'done' }]);
    const html = w.document.querySelector('#messages .message.assistant .message-bubble').innerHTML;
    w.close();
    return html;
  };

  let h = render('1. step\n   ```js\n   const a = 1;\n   ```\n2. next');
  check('the list after a code block resumes at 2', /<ol start="2">/.test(h), h.slice(-120));
  check('…and the first half still starts at 1', /<ol><li>step<\/li><\/ol>/.test(h), h.slice(0, 80));

  h = render('1. one\n2. two\n3. three');
  check('an uninterrupted list needs no start attribute',
    /<ol><li>one<\/li><li>two<\/li><li>three<\/li><\/ol>/.test(h), h);

  h = render('5. five\n6. six');
  check('a list the model started at 5 is honoured', /<ol start="5">/.test(h), h);

  h = render('- a\n- b');
  check('bullets are unaffected', /<ul><li>a<\/li><li>b<\/li><\/ul>/.test(h), h);
}

// ── Link URLs containing parentheses ────────────────────────────────────────
function linkParenSuite() {
  console.log('\nmarkdown: a URL may contain parentheses:');

  const render = (text) => {
    const w = run([{ type: 'start' }, { type: 'chunk', text }, { type: 'done' }]);
    const el = w.document.querySelector('#messages .message.assistant .message-bubble');
    const a = el.querySelector('a');
    const out = { href: a ? a.getAttribute('href') : null, text: el.textContent };
    w.close();
    return out;
  };

  let r = render('[wiki](https://en.wikipedia.org/wiki/Foo_(bar))');
  check('a Wikipedia-style URL keeps its closing paren',
    r.href === 'https://en.wikipedia.org/wiki/Foo_(bar)', String(r.href));
  check('…and no stray ")" is printed after the link', !r.text.trim().endsWith(')'), r.text);

  r = render('[docs](https://example.com/a/b)');
  check('an ordinary URL is unchanged', r.href === 'https://example.com/a/b', String(r.href));

  // The sanitiser must still win: a scheme that can execute is neutralised
  // whether or not it contains parentheses.
  r = render('[x](javascript:alert(1))');
  check('a javascript: URL is still defused', r.href === '#', String(r.href));
}

function bubbleSuite() {
  console.log('\nchat bubbles, history and copy:');

  const w = run([
    { type: 'start' },
    { type: 'chunk', text: '<think>secret reasoning</think>The answer is 42.' },
    { type: 'done' },
  ]);
  const copyBtn = w.document.querySelector('.msg-copy-btn');
  copyBtn.dispatchEvent(new w.window.Event('click'));
  const copied = w.sent.find(m => m.type === 'copy');
  check('copying a reply does not leak the model\'s hidden reasoning',
    copied && !copied.text.includes('secret reasoning'), JSON.stringify(copied));
  check('…while still copying the reply itself',
    copied && copied.text.includes('The answer is 42.'));
  w.close();

  // Native extended thinking (Claude/Gemini/Ollama) is surfaced in its own
  // collapsible block — collapsed by default, streamed, kept out of the answer.
  const wt = run([
    { type: 'start' },
    { type: 'thinkingChunk', text: 'First weigh the parser approach.' },
    { type: 'thinkingChunk', text: ' Then the lexer.' },
    { type: 'chunk', text: 'The answer is 42.' },
    { type: 'done' },
  ]);
  const think = wt.document.querySelector('.think-block');
  check('thinking: a native reasoning stream renders a collapsible block', Boolean(think));
  check('thinking: it is collapsed by default', think && think.open === false);
  check('thinking: it is labelled Thinking, not Reasoning',
    /Thinking/.test(think?.querySelector('.think-summary')?.textContent || ''));
  check('thinking: successive chunks append into ONE block',
    wt.document.querySelectorAll('.think-block').length === 1
    && /parser approach\. Then the lexer\./.test(wt.document.querySelector('.think-content')?.textContent || ''));
  check('thinking: the answer renders in the bubble, separate from the reasoning',
    /The answer is 42\./.test(wt.document.querySelector('.message-bubble')?.textContent || '')
    && !/parser approach/.test(wt.document.querySelector('.message-bubble')?.textContent || ''));
  check('thinking: the live pulse is dropped once the turn ends',
    think && !think.classList.contains('think-live'));
  check('thinking: the indicator is the spinning wheel, not a second mind/brain glyph',
    Boolean(think?.querySelector('.think-summary .spin-wheel')) && !think?.querySelector('.think-summary .icon'));
  check('thinking: the duplicate activity "Thinking" placeholder is removed — one indicator',
    wt.document.querySelectorAll('.thinking-row').length === 0);
  // Click anywhere in the open reasoning folds it — no button to hunt for.
  think.open = true;
  think.querySelector('.think-content').dispatchEvent(new wt.window.MouseEvent('click', { bubbles: true }));
  check('thinking: clicking the reasoning text folds the card', think.open === false);
  // …but a text selection is preserved, not folded away.
  think.open = true;
  const realGetSel = wt.window.getSelection;
  wt.window.getSelection = () => ({ isCollapsed: false, toString: () => 'parser' });
  think.querySelector('.think-content').dispatchEvent(new wt.window.MouseEvent('click', { bubbles: true }));
  check('thinking: a click that finished a text selection does NOT fold (so you can copy)', think.open === true);
  wt.window.getSelection = realGetSel;
  think.open = false;
  const wtCopy = wt.document.querySelector('.msg-copy-btn');
  wtCopy?.dispatchEvent(new wt.window.Event('click'));
  const wtCopied = wt.sent.find(m => m.type === 'copy');
  check('thinking: copying the reply does not drag in the reasoning',
    wtCopied && /The answer is 42\./.test(wtCopied.text) && !/parser approach/.test(wtCopied.text));
  wt.close();

  // The placeholder must go the moment reasoning streams, before any answer —
  // otherwise the spinner row and the card show two "thinking"s at once (the bug
  // reported). Isolated from the answer, which would also clear the placeholder.
  const wt2 = run([{ type: 'start' }, { type: 'thinkingChunk', text: 'weighing options' }]);
  check('thinking: the spinner placeholder is gone as soon as reasoning streams, not two indicators',
    Boolean(wt2.document.querySelector('.think-block')) && wt2.document.querySelectorAll('.thinking-row').length === 0);
  check('thinking: while streaming the card is marked live (drives the spinning wheel)',
    wt2.document.querySelector('.think-block')?.classList.contains('think-live') === true);
  wt2.close();

  // A turn that thinks, plans and reads, thinks again and edits, thinks again
  // and searches, then answers. Each stretch of reasoning is its own block,
  // where it happened. It used to be one block at the top of the turn holding
  // all three, so the reasoning behind the last step was a long scroll above it.
  const flowWithThinking = (w) => [...w.document.querySelectorAll(
    '.message.assistant .think-block, .message.assistant .activity-log, .message.assistant .message-bubble')]
    .filter(n => !n.classList.contains('message-bubble') || n.textContent.trim())
    .map(n => n.classList.contains('think-block') ? 'think:' + n.querySelector('.think-content').textContent
      : n.classList.contains('activity-log') ? 'tools' : 'text:' + n.textContent.trim());
  const wt3 = run([
    { type: 'start' },
    { type: 'thinkingChunk', text: 'Plan ' }, { type: 'thinkingChunk', text: 'first.' },
    { type: 'toolCall', tool: 'update_plan', args: { steps: [] }, callId: 'p1' },
    { type: 'toolResult', tool: 'update_plan', result: 'Plan updated', callId: 'p1' },
    { type: 'toolCall', tool: 'read_file', args: { path: 'a.js' }, callId: 'r1' },
    { type: 'toolResult', tool: 'read_file', result: 'x', callId: 'r1' },
    { type: 'thinkingChunk', text: 'Now edit.' },
    { type: 'toolCall', tool: 'apply_edit', args: { path: 'a.js' }, callId: 'e1' },
    { type: 'toolResult', tool: 'apply_edit', result: 'Applied to a.js', callId: 'e1' },
    { type: 'thinkingChunk', text: 'Search callers.' },
    { type: 'toolCall', tool: 'search_codebase', args: { query: 'a' }, callId: 's1' },
    { type: 'toolResult', tool: 'search_codebase', result: 'a.js:1', callId: 's1' },
    { type: 'chunk', text: 'Done.' },
    { type: 'done' },
  ]);
  check('thinking: each stretch of reasoning is its own block, in order among the work',
    JSON.stringify(flowWithThinking(wt3)) === JSON.stringify(
      ['think:Plan first.', 'tools', 'think:Now edit.', 'tools', 'think:Search callers.', 'tools', 'text:Done.']),
    JSON.stringify(flowWithThinking(wt3)));
  check('thinking: every finished block is settled, none left spinning',
    wt3.document.querySelectorAll('.think-block').length === 3 && wt3.document.querySelectorAll('.think-live').length === 0);
  wt3.close();

  // Finished batches of tool steps fold into their summary as soon as the next
  // batch starts, not only when the turn ends, so a long turn does not keep
  // every row of every batch laid out.
  const wf = run([
    { type: 'start' },
    { type: 'toolCall', tool: 'read_file', args: { path: 'a.js' }, callId: 'a1' },
    { type: 'toolResult', tool: 'read_file', result: 'x', callId: 'a1' },
    { type: 'toolCall', tool: 'search_codebase', args: { query: 'q' }, callId: 'a2' },   // still running
    { type: 'thinkingChunk', text: 'Next.' },
    { type: 'toolCall', tool: 'read_file', args: { path: 'b.js' }, callId: 'b1' },
  ]);
  const folded = (l) => Boolean(l.querySelector('.activity-log-collapsed'));
  let logs = [...wf.document.querySelectorAll('.message.assistant .activity-log')];
  check('steps: a batch with a step still running is not folded when the next batch starts',
    logs.length === 2 && !folded(logs[0]) && !folded(logs[1]), logs.map(l => (folded(l) ? 'folded' : 'open')).join(','));
  wf.post({ type: 'toolResult', tool: 'read_file', result: 'y', callId: 'b1' });
  wf.post({ type: 'toolResult', tool: 'search_codebase', result: 'a.js:1', callId: 'a2' });
  wf.post({ type: 'thinkingChunk', text: 'Then.' });
  wf.post({ type: 'toolCall', tool: 'read_file', args: { path: 'c.js' }, callId: 'c1' });
  logs = [...wf.document.querySelectorAll('.message.assistant .activity-log')];
  check('steps: once finished, earlier batches fold into their summary as the next batch starts',
    logs.length === 3 && folded(logs[0]) && folded(logs[1]) && !folded(logs[2]) && /2 steps/.test(logs[0].textContent),
    logs.map(l => (folded(l) ? 'folded' : 'open')).join(','));
  wf.close();

  // Reasoning that resumes after the model has written to the user is a new
  // block too, below that text.
  const wt4 = run([
    { type: 'start' },
    { type: 'thinkingChunk', text: 'Look first.' },
    { type: 'chunk', text: 'Let me check.' },
    { type: 'thinkingChunk', text: 'It is fine.' },
    { type: 'chunk', text: 'All good.' },
    { type: 'done' },
  ]);
  check('thinking: reasoning after a reply starts a new block below it',
    JSON.stringify(flowWithThinking(wt4)) === JSON.stringify(
      ['think:Look first.', 'text:Let me check.', 'think:It is fine.', 'text:All good.']),
    JSON.stringify(flowWithThinking(wt4)));
  wt4.close();

  // The reported screenshot, live: between rounds of reasoning the model
  // printed text that renders to nothing — here a tool call as JSON, which the
  // panel hides. That opened an empty, invisible answer bubble after the
  // Thinking block, and every round started a new block: a column of Thinking
  // blocks with nothing visible between them.
  const wt7 = run([
    { type: 'start' },
    { type: 'thinkingChunk', text: 'Round one.' },
    { type: 'chunk', text: '{"name": "read_file", "arguments": {"path": "a.js"}}' },
    { type: 'thinkingChunk', text: 'Round two.' },
    { type: 'chunk', text: '{"name": "read_file", "arguments": {"path": "b.js"}}' },
    { type: 'thinkingChunk', text: 'Round three.' },
    { type: 'chunk', text: 'The answer.' },
    { type: 'done' },
  ]);
  check('thinking: reasoning with nothing VISIBLE between it stays one block — no column of empty Thinking blocks',
    wt7.document.querySelectorAll('.think-block').length === 1,
    String(wt7.document.querySelectorAll('.think-block').length));
  check('thinking: ...its rounds set apart by a blank line, and the answer still lands below it',
    JSON.stringify(flowWithThinking(wt7)) === JSON.stringify(
      ['think:Round one.\n\nRound two.\n\nRound three.', 'text:The answer.']),
    JSON.stringify(flowWithThinking(wt7)));
  wt7.close();

  // A reopened chat draws the saved blocks the same way.
  const wt5 = run([{
    type: 'restore',
    messages: [
      { role: 'user', text: 'fix it' },
      { role: 'assistant', text: 'Fixed.', cards: [
        { kind: 'thinking', text: 'Read it first.' },
        { tool: 'read_file', args: { path: 'a.js' }, result: 'x' },
        { kind: 'thinking', text: 'Edit line 2.' },
        { tool: 'apply_edit', args: { path: 'a.js' }, result: 'Applied to a.js' },
      ] },
    ],
  }]);
  check('thinking: a reopened chat shows each saved block where it happened',
    JSON.stringify(flowWithThinking(wt5)) === JSON.stringify(
      ['think:Read it first.', 'tools', 'think:Edit line 2.', 'tools', 'text:Fixed.']),
    JSON.stringify(flowWithThinking(wt5)));
  wt5.close();

  // The reported screenshot: a chat saved with a Thinking record per round,
  // where the tool cards between them were past the turn's save limit, came
  // back as a column of Thinking blocks with nothing between them. Records
  // with nothing drawn between them are one block when reopened — which also
  // repairs chats already saved that way.
  const wt6 = run([{
    type: 'restore',
    messages: [
      { role: 'user', text: 'build it' },
      { role: 'assistant', text: 'Built.', cards: [
        { kind: 'thinking', text: 'Round one.' },
        { tool: 'read_file', args: { path: 'a.js' }, result: 'x' },
        { kind: 'thinking', text: 'Round two.' },
        { kind: 'thinking', text: 'Round three.' },
        { kind: 'thinking', text: 'Round four.' },
      ] },
    ],
  }]);
  check('thinking: saved blocks with nothing between them reopen as ONE block, not a stack',
    JSON.stringify(flowWithThinking(wt6)) === JSON.stringify(
      ['think:Round one.', 'tools', 'think:Round two.\n\nRound three.\n\nRound four.', 'text:Built.']),
    JSON.stringify(flowWithThinking(wt6)));
  check('thinking: ...and every reopened block is settled, none spinning',
    wt6.document.querySelectorAll('.think-live').length === 0);
  wt6.close();

  // Reopening a long chat took 11.8 seconds for 30 turns in Chrome: every card
  // drawn refreshed the navigation arrows, which measure the scrollbar and so
  // lay out the whole chat - hundreds of full layouts. The refresh is now once
  // a frame. Frames here are queued, as in a browser, and the measuring counted.
  const wr = createWebview();
  const queued = [];
  wr.window.requestAnimationFrame = (cb) => { queued.push(cb); return queued.length; };
  let measured = 0;
  const msgs = wr.document.querySelector('#messages');
  Object.defineProperty(msgs, 'offsetWidth', { get: () => { measured++; return 300; }, configurable: true });
  const longChat = [];
  for (let t = 0; t < 10; t++) {
    longChat.push({ role: 'user', text: 'turn ' + t });
    longChat.push({ role: 'assistant', text: 'done ' + t, cards: Array.from({ length: 20 }, (_, k) =>
      ({ tool: 'read_file', args: { path: 'f' + k + '.js' }, result: 'x' })) });
  }
  wr.post({ type: 'restore', messages: longChat });
  while (queued.length) queued.shift()(0);
  check('restore: reopening a long chat measures the layout a handful of times, not once per card',
    measured <= 3, 'measured ' + measured + ' times for 200 cards');
  wr.close();
  // The whole open card reads as clickable-to-fold, so its content shows a
  // pointer cursor when open — no button to hunt for, no scroll back up.
  const thinkCss = require('fs').readFileSync(require('path').join(__dirname, '..', 'media', 'styles.css'), 'utf8');
  check('thinking: an open card marks its reasoning clickable to fold',
    /\.think-block\[open\]\s+\.think-content\s*\{[^}]*cursor:\s*pointer/.test(thinkCss));

  // 0.2.7: your own messages are copyable too. A long prompt is collapsed
  // behind a "Show N more lines" toggle, so copying must use the original
  // text rather than whatever happens to be visible.
  const wu = run([{
    type: 'restore',
    messages: [{ role: 'user', text: 'line one\n' + Array.from({ length: 30 }, (_, i) => 'line ' + (i + 2)).join('\n') }],
  }]);
  const userMsg = wu.document.querySelector('#messages .message.user');
  const userCopy = userMsg?.querySelector('.msg-copy-btn');
  check('a user message has a copy button', userCopy !== null);
  check('the long prompt really is collapsed (so visible text is not the whole thing)',
    userMsg?.querySelector('.msg-overflow')?.hidden === true);
  userCopy?.dispatchEvent(new wu.window.Event('click'));
  const userCopied = wu.sent.find(m => m.type === 'copy');
  check('copying a user message yields the WHOLE prompt, not just the visible part',
    userCopied && userCopied.text.includes('line one') && userCopied.text.includes('line 31'),
    JSON.stringify(userCopied && userCopied.text.slice(-30)));
  check('…and exactly what was typed, with no UI text mixed in',
    userCopied && !/Show \d+ more lines/.test(userCopied.text));
  wu.close();

  // Attachment badges are part of what the question was.
  const w2 = run([{
    type: 'restore',
    messages: [{ role: 'user', text: 'what does this do?', attachments: ['server.js'], images: 2 }],
  }]);
  const badges = [...w2.document.querySelectorAll('.msg-attach-badge')].map(b => b.textContent);
  check('a restored question keeps its attachment badge', badges.some(b => b.includes('server.js')), badges.join(','));
  check('a restored question keeps its image count', badges.some(b => b.includes('2 images')), badges.join(','));
  w2.close();

  // Long history is bounded, with the rest one click away.
  const long = [];
  for (let i = 0; i < 150; i++) long.push({ role: i % 2 ? 'assistant' : 'user', text: 'msg ' + i });
  const w3 = run([{ type: 'restore', messages: long }]);
  const shown = w3.document.querySelectorAll('#messages .message').length;
  check('a long history does not render every message up front', shown <= 60, String(shown));
  const moreBtn = w3.document.querySelector('.history-more-btn');
  check('…and offers the earlier ones explicitly', moreBtn !== null);
  moreBtn?.dispatchEvent(new w3.window.Event('click'));
  check('clicking it reveals the whole history',
    w3.document.querySelectorAll('#messages .message').length === 150,
    String(w3.document.querySelectorAll('#messages .message').length));
  const texts = [...w3.document.querySelectorAll('#messages .message')].map(m => m.textContent.trim());
  check('…in the original order, oldest first',
    texts[0].includes('msg 0') && texts[149].includes('msg 149'),
    texts[0] + ' … ' + texts[149]);
  w3.close();

  // 0.2.7: a reopened chat shows the work, not just the summary of it. Every
  // turn used to come back as bare prose — the activity rows and terminal
  // cards were webview-only and simply disappeared.
  const w4 = run([{
    type: 'restore',
    messages: [
      { role: 'user', text: 'add the retry' },
      {
        role: 'assistant',
        text: 'Added a retry with backoff.',
        cards: [
          { tool: 'read_file', args: { path: 'src/client.js' }, result: 'a\nb', full: { chars: 40000, lines: 912, filled: 800 } },
          { tool: 'apply_edit', args: { path: 'src/client.js' }, result: 'Applied to src/client.js' },
          { tool: 'run_command', args: { command: 'npm test' }, result: 'Exit code: 0\n42 passing' },
        ],
      },
    ],
  }]);
  const rows = [...w4.document.querySelectorAll('.activity-row')];
  check('a restored turn replays its tool activity', rows.length === 2, String(rows.length));
  check('…naming what was touched',
    rows.map(r => r.textContent).join(' ').includes('client.js'),
    rows.map(r => r.textContent).join(' '));
  check('…and reports the size of the real result, not of the excerpt kept',
    rows[0].textContent.includes('912'), rows[0].textContent);
  const term = w4.document.querySelector('.term-card');
  check('a restored turn replays its terminal card', term !== null);
  check('…with the command that was run', term?.querySelector('.term-in')?.textContent === 'npm test');
  check('…and how it ended', /exit 0/.test(term?.querySelector('.term-status')?.textContent || ''),
    term?.querySelector('.term-status')?.textContent);
  const article = w4.document.querySelector('#messages .message.assistant');
  check('the cards and the reply are one turn, not two',
    article?.querySelector('.activity-log, .activity-log-collapsed') !== null
    && (article?.textContent || '').includes('Added a retry with backoff.'));
  check('the reply reads BELOW the work it describes',
    (article?.textContent || '').indexOf('client.js') < (article?.textContent || '').indexOf('Added a retry'),
    article?.textContent);
  check('…and the whole reply is still copyable',
    (article?.dataset.rawMd || '').includes('Added a retry with backoff.'));
  check('a chat that replays its cards is not told they are missing',
    w4.document.querySelector('.restore-note') === null);
  w4.close();

  // Chats saved before card records existed must still say what is not there.
  const w5 = run([{ type: 'restore', messages: [{ role: 'assistant', text: 'done' }] }]);
  check('an older chat still explains the gap', w5.document.querySelector('.restore-note') !== null);
  w5.close();

  // 0.3.5: the cards the transcript draws from their own messages come back
  // too. They were drawn live and never saved, so a reopened chat had no diffs.
  const w6 = run([{
    type: 'restore',
    digest: '- decided to add a retry',
    messages: [
      { role: 'user', text: 'add the retry' },
      {
        role: 'assistant',
        text: 'Added it.',
        cards: [
          { kind: 'thinking', text: 'Consider backoff first.' },
          { tool: 'apply_edit', args: { path: 'src/client.js' }, result: 'Applied to src/client.js' },
          { kind: 'diff', path: 'src/client.js', status: 'applied', added: 1, removed: 1, lines: 20, hunks: '@@ -2,3 +2,3 @@\n a\n-b\n+B\n c' },
          { tool: 'run_command', args: { command: 'npm test' }, result: 'Exit code: 0\nok' },
          { kind: 'approval', command: 'npm test', status: 'approved' },
          { kind: 'diff', path: 'src/other.js', status: 'rejected', added: 2, removed: 0, lines: 3, hunks: '@@ -3,0 +4,2 @@\n+x\n+y' },
        ],
      },
      { role: 'user', text: 'audit it' },
      {
        role: 'assistant',
        text: 'One finding.',
        cards: [{ kind: 'audit', headline: '1 finding in 12 files', counts: { high: 1 }, deep: true,
          findings: [{ file: 'package.json', severity: 'high', id: 'install-script' }] }],
      },
      { role: 'user', text: 'keep going' },
      { role: 'assistant', text: '', error: 'The API key was rejected.', cards: [{ tool: 'read_file', args: { path: 'a.js' }, result: 'x' }] },
    ],
  }]);
  const d6 = w6.document;
  const diffCards = [...d6.querySelectorAll('.diff-card')];
  check('restore: a turn\'s diff cards come back', diffCards.length === 2, String(diffCards.length));
  check('restore: ...settled, with no buttons left to press',
    !d6.querySelector('.diff-card .diff-actions')
    && /Applied/.test(diffCards[0]?.querySelector('.diff-status')?.textContent || '')
    && /Rejected/.test(diffCards[1]?.querySelector('.diff-status')?.textContent || ''));
  const removedRow = diffCards[0]?.querySelector('.diff-removed');
  const addedRow = diffCards[0]?.querySelector('.diff-added');
  check('restore: ...showing the change at its real line numbers',
    removedRow?.querySelector('code')?.textContent === 'b' && removedRow?.querySelectorAll('.diff-ln')[0]?.textContent.trim() === '3'
    && addedRow?.querySelector('code')?.textContent === 'B' && addedRow?.querySelectorAll('.diff-ln')[1]?.textContent.trim() === '3',
    diffCards[0]?.innerHTML.slice(0, 400));
  // An applied diff keeps only its preview rows in the page; the whole diff,
  // with its "N unchanged lines" markers, is built when it is expanded.
  check('restore: an applied diff holds only its preview until expanded — no hidden full diff in the page',
    !diffCards[0]?.querySelector('.diff-skip') && diffCards[0]?.querySelectorAll('.diff-line').length <= 12);
  diffCards[0]?.querySelector('.diff-expand-btn')?.dispatchEvent(new w6.window.Event('click'));
  const skipped = [...(diffCards[0]?.querySelectorAll('.diff-skip') || [])].map(e => e.textContent.trim());
  check('restore: ...with the unchanged lines before and after counted, as a live card counts them',
    skipped.some(t => t.endsWith(' 1 unchanged line') || t === '1 unchanged line') && skipped.some(t => t.endsWith('16 unchanged lines')),
    JSON.stringify(skipped));
  check('restore: an applied diff keeps its preview and the toggle to the whole diff, a rejected one collapses',
    Boolean(diffCards[0]?.querySelector('.diff-expand-btn')) && !diffCards[1]?.querySelector('.diff-body'));
  diffCards[0]?.querySelector('.diff-expand-btn')?.dispatchEvent(new w6.window.Event('click'));
  check('restore: collapsing the diff again takes the full diff back out of the page',
    !diffCards[0]?.querySelector('.diff-skip') && diffCards[0]?.querySelector('.diff-body')?.classList.contains('preview'));
  const editRow = [...d6.querySelectorAll('.activity-row')].find(r => r.textContent.includes('client.js'));
  check('restore: a diff card sits under the tool that made it, as it did live',
    Boolean(editRow && diffCards[0]) && Boolean(editRow.compareDocumentPosition(diffCards[0]) & w6.window.Node.DOCUMENT_POSITION_FOLLOWING));
  const approvalCard = d6.querySelector('.command-card');
  check('restore: an approval card comes back with its answer and no buttons',
    Boolean(approvalCard) && /Approved/.test(approvalCard.querySelector('.command-status')?.textContent || '')
    && !approvalCard.querySelector('.command-actions') && approvalCard.querySelector('pre')?.textContent === 'npm test');
  const restoredThink = d6.querySelector('.think-block');
  check('restore: the reasoning comes back, settled rather than live',
    Boolean(restoredThink) && !restoredThink.classList.contains('think-live')
    && restoredThink.querySelector('.think-content')?.textContent === 'Consider backoff first.'
    && restoredThink.querySelector('.think-label')?.textContent === 'Thinking');
  const auditCard = d6.querySelector('.audit-card');
  check('restore: the audit card comes back inside the turn that answered it',
    Boolean(auditCard) && auditCard.closest('.message.assistant') !== null
    && /1 finding in 12 files/.test(auditCard.textContent) && auditCard.querySelectorAll('.audit-row').length === 1);
  check('restore: ...without claiming a deep audit is still running', !/Running a deep AI audit/.test(auditCard?.textContent || ''));
  const errors = [...d6.querySelectorAll('.message.error')];
  check('restore: a turn that failed says why, under the work it did',
    errors.length === 1 && /API key was rejected/.test(errors[0].textContent), String(errors.length));
  const notice = d6.querySelector('.compact-notice');
  check('restore: condensed history is marked where it was, with the summary Navy works from',
    Boolean(notice) && /Earlier messages were condensed/.test(notice.querySelector('summary')?.textContent || '')
    && /decided to add a retry/.test(notice.textContent));
  w6.close();

  const w7 = run([
    { type: 'restore', digest: '- old', messages: [{ role: 'user', text: 'q' }, { role: 'assistant', text: 'a' }] },
    { type: 'compactResult', ok: true, condensed: 3, summary: '- new' },
  ]);
  const compactNotices = [...w7.document.querySelectorAll('.compact-notice')];
  check('compact: its notice replaces the one a reopened chat drew, rather than stacking under it',
    compactNotices.length === 1 && /3 earlier messages/.test(compactNotices[0].textContent),
    compactNotices.map(n => n.textContent).join(' | '));
  w7.close();

  // 0.3.6: a remembered project can be taken off the list.
  const projectsMsg = (catalog) => ({ type: 'workspaceFolders', roots: ['/work/app'], current: '/work/app', catalog });
  const wp = run([projectsMsg([{ path: '/old/site', name: 'site' }, { path: '/old/tool', name: 'tool' }])]);
  const select = wp.document.querySelector('#projectSelect');
  const values = [...select.options].map(o => o.value);
  check('projects: with other projects listed, the picker offers to remove some',
    values[values.length - 1] === '__forget_projects__' && values[values.length - 2] === '__add_folder__'
    && /Remove projects from this list/.test(select.options[select.options.length - 1].textContent), JSON.stringify(values));
  select.value = '__forget_projects__';
  select.dispatchEvent(new wp.window.Event('change'));
  check('projects: choosing it asks the extension, and the picker goes back to the current project',
    wp.sent.some(m => m.type === 'forgetProjects') && select.value === '/work/app', select.value);
  // What a cancelled "+ Open project..." falls back to: remembered when the
  // picker is drawn, not only after a manual change - or it fell back to blank.
  check('projects: the picker remembers the current project as the one to go back to',
    select.dataset.lastValue === '/work/app', JSON.stringify(select.dataset.lastValue));
  wp.close();
  const wq = run([projectsMsg([])]);
  check('projects: with nothing else remembered, there is nothing to offer removing',
    ![...wq.document.querySelector('#projectSelect').options].some(o => o.value === '__forget_projects__'));
  wq.close();

  // 0.3.6: two deeper thinking levels, and the note when a model lacks one.
  const wThink = run([{ type: 'systemNotice', text: 'claude-opus-4-6 doesn\'t offer Extra high thinking, so Navy used High - the deepest it has.' }]);
  const thinkLevels = [...wThink.document.querySelector('#thinkingLevelSelect').options].map(o => o.value);
  check('thinking: the picker offers all five levels, deepest last',
    JSON.stringify(thinkLevels) === '["fast","medium","high","xhigh","max"]', JSON.stringify(thinkLevels));
  check('thinking: a note that a model lacks a level shows in the conversation',
    [...wThink.document.querySelectorAll('.system-notice')].some(n => /doesn't offer Extra high thinking/.test(n.textContent)));
  const thinkPick = wThink.document.querySelector('#thinkingLevelSelect');
  thinkPick.value = 'max';
  thinkPick.dispatchEvent(new wThink.window.Event('change'));
  check('thinking: choosing Max tells the extension', wThink.sent.some(m => m.type === 'setThinkingLevel' && m.level === 'max'));
  wThink.close();
}

// ── Syntax highlighting in code cards ───────────────────────────────────────
function highlightSuite() {
  console.log('\ncode cards: syntax highlighting:');

  const block = (lang, code) => {
    const w = createWebview();
    w.post({ type: 'restore', messages: [{ role: 'assistant', text: '```' + lang + '\n' + code + '\n```' }] });
    const el = w.document.querySelector('.code-block pre code');
    const out = { html: el ? el.innerHTML : '', text: el ? el.textContent : '', w };
    return out;
  };
  const kinds = (html) => new Set([...html.matchAll(/class="tok-(\w+)"/g)].map(m => m[1]));

  for (const [lang, code, expected] of [
    ['js', 'const x = 1; // note\nfunction hi(n) { return `hey ${n}`; }', ['keyword', 'comment', 'string', 'number', 'fn']],
    ['python', 'def add(a, b):  # sum\n    return a + b', ['keyword', 'comment', 'fn']],
    ['json', '{"name": "navy", "count": 3, "ok": true}', ['property', 'string', 'number', 'keyword']],
    ['css', '.btn { color: #fff; padding: 4px; }', ['keyword', 'property', 'number']],
    ['sql', "SELECT id FROM users WHERE n = 'bob' -- c", ['keyword', 'string', 'comment']],
    ['html', '<div class="a">hi</div>', ['keyword', 'property', 'string']],
  ]) {
    const b = block(lang, code);
    const got = kinds(b.html);
    check(`${lang}: highlighted (${expected.join(', ')})`,
      expected.every(k => got.has(k)), [...got].join(','));
    // The single most important property: Copy and Apply read textContent, so
    // adding spans must not alter the code by even one character.
    check(`${lang}: the code itself is byte-for-byte unchanged`, b.text === code,
      JSON.stringify(b.text));
    b.w.close();
  }

  // Highlighting inserts HTML, so it is a potential injection sink. Every
  // token and every gap between tokens must be escaped.
  const evil = block('js', 'const a = "<img src=x onerror=alert(1)>"; // </script><b>bold');
  check('highlighting never emits raw HTML from the code', !/<img|<b>|<\/script>/.test(evil.html));
  check('the only elements produced are token spans',
    [...evil.html.matchAll(/<\/?(\w+)/g)].every(m => m[1] === 'span'));
  check('the dangerous text still displays verbatim',
    evil.text.includes('<img src=x onerror=alert(1)>'));
  evil.w.close();

  // An unknown language must render exactly as before — a wrong guess would
  // mis-colour real code.
  const unknown = block('brainfuck', '+++[->+<]');
  check('an unrecognised language is left unhighlighted', !/tok-/.test(unknown.html));
  check('…and its text is intact', unknown.text === '+++[->+<]');
  unknown.w.close();

  // Perf guard: a very large paste is exactly when the panel can least afford
  // extra per-tick work.
  const big = block('js', 'const a = 1;\n'.repeat(2000));
  check('an oversized block skips highlighting rather than slowing the render',
    !/tok-/.test(big.html) && big.text.length > 20000);
  big.w.close();

  // A fenced block must NOT pick up the inline-code pill styling. `.message-bubble
  // code` matched both, and since `.code-block code` only reset padding and
  // background, the pill's border and radius survived — every code card rendered
  // as a bordered box inside a bordered box.
  {
    const w2 = createWebview();
    w2.post({ type: 'restore', messages: [{ role: 'assistant', text: 'Use `inline` here.\n\n```\nregex_extract.exe <in> <out>\n```' }] });
    const blockCode = w2.document.querySelector('.code-block pre code');
    const inlineCode = w2.document.querySelector('.message-bubble p code, .message-bubble > code');
    const PILL = '.message-bubble :not(pre) > code';
    check('a fenced block does not take the inline-code pill styling',
      blockCode !== null && !blockCode.matches(PILL));
    check('inline code still gets the pill', inlineCode !== null && inlineCode.matches(PILL));
    check('the card itself is the only bordered container',
      w2.document.querySelectorAll('.code-block').length === 1);
    w2.close();
  }

  // A tool call arriving mid-block used to split the bubble through the middle
  // of the fence: the sealed half held an opening ``` with no close and the
  // next half a closing ``` with no open, so NEITHER parsed and both rendered
  // as paragraphs — fences shown literally, indentation gone, and inline
  // markdown eating the code (re_match_alternation → re<em>match</em>alternation).
  {
    const w3 = createWebview();
    w3.post({ type: 'start' });
    w3.post({ type: 'chunk', text: '```c\nint depth = 0;\n' });
    w3.post({ type: 'toolCall', tool: 'read_file', args: { path: 'a.c' }, callId: 'c1' });
    w3.post({ type: 'toolResult', tool: 'read_file', result: 'ok', callId: 'c1' });
    w3.post({ type: 'chunk', text: 'return re_match_alternation(ctx);\n```' });
    w3.post({ type: 'done' });

    const card = w3.document.querySelector('.code-block');
    check('a tool call inside a code block does not split the fence', card !== null);
    const codeText = card?.querySelector('pre code')?.textContent || '';
    check('…the whole block survives, both halves together',
      codeText.includes('int depth = 0;') && codeText.includes('re_match_alternation'), codeText);
    const bubbleText = [...w3.document.querySelectorAll('.message-bubble')].map(b => b.textContent).join('');
    check('…no literal ``` fence is left in the prose', !bubbleText.includes('```'), bubbleText.slice(0, 80));
    check('…and underscores in identifiers are not italicised',
      !(card?.innerHTML || '').includes('<em>'), card?.innerHTML?.slice(0, 120));
    w3.close();
  }

  // End-to-end: the Copy button must still yield the original source.
  const w = createWebview();
  w.post({ type: 'restore', messages: [{ role: 'assistant', text: '```js\nconst k = "v"; // hi\n```' }] });
  w.document.querySelector('.copy-button')?.dispatchEvent(new w.window.Event('click'));
  const copied = w.sent.find(m => m.type === 'copy');
  check('Copy on a highlighted block still yields the original code',
    copied && copied.text === 'const k = "v"; // hi', JSON.stringify(copied && copied.text));
  w.close();
}

// ── Speech: read aloud and dictation ────────────────────────────────────────
function speechSuite() {
  console.log('\nspeech: read aloud and dictation:');

  // Read-aloud runs in here and has no fallback, so with no speech synthesis it
  // must not appear at all. Dictation runs in the user's BROWSER, so it is
  // offered regardless of what this renderer can do.
  {
    const w = createWebview();
    w.post({ type: 'restore', messages: [{ role: 'assistant', text: 'hello' }] });
    check('no speech support: no read-aloud button is offered',
      w.document.querySelector('.msg-speak-btn') === null);
    const mic = w.document.querySelector('#micButton');
    check('no speech support: the mic is still offered — it does not run in here',
      mic?.hidden === false);
    check('no speech support: …and says where it will happen before you click it',
      /browser/i.test(mic?.title || ''), mic?.title);
    w.close();
  }

  // Read aloud.
  {
    const w = createWebview({ speech: true });
    w.post({ type: 'restore', messages: [{ role: 'assistant', text: 'Use `npm test`.\n\n```js\nconst a = 1;\n```\n\nThen ship.' }] });
    const btn = w.document.querySelector('.msg-speak-btn');
    check('read aloud: the button appears when speech synthesis exists', btn !== null);

    btn.dispatchEvent(new w.window.Event('click'));
    const said = w.speech.spoken[0] || '';
    check('read aloud: the reply is spoken', w.speech.spoken.length === 1);
    check('read aloud: code blocks are summarised, not read character by character',
      said.includes('code block') && !said.includes('const a = 1'), said);
    check('read aloud: markdown punctuation is not pronounced',
      !said.includes('```') && !said.includes('`'), said);
    check('read aloud: the button becomes a stop control while speaking',
      btn.dataset.speaking === 'true');

    btn.dispatchEvent(new w.window.Event('click'));
    check('read aloud: pressing it again stops the reading', w.speech.cancelled > 0);
    check('read aloud: …and the button returns to its idle state',
      btn.dataset.speaking === 'false');

    // Finishing naturally must also reset it, or it sticks on ⏹ forever.
    btn.dispatchEvent(new w.window.Event('click'));
    w.speech.lastUtterance.onend?.();
    check('read aloud: finishing on its own resets the button', btn.dataset.speaking === 'false');
    w.close();
  }

  // 0.2.7: which voice. Nothing chose one before, so the platform's first —
  // Microsoft David, 1990s SAPI5 — read every reply. That is the "robotic".
  {
    const w = createWebview({ speech: true });
    w.post({ type: 'restore', messages: [{ role: 'assistant', text: 'Ready.' }] });
    w.document.querySelector('.msg-speak-btn').dispatchEvent(new w.window.Event('click'));
    const used = w.speech.lastUtterance?.voice;
    check('read aloud: a voice is chosen at all', Boolean(used), String(used));
    check('read aloud: …the natural one, not the platform default',
      /Natural/.test(used?.name || ''), used?.name);
    check('read aloud: …and the utterance follows it into that language',
      w.speech.lastUtterance?.lang === 'en-US', w.speech.lastUtterance?.lang);
    w.close();
  }

  // The right language beats the better voice: an excellent voice reading the
  // wrong language is unusable.
  {
    const w = createWebview({
      speech: true,
      voices: [
        { name: 'Microsoft Ava Online (Natural) - Japanese', lang: 'ja-JP', localService: false },
        { name: 'Microsoft Zira Desktop - English (United States)', lang: 'en-US', localService: true },
      ],
    });
    w.post({ type: 'restore', messages: [{ role: 'assistant', text: 'Ready.' }] });
    w.document.querySelector('.msg-speak-btn').dispatchEvent(new w.window.Event('click'));
    check('read aloud: language wins over voice quality',
      /Zira/.test(w.speech.lastUtterance?.voice?.name || ''), w.speech.lastUtterance?.voice?.name);
    w.close();
  }

  // A renderer with no voices at all must still speak, just without a choice.
  {
    const w = createWebview({ speech: true, voices: [] });
    w.post({ type: 'restore', messages: [{ role: 'assistant', text: 'Ready.' }] });
    w.document.querySelector('.msg-speak-btn').dispatchEvent(new w.window.Event('click'));
    check('read aloud: an empty voice list is not an error', w.speech.spoken[0] === 'Ready.');
    w.close();
  }

  // An explicit choice is never second-guessed, and the reading speed applies.
  {
    const w = createWebview({ speech: true });
    w.post({ type: 'settings', settings: { speechVoice: 'Microsoft Hazel - English (United Kingdom)', speechRate: 1.15 } });
    w.post({ type: 'restore', messages: [{ role: 'assistant', text: 'Ready.' }] });
    w.document.querySelector('.msg-speak-btn').dispatchEvent(new w.window.Event('click'));
    check('read aloud: a pinned voice is used even though it ranks lower',
      /Hazel/.test(w.speech.lastUtterance?.voice?.name || ''), w.speech.lastUtterance?.voice?.name);
    check('read aloud: the reading speed is applied', w.speech.lastUtterance?.rate === 1.15);
    const opts = [...w.document.querySelectorAll('#settingSpeechVoice option')].map(o => o.value);
    check('read aloud: the settings dropdown lists the voices this machine has',
      opts.includes('Microsoft Hazel - English (United Kingdom)') && opts[0] === '', opts.join('|'));
    check('read aloud: …with the automatic choice named, not just labelled',
      /Natural/.test(w.document.querySelector('#settingSpeechVoice option')?.textContent || ''),
      w.document.querySelector('#settingSpeechVoice option')?.textContent);
    w.close();
  }

  // A hand-edited settings.json must not be able to produce silence or noise.
  {
    const w = createWebview({ speech: true });
    w.post({ type: 'settings', settings: { speechRate: 9 } });
    w.post({ type: 'restore', messages: [{ role: 'assistant', text: 'Ready.' }] });
    w.document.querySelector('.msg-speak-btn').dispatchEvent(new w.window.Event('click'));
    check('read aloud: an absurd reading speed is clamped', w.speech.lastUtterance?.rate === 2);
    w.close();
  }

  // Long replies are read a sentence at a time: Chromium stops speaking after
  // about fifteen seconds of one utterance, so a whole essay used to be cut off
  // mid-word.
  {
    const w = createWebview({ speech: true });
    const long = Array.from({ length: 12 }, (_, i) => `This is sentence number ${i} of a fairly long reply.`).join(' ');
    w.post({ type: 'restore', messages: [{ role: 'assistant', text: long }] });
    const btn = w.document.querySelector('.msg-speak-btn');
    btn.dispatchEvent(new w.window.Event('click'));
    check('read aloud: a long reply is not handed over as one utterance',
      w.speech.spoken.length === 1 && w.speech.spoken[0].length <= 160,
      String(w.speech.spoken[0]?.length));
    // Drive it to the end the way the engine would.
    for (let i = 0; i < 40 && btn.dataset.speaking === 'true'; i++) w.speech.lastUtterance.onend?.();
    check('read aloud: …and every word of it is still read',
      w.speech.spoken.join(' ').includes('sentence number 11'), w.speech.spoken.join(' ').slice(-60));
    check('read aloud: …and the button returns to idle at the end',
      btn.dataset.speaking === 'false');
    w.close();
  }

  // A user message is readable too, and a cleared thread stops the audio.
  {
    const w = createWebview({ speech: true });
    w.post({ type: 'restore', messages: [{ role: 'user', text: 'read me back' }] });
    w.document.querySelector('.message.user .msg-speak-btn')?.dispatchEvent(new w.window.Event('click'));
    check('read aloud: your own message can be read back', w.speech.spoken[0] === 'read me back');
    w.post({ type: 'cleared' });
    check('read aloud: clearing the chat stops the reading', w.speech.cancelled > 0);
    w.close();
  }

  // ── Dictation ─────────────────────────────────────────────────────────────
  // Recognition happens in the user's BROWSER, so this file only drives the
  // button and renders what comes back. There is deliberately no
  // SpeechRecognition in here at all: in a VS Code webview it can only fail.
  {
    const w = createWebview();
    const mic = w.document.querySelector('#micButton');
    const input = w.document.querySelector('#prompt');
    input.value = 'Look at';

    mic.dispatchEvent(new w.window.Event('click'));
    check('dictation: the mic asks the extension to open the browser',
      w.sent.some(m => m.type === 'dictate'));
    check('dictation: …and never reaches for a recogniser in here',
      w.window.eval('typeof SpeechRecognitionCtor') === 'undefined');
    check('dictation: the mic shows as live while the session runs',
      mic.classList.contains('recording'));
    check('dictation: …and says the browser is opening',
      /browser/i.test(w.document.querySelector('#micStatus').textContent));

    // The pause control is gone for good: the browser's recogniser has no pause
    // of its own, and faking it by restarting the engine lost whatever was said
    // across the gap.
    check('dictation: there is no pause button at all',
      w.document.querySelector('#micPauseButton') === null);

    w.post({ type: 'dictationState', state: 'listening' });
    check('dictation: a connected page says where the listening is happening',
      /listening/i.test(w.document.querySelector('#micStatus').textContent));

    // Each post carries the whole transcript, so a later one supersedes the
    // earlier rather than appending to it.
    w.post({ type: 'dictationText', text: 'the retry', done: false });
    w.post({ type: 'dictationText', text: 'the retry helper', done: false });
    check('dictation: speech lands in the box after what was already typed',
      input.value === 'Look at the retry helper', input.value);
    check('dictation: nothing is sent to the model on its own', !w.sent.some(m => m.type === 'ask'));

    w.post({ type: 'dictationText', text: 'the retry helper', done: true });
    w.post({ type: 'dictationState', state: 'ended', reason: 'finished' });
    check('dictation: finishing leaves the transcript in the box',
      input.value === 'Look at the retry helper', input.value);
    check('dictation: …and returns the mic to idle', !mic.classList.contains('recording'));
    check('dictation: a clean finish says nothing',
      w.document.querySelector('#micStatus').textContent === '');
    w.close();
  }

  // Clicking the live mic cancels the browser session from this side.
  {
    const w = createWebview();
    const mic = w.document.querySelector('#micButton');
    mic.dispatchEvent(new w.window.Event('click'));
    mic.dispatchEvent(new w.window.Event('click'));
    check('dictation: clicking again cancels the session',
      w.sent.some(m => m.type === 'dictateStop'));
    check('dictation: …and the mic goes idle without waiting for the extension',
      !mic.classList.contains('recording'));
    w.close();
  }

  // A session that ends for a reason worth knowing about must say so.
  {
    const w = createWebview();
    w.document.querySelector('#micButton').dispatchEvent(new w.window.Event('click'));
    w.post({ type: 'dictationState', state: 'ended', reason: 'timeout' });
    check('dictation: a timed-out session is reported',
      /timed out/i.test(w.document.querySelector('#micStatus').textContent));
    w.close();
  }

  // A page that cannot reach the microphone has to say that, rather than
  // leaving the panel looking like it is still waiting for words.
  {
    const w = createWebview();
    w.document.querySelector('#micButton').dispatchEvent(new w.window.Event('click'));
    w.post({ type: 'dictationState', state: 'error' });
    check('dictation: a page denied the microphone says so',
      /microphone/i.test(w.document.querySelector('#micStatus').textContent),
      w.document.querySelector('#micStatus').textContent);
    w.close();
  }

  // VS Code destroys a hidden panel and rebuilds it, so this file can lose
  // every trace of a session the extension is still running.
  {
    const w = createWebview();
    const mic = w.document.querySelector('#micButton');
    w.post({ type: 'dictationText', text: 'pick up where it left off', done: false });
    check('dictation: a rebuilt panel adopts the session already running',
      w.document.querySelector('#prompt').value === 'pick up where it left off',
      w.document.querySelector('#prompt').value);
    check('dictation: …and the mic stops looking idle while the browser listens',
      mic.classList.contains('recording'));
    w.close();
  }

  // Sending ends dictation: leaving the microphone live would append the next
  // thing said to a box the user has just emptied.
  {
    const w = createWebview();
    w.document.querySelector('#micButton').dispatchEvent(new w.window.Event('click'));
    w.post({ type: 'dictationState', state: 'listening' });
    w.post({ type: 'dictationText', text: 'add the retry', done: false });
    w.document.querySelector('#chatForm').dispatchEvent(new w.window.Event('submit', { bubbles: true, cancelable: true }));
    check('dictation: sending stops the session', w.sent.some(m => m.type === 'dictateStop'));
    check('dictation: …and sends what was dictated',
      w.sent.find(m => m.type === 'ask')?.prompt === 'add the retry');
    w.close();
  }
}



// ── Diff cards ──────────────────────────────────────────────────────────────
function diffSuite() {
  console.log('\nedit cards:');

  let w = run([
    { type: 'start' },
    { type: 'pendingDiff', id: 'd1', path: '/proj/src/server.js', oldText: 'a\n', newText: 'b\n' },
  ]);
  w.document.querySelector('.diff-open-btn').dispatchEvent(new w.window.Event('click'));
  check('a diff card can open its file in the editor',
    w.sent.some(m => m.type === 'openDiffFile' && m.path === '/proj/src/server.js'));
  w.close();

  // Adding a card must not yank a reader who has deliberately scrolled up.
  w = createWebview();
  w.post({ type: 'start' });
  w.post({ type: 'chunk', text: 'some context' });
  w.window.eval('userScrolledUp = true;');
  w.post({ type: 'pendingDiff', id: 'd1', path: '/p/a.js', oldText: 'a\n', newText: 'b\n' });
  check('an incoming edit card respects a deliberate scroll position',
    w.window.eval('userScrolledUp') === true);
  w.close();

  // The approval queue is how a scrolled-past card is reached.
  w = run([
    { type: 'start' },
    { type: 'pendingDiff', id: 'd1', path: '/p/a.js', oldText: 'a\n', newText: 'b\n' },
    { type: 'pendingApprovals', approvals: [{ id: 'd1', path: '/p/a.js' }] },
  ]);
  const item = w.document.querySelector('.approval-item');
  check('the approval queue lists the pending edit', item !== null);
  let scrolled = false;
  const card = w.document.querySelector('.diff-card');
  card.scrollIntoView = () => { scrolled = true; };
  item?.dispatchEvent(new w.window.Event('click'));
  check('…and clicking it jumps to that card', scrolled);
  w.close();
}

// ── Screenshots in the chat ────────────────────────────────────────
// A playthrough's whole point is what the page looked like. The picture used
// to go to the model and nowhere else, so the chat showed a list of tool names.
function screenshotCardSuite() {
  console.log('\nscreenshots in the chat:');

  const shot = {
    type: 'toolImage', tool: 'browser_screenshot', callId: 'c1',
    file: 'C:/Users/x/.navy-coder/app-1234/screenshots/s.png',
    uri: 'vscode-webview://navy/shot.png',
    caption: '[Screenshot from browser_screenshot \u2014 the checkout page after submit]',
  };

  let w = run([
    { type: 'start' },
    { type: 'toolCall', tool: 'browser_screenshot', args: {}, callId: 'c1' },
    { type: 'toolResult', tool: 'browser_screenshot', result: '[Screenshot captured at 1280x800]', callId: 'c1' },
    shot,
    { type: 'chunk', text: 'The checkout page looks right.' },
    { type: 'done' },
  ]);
  const thumb = w.document.querySelector('.shot-thumb');
  check('the screenshot is shown in the chat, as a thumbnail', thumb !== null);
  check('...loading the file the extension saved, not base64 in the message',
    thumb?.getAttribute('src') === shot.uri, thumb?.getAttribute('src'));
  check('...captioned with what the tool saw, without the part addressed to the model',
    (w.document.querySelector('.shot-caption')?.textContent || '') === 'The checkout page after submit',
    w.document.querySelector('.shot-caption')?.textContent);
  check('...under the tool that took it, above the reply',
    /shot-card/.test(JSON.stringify(w.transcript())) && w.document.querySelector('.shot-card') !== null);

  // Click to enlarge, in the panel's own lightbox - the one a pasted image
  // opens in, so Escape, the backdrop and the close button already work.
  const box = w.document.querySelector('#imageLightbox');
  const openBtn = w.document.querySelector('#lightboxOpen');
  check('nothing is open until the thumbnail is clicked', box.classList.contains('hidden'));
  thumb.dispatchEvent(new w.window.Event('click'));
  check('clicking the thumbnail opens the full picture', !box.classList.contains('hidden'));
  check('...at full size, from the same file',
    w.document.querySelector('#lightboxImg')?.getAttribute('src') === shot.uri);

  // The editor's image viewer zooms and pans, which a card in a panel cannot.
  check('...offering the editor, which is where it can be zoomed', !openBtn.classList.contains('hidden'));
  openBtn.dispatchEvent(new w.window.Event('click', { bubbles: true }));
  check('the full picture can be opened in the editor',
    w.sent.some(m => m.type === 'openImage' && m.file === shot.file), JSON.stringify(w.sent));

  w.document.dispatchEvent(new w.window.KeyboardEvent('keydown', { key: 'Escape' }));
  check('Escape closes the full picture', box.classList.contains('hidden'));

  // A pasted image is not a file, so it is not offered to the editor.
  w.window.eval('openLightbox("data:image/png;base64,iVBOR")');
  check('a pasted image opens in the same lightbox, without that offer',
    !box.classList.contains('hidden') && openBtn.classList.contains('hidden'));
  w.document.querySelector('#lightboxBackdrop').dispatchEvent(new w.window.Event('click'));
  check('clicking away closes it', box.classList.contains('hidden'));
  w.close();

  // A reopened chat: the card is saved with the turn and redrawn from it.
  w = run([{
    type: 'restore',
    messages: [
      { role: 'user', text: 'check the checkout page' },
      { role: 'assistant', text: 'Looks right.', cards: [{ tool: 'browser_screenshot', args: {}, result: 'ok' }, { kind: 'image', ...shot }] },
    ],
  }]);
  check('a reopened chat shows the screenshot again',
    w.document.querySelector('.shot-thumb')?.getAttribute('src') === shot.uri);
  w.close();

  // Screenshots prune themselves, so an old chat will have gaps.
  w = run([{
    type: 'restore',
    messages: [{ role: 'assistant', text: 'Looked at it.', cards: [{ kind: 'image', tool: 'browser_screenshot', file: shot.file, missing: true }] }],
  }]);
  check('one that is no longer kept says so rather than showing a broken image',
    w.document.querySelector('.shot-thumb') === null
    && /no longer kept/.test(w.document.querySelector('.shot-missing')?.textContent || ''),
    w.document.querySelector('.shot-card')?.textContent);
  w.close();

  // A visual check draws the same card, and is named for what it is.
  w = run([{ type: 'start' }, { ...shot, tool: 'browser_visual_check', caption: '' }]);
  check('a visual check\'s picture is labelled as one',
    (w.document.querySelector('.shot-caption')?.textContent || '') === 'Visual check');
  w.close();

  // Captions are written for the model: they say what the picture is and then
  // what to do about it. Only the first part belongs under a thumbnail.
  w = run([{ type: 'start' }, {
    ...shot, tool: 'browser_visual_check',
    caption: '[Screenshot from browser_visual_check \u2014 this is a DIFF of "home" against its baseline, not a screenshot: the baseline is washed out to pale grey and every changed pixel is solid red. Judge whether the red areas are a regression.]',
  }]);
  check('a caption keeps what the picture is and drops the instructions to the model',
    (w.document.querySelector('.shot-caption')?.textContent || '')
      === 'This is a DIFF of "home" against its baseline, not a screenshot',
    w.document.querySelector('.shot-caption')?.textContent);
  w.close();
}

// ── Navy asking a question ──────────────────────────────────────
// The card a request that could mean two things ends up as: the readings, the
// one Navy would pick, and a box for the answer none of them covers.
function questionCardSuite() {
  console.log('\nquestion cards:');

  const question = {
    type: 'pendingQuestion', id: 'q1', question: 'Which login should I fix?',
    options: [
      { label: 'The web one', detail: 'src/web/login.js', recommended: true },
      { label: 'The CLI one', detail: 'src/cli/auth.js' },
    ],
  };

  let w = run([{ type: 'start' }, question]);
  const card = w.document.querySelector('.question-card');
  check('a question is drawn as a card in the conversation', card !== null);
  check('...with the question itself', /Which login should I fix\?/.test(card?.textContent || ''));
  const options = [...w.document.querySelectorAll('.question-option')];
  check('...one button per option', options.length === 2);
  check('...each with the detail that tells them apart',
    /src\/web\/login\.js/.test(options[0].textContent) && /src\/cli\/auth\.js/.test(options[1].textContent));
  check('...and the recommendation marked, so there is an obvious default',
    /Recommended/.test(options[0].textContent) && !/Recommended/.test(options[1].textContent));

  options[1].dispatchEvent(new w.window.Event('click'));
  check('clicking an option answers the question',
    w.sent.some(m => m.type === 'answerQuestion' && m.id === 'q1' && m.answer.label === 'The CLI one'), JSON.stringify(w.sent));
  check('...and the card settles on what was chosen',
    /You chose: The CLI one/.test(w.document.querySelector('.question-status')?.textContent || ''));
  check('...with the controls gone, so it cannot be answered twice',
    w.document.querySelector('.question-other') === null && options[0].disabled === true);
  options[0].dispatchEvent(new w.window.Event('click'));
  check('...and a late click sends nothing', w.sent.filter(m => m.type === 'answerQuestion').length === 1);
  w.close();

  // None of the above: the options are Navy's reading, not the person's.
  w = run([{ type: 'start' }, question]);
  const input = w.document.querySelector('.question-input');
  input.value = 'neither, the admin one';
  w.document.querySelector('.question-send').dispatchEvent(new w.window.Event('click'));
  check('an answer none of the options covers can be typed into the card',
    w.sent.some(m => m.type === 'answerQuestion' && m.answer.text === 'neither, the admin one'), JSON.stringify(w.sent));
  check('...and is shown as the answer', /You answered: neither, the admin one/.test(w.document.querySelector('.question-status')?.textContent || ''));
  w.close();

  w = run([{ type: 'start' }, question]);
  const box = w.document.querySelector('.question-input');
  box.value = 'the admin one';
  box.dispatchEvent(new w.window.KeyboardEvent('keydown', { key: 'Enter' }));
  check('Enter in that box sends it too', w.sent.some(m => m.type === 'answerQuestion' && m.answer.text === 'the admin one'));
  w.close();

  // An empty box must not answer with nothing.
  w = run([{ type: 'start' }, question]);
  w.document.querySelector('.question-send').dispatchEvent(new w.window.Event('click'));
  check('an empty box answers nothing', !w.sent.some(m => m.type === 'answerQuestion'));
  w.close();

  // Stop, or a closed panel: the extension says the question is over.
  w = run([{ type: 'start' }, question, { type: 'questionResolved', id: 'q1', answer: null }]);
  check('a cancelled question says so rather than sitting there looking live',
    /No answer/.test(w.document.querySelector('.question-status')?.textContent || ''),
    w.document.querySelector('.question-card')?.textContent);
  check('...and takes its controls with it', w.document.querySelector('.question-other') === null);
  w.close();

  // Answered from the composer: the extension settles the card and drops the
  // bubble the composer drew, so the answer appears in one place.
  w = createWebview();
  w.post({ type: 'start' });
  w.post(question);
  const article = w.document.createElement('article');
  article.className = 'message';
  article.dataset.queueId = 'q7';
  w.document.querySelector('#messages').appendChild(article);
  w.post({ type: 'answeredByTyping', id: 'q7' });
  check('a typed answer does not also leave a message bubble behind',
    w.document.querySelector('article[data-queue-id="q7"]') === null);
  w.post({ type: 'questionResolved', id: 'q1', answer: { text: 'the admin one' } });
  check('...it lands on the card instead',
    /You answered: the admin one/.test(w.document.querySelector('.question-status')?.textContent || ''));
  w.close();

  // A reopened chat: the question and its answer are part of what happened.
  w = run([{
    type: 'restore',
    messages: [
      { role: 'user', text: 'fix the login' },
      { role: 'assistant', text: 'Fixed it.', cards: [{ kind: 'question', status: 'answered', question: 'Which login?', options: [{ label: 'The web one' }, { label: 'The CLI one' }], answer: { label: 'The CLI one' } }] },
    ],
  }]);
  const restored = w.document.querySelector('.question-card');
  check('a reopened chat shows the question that was asked', /Which login\?/.test(restored?.textContent || ''));
  check('...and the answer that shaped what happened next',
    /You chose: The CLI one/.test(w.document.querySelector('.question-status')?.textContent || ''));
  check('...with no live controls on it', w.document.querySelector('.question-other') === null
    && [...w.document.querySelectorAll('.question-option')].every(b => b.disabled));
  w.close();
}

// ── Asking for what only the person has, several things at once ──────────
// A form: typed answers (a URL, a key), likely values one click away, choices
// that take several picks, and one Send for all of it.
function questionFormSuite() {
  console.log('\nquestion forms:');
  const click = (w, el) => el.dispatchEvent(new w.window.Event('click'));
  const typeInto = (w, el, text) => { el.value = text; el.dispatchEvent(new w.window.Event('input')); };

  // One fact only the person has: a box, not buttons.
  const single = {
    type: 'pendingQuestion', id: 'f1', question: 'Which URL is the app on?', options: [],
    questions: [{ question: 'Which URL is the app on?', input: { kind: 'url', placeholder: 'http://localhost:3000', suggestions: ['http://localhost:3000', 'http://localhost:5173'] } }],
  };
  let w = run([{ type: 'start' }, single]);
  const box = w.document.querySelector('.question-card .question-input');
  check('a question with no options is drawn as a box to type in', box !== null && box.type === 'url', box?.type);
  check('...with the example as its placeholder', box?.placeholder === 'http://localhost:3000');
  check('...and the question not repeated above its own box', w.document.querySelector('.question-item-label') === null);
  const send = w.document.querySelector('.question-send');
  check('...and Answer waits until there is something to send', send.disabled === true);
  const chips = [...w.document.querySelectorAll('.question-suggestion')];
  check('likely values are one click away', chips.length === 2 && chips[1].textContent === 'http://localhost:5173');
  click(w, chips[1]);
  check('...and a click fills the box rather than sending it', box.value === 'http://localhost:5173' && !w.sent.some(m => m.type === 'answerQuestion'));
  check('...which makes Answer ready', send.disabled === false);
  box.dispatchEvent(new w.window.KeyboardEvent('keydown', { key: 'Enter' }));
  const sent1 = w.sent.find(m => m.type === 'answerQuestion');
  check('Enter sends it, as the answer to that one question',
    sent1 && sent1.id === 'f1' && sent1.answer.answers[0].text === 'http://localhost:5173', JSON.stringify(w.sent));
  check('...and the card settles on it', /localhost:5173/.test(w.document.querySelector('.question-summary')?.textContent || '')
    && w.document.querySelector('.question-items') === null);
  w.close();

  // Several things at once: a secret, a multiple choice, an optional note.
  const form = {
    type: 'pendingQuestion', id: 'f2', question: 'To set up the deploy', options: [],
    questions: [
      { question: 'API key', input: { kind: 'secret' } },
      { question: 'Which environments?', options: [{ label: 'staging' }, { label: 'production' }, { label: 'preview' }], multiple: true },
      { question: 'Anything else?', input: { kind: 'long' }, optional: true },
    ],
  };
  w = run([{ type: 'start' }, form]);
  const items = [...w.document.querySelectorAll('.question-item')];
  check('several questions share one card', w.document.querySelectorAll('.question-card').length === 1 && items.length === 3);
  const secret = items[0].querySelector('.question-input');
  check('a secret is typed into a masked box', secret?.type === 'password');
  check('...that can be shown while typing', Boolean(items[0].querySelector('.question-reveal')));
  check('a long answer gets a multi-line box', items[2].querySelector('textarea.question-input') !== null);
  check('an optional question says so', /optional/i.test(items[2].querySelector('.question-item-label')?.textContent || ''));
  const sendAll = w.document.querySelector('.question-send');
  check('Send waits for every question that is not optional', sendAll.disabled === true);
  typeInto(w, secret, 'sk-test-1234567890');
  const envs = [...items[1].querySelectorAll('.question-option')];
  click(w, envs[0]);
  click(w, envs[2]);
  check('several choices can be picked', envs[0].classList.contains('selected') && envs[2].classList.contains('selected') && !envs[1].classList.contains('selected'));
  check('...and picking them does not send the card', !w.sent.some(m => m.type === 'answerQuestion'));
  check('...the optional one may stay blank', sendAll.disabled === false);
  click(w, sendAll);
  const sent2 = w.sent.find(m => m.type === 'answerQuestion');
  check('Send answers every question together, in order',
    sent2 && sent2.answer.answers.length === 3 && sent2.answer.answers[0].text === 'sk-test-1234567890'
    && JSON.stringify(sent2.answer.answers[1].labels) === '["staging","preview"]' && Object.keys(sent2.answer.answers[2]).length === 0,
    JSON.stringify(sent2));
  const summary = w.document.querySelector('.question-summary')?.textContent || '';
  check('the settled card never shows the secret, even before the extension confirms',
    !/sk-test/.test(w.document.querySelector('.question-card').textContent) && /••••••/.test(summary), summary);
  check('...and shows the rest of what was answered', /staging, preview/.test(summary) && /left blank/.test(summary));
  click(w, sendAll);
  check('...and cannot be sent twice', w.sent.filter(m => m.type === 'answerQuestion').length === 1);
  w.close();

  // A single choice among several questions waits for Send; Skip answers nothing.
  w = run([{ type: 'start' }, {
    type: 'pendingQuestion', id: 'f3', question: 'Two things', options: [],
    questions: [
      { question: 'Which DB?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] },
      { question: 'Port?', input: { kind: 'number' } },
    ],
  }]);
  const dbs = [...w.document.querySelectorAll('.question-option')];
  click(w, dbs[1]);
  check('in a form, a single choice waits for Send instead of answering on the click', !w.sent.some(m => m.type === 'answerQuestion'));
  const other = w.document.querySelectorAll('.question-item')[0].querySelector('.question-input');
  typeInto(w, other, 'MySQL');
  check('typing "something else" replaces the pick', !dbs[1].classList.contains('selected'));
  click(w, w.document.querySelector('.question-skip'));
  check('Skip answers nothing, so Navy decides for itself',
    w.sent.some(m => m.type === 'answerQuestion' && m.id === 'f3' && m.answer === null)
    && /No answer/.test(w.document.querySelector('.question-status')?.textContent || ''));
  w.close();

  // The extension's masked answer, and a reopened chat.
  w = run([{
    type: 'restore',
    messages: [
      { role: 'user', text: 'deploy it' },
      { role: 'assistant', text: 'Deployed.', cards: [{
        kind: 'question', status: 'answered', question: 'To set up the deploy', options: [],
        questions: form.questions, answer: { answers: [{ text: '••••••' }, { labels: ['staging'] }, {}] },
      }] },
    ],
  }]);
  const restored = w.document.querySelector('.question-card');
  check('a reopened chat shows the form and its answers, settled',
    /API key/.test(restored?.textContent || '') && /staging/.test(restored?.textContent || '')
    && restored.querySelector('.question-input') === null && restored.querySelector('.question-send') === null,
    restored?.textContent);
  w.close();
}

// ── /goal ─────────────────────────────────────────────────────────────
// The command goes to the extension, which owns the loop; the panel draws the
// goal bar from goalUpdate and each check, in the turn, from goalCheck.
function goalSuite() {
  console.log('\n/goal: command, goal bar and check cards:');
  const type = (w, text) => {
    const input = w.document.querySelector('#prompt');
    input.value = text;
    input.selectionStart = text.length;
    input.dispatchEvent(new w.window.Event('input'));
    return input;
  };
  const submit = (w) => w.document.querySelector('#chatForm')
    .dispatchEvent(new w.window.Event('submit', { bubbles: true, cancelable: true }));

  let w = createWebview();
  type(w, '/goal all tests pass --check "npm test"');
  submit(w);
  const sent = w.sent.find(m => m.type === 'runGoal');
  check('/goal goes to the extension with everything after it',
    sent && sent.arg === 'all tests pass --check "npm test"' && /^q\d+_/.test(sent.queueId || '')
    && !w.sent.some(m => m.type === 'ask'), JSON.stringify(w.sent));
  check('...drawing no message until the extension accepts it',
    w.document.querySelectorAll('.message.user').length === 0);
  check('...and the composer is cleared', w.document.querySelector('#prompt').value === '');
  w.close();

  w = createWebview();
  type(w, '/goal');
  submit(w);
  check('bare /goal still goes to the extension (it reports the goal)',
    w.sent.some(m => m.type === 'runGoal' && m.arg === ''));
  w.close();

  // What a message carries, a goal carries: "/goal fix this file" needs the
  // file, and an attachment belongs to the goal it was attached to.
  w = createWebview();
  w.document.querySelector('#includeContext').checked = false;
  type(w, '/goal tidy it');
  submit(w);
  const withCtx = w.sent.find(m => m.type === 'runGoal');
  check('/goal sends the Context checkbox, the model and the attachments like a message does',
    withCtx && withCtx.includeContext === false && 'model' in withCtx && Array.isArray(withCtx.attachedFiles)
    && Array.isArray(withCtx.images) && typeof withCtx.attachedText === 'string', JSON.stringify(withCtx));
  w.close();

  w = createWebview();
  type(w, '/go');
  const item = [...w.document.querySelectorAll('#slashDropdown .slash-item')].find(i => i.dataset.cmd === '/goal');
  check('/goal is in the command menu, with its own icon', Boolean(item) && Boolean(item.querySelector('use[href="#i-goal"]')));
  item?.dispatchEvent(new w.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  check('picking it seeds /goal and waits for the goal to be typed',
    w.document.querySelector('#prompt').value === '/goal ' && !w.sent.some(m => m.type === 'runGoal'));
  check('the goal icon is in the sprite', Boolean(w.document.querySelector('symbol#i-goal')));
  w.close();

  // The goal bar.
  w = createWebview();
  const bar = w.document.querySelector('#goalBar');
  check('no goal, no bar', bar && bar.hidden);
  w.post({ type: 'goalUpdate', goal: { text: 'All tests pass', check: 'npm test', status: 'active', label: 'Working', attempts: 2, lastReason: '`npm test` exited with code 1.\nmore detail' } });
  check('a goal shows the bar, with the goal', !bar.hidden && bar.querySelector('.goal-bar-text').textContent === 'All tests pass');
  check('...its state and how many checks it has had',
    bar.querySelector('.goal-bar-status').textContent === 'Working · 2 checks' && bar.dataset.status === 'active');
  check('...the check command on hover', /Verified by: npm test/.test(bar.querySelector('.goal-bar-text').title));
  check('...the first line of why the last check said what it said, all of it on hover',
    bar.querySelector('.goal-bar-reason').textContent === '`npm test` exited with code 1.'
    && /more detail/.test(bar.querySelector('.goal-bar-reason').title));
  check('...no Resume while it is being worked on', !bar.querySelector('.goal-bar-resume'));
  bar.querySelector('.goal-bar-clear').click();
  check('the clear button clears it', w.sent.some(m => m.type === 'goalAction' && m.action === 'clear'));

  w.post({ type: 'goalUpdate', goal: { text: 'All tests pass', status: 'paused', label: 'Paused', attempts: 3, lastReason: 'Stopped by you.' } });
  const resume = bar.querySelector('.goal-bar-resume');
  check('a paused goal offers Resume', Boolean(resume) && bar.dataset.status === 'paused');
  resume?.click();
  check('...which resumes it, with the Context checkbox', w.sent.some(m => m.type === 'goalAction' && m.action === 'resume' && m.includeContext === true));

  w.post({ type: 'goalUpdate', goal: { text: 'All tests pass', status: 'active', label: 'Working', attempts: 4, lastReason: '', budget: 2000000, runSpent: 1700000, spend: '1.7M / 2M tok' } });
  check('the bar shows what the goal has spent against its budget',
    bar.querySelector('.goal-bar-status').textContent === 'Working · 4 checks · 1.7M / 2M tok');
  check('...and warns as it nears the budget', bar.querySelector('.goal-bar-status').classList.contains('near-budget'));
  w.post({ type: 'goalUpdate', goal: { text: 'All tests pass', status: 'active', label: 'Working', attempts: 4, lastReason: '', budget: 0, runSpent: 9e6, spend: '9M tok' } });
  check('...an unbudgeted goal shows its spend, with nothing to warn about',
    /9M tok$/.test(bar.querySelector('.goal-bar-status').textContent) && !bar.querySelector('.goal-bar-status').classList.contains('near-budget'));

  w.post({ type: 'goalUpdate', goal: { text: 'All tests pass', status: 'met', label: 'Met', attempts: 1, lastReason: '' } });
  check('a met goal says so, in the singular, and can be dismissed',
    bar.querySelector('.goal-bar-status').textContent === 'Met · 1 check' && bar.querySelector('.goal-bar-clear').title === 'Dismiss'
    && !bar.querySelector('.goal-bar-reason'));
  // The verifier can be wrong: a met goal can be reopened, with a note.
  const reopen = bar.querySelector('.goal-bar-reopen');
  check('a met goal offers Reopen, and nothing to resume', Boolean(reopen) && !bar.querySelector('.goal-bar-resume'));
  const sentBefore = w.sent.length;
  reopen?.dispatchEvent(new w.window.Event('click'));
  const composer = w.document.querySelector('#prompt');
  check('Reopen starts the command in the composer for you to say what is wrong, and sends nothing yet',
    composer.value === '/goal reopen ' && w.sent.length === sentBefore, composer.value);
  composer.value = '';
  w.post({ type: 'goalUpdate', goal: { text: 'All tests pass', status: 'paused', label: 'Paused', attempts: 3, lastReason: '' } });
  check('a goal that is not met has no Reopen', !bar.querySelector('.goal-bar-reopen'));
  w.post({ type: 'goalUpdate', goal: null });
  check('no goal any more hides the bar', bar.hidden && bar.children.length === 0);
  w.close();

  // A check, inside the turn where it happened.
  w = run([
    { type: 'start' },
    { type: 'chunk', text: 'Done, a.txt is there.' },
    { type: 'goalCheck', attempt: 1, met: false, via: 'judge', reason: 'b.txt does not exist yet.' },
    { type: 'chunk', text: 'Creating b.txt now.' },
    { type: 'done' },
  ]);
  const card = w.document.querySelector('.goal-check');
  check('a check is drawn as a card inside the turn',
    Boolean(card) && Boolean(card.closest('.message')) && card.classList.contains('not-met'));
  check('...saying what it found and who decided',
    /Goal check 1: not met yet/.test(card?.textContent || '') && /by the verifier/.test(card?.textContent || '')
    && card.querySelector('.goal-check-reason').textContent === 'b.txt does not exist yet.');
  const bubbles = [...w.document.querySelectorAll('.message-bubble')];
  const before = bubbles.find(b => /a\.txt is there/.test(b.textContent));
  const after = bubbles.find(b => /Creating b\.txt/.test(b.textContent));
  const follows = (a, b) => Boolean(a && b) && Boolean(a.compareDocumentPosition(b) & w.window.Node.DOCUMENT_POSITION_FOLLOWING);
  check('...between the attempt it judged and the work that followed it',
    follows(before, card) && follows(card, after) && before !== after);
  w.close();

  w = run([
    { type: 'start' },
    { type: 'goalCheck', attempt: 4, met: true, via: 'check', reason: '`npm test` exited 0 after the last change.' },
    { type: 'goalCheck', attempt: 5, met: false, paused: true, via: 'judge', reason: 'Navy could not verify the goal.' },
    { type: 'done' },
  ]);
  // jsdom cannot lay out, so the rules that keep the panel inside its width are
  // pinned here: a long verdict on the goal bar's one-line reason once made the
  // grid column 11,000px wide and pushed the transcript and composer off-screen.
  const css = readSource('media', 'styles.css');
  const appRule = /\.app\s*\{([^}]*)\}/.exec(css)?.[1] || '';
  check('css: the app grid has one column that can never outgrow the panel',
    /grid-template-columns:\s*minmax\(0,\s*1fr\)/.test(appRule), appRule.trim());
  check('css: nothing on the goal bar can size the panel - its lines truncate',
    /\.goal-bar\s*>\s*\*\s*\{[^}]*min-width:\s*0/.test(css)
    && /\.goal-bar-reason\s*\{[^}]*text-overflow:\s*ellipsis/.test(css)
    && /\.goal-bar-text\s*\{[^}]*text-overflow:\s*ellipsis/.test(css));

  const [met, paused] = [...w.document.querySelectorAll('.goal-check')];
  check('a met check reads as met, decided by the command',
    met?.classList.contains('met') && /Goal check 4: met/.test(met.textContent) && /by the check command/.test(met.textContent));
  check('one that could not be verified says the goal paused',
    paused?.classList.contains('paused') && /could not be verified - goal paused/.test(paused.textContent));
  w.close();
}

// ── Specialist model list ─────────────────────────────────────────────
// A listing that failed (no key yet, server down) is asked for again, and says
// why - it used to stick as an empty list until the panel was reloaded.
function specialistListSuite() {
  console.log('\nspecialists: the model list retries and explains:');
  const w = createWebview();
  w.post({ type: 'settings', settings: { provider: 'openai', specialists: [{ category: 'vision', provider: 'openai', model: 'gpt-x' }] } });
  const asks = () => w.sent.filter(m => m.type === 'getSpecialistModels' && m.provider === 'openai').length;
  const first = asks();
  w.post({ type: 'specialistModels', provider: 'openai', models: [], error: 'HTTP 401: invalid API key' });
  const input = w.document.querySelector('.specialist-row .spec-model');
  check('a failed listing says why in the model box', /could not list models \(HTTP 401: invalid API key\)/.test(input?.getAttribute('placeholder') || ''),
    input?.getAttribute('placeholder'));
  const sel = w.document.querySelector('.specialist-row .spec-provider');
  sel.value = 'anthropic';
  sel.dispatchEvent(new w.window.Event('change'));
  sel.value = 'openai';
  sel.dispatchEvent(new w.window.Event('change'));
  check('...and is asked for again, not kept as an empty answer', first >= 1 && asks() === first + 1, `before=${first} after=${asks()}`);
  w.post({ type: 'specialistModels', provider: 'openai', models: ['gpt-x', 'gpt-y'] });
  sel.value = 'anthropic';
  sel.dispatchEvent(new w.window.Event('change'));
  sel.value = 'openai';
  sel.dispatchEvent(new w.window.Event('change'));
  check('a listing that worked is kept', asks() === first + 1, String(asks()));
  w.close();
}

// ── Background process card ───────────────────────────────────────────
// The dock above the composer shows a running process live, with its Stop.
// The card in the transcript is one line, its output folded away, so a
// long-lived dev server or watcher no longer buries the last reply.
function procCardSuite() {
  console.log('\nbackground process card: one line, the dock is the live control:');
  const w = run([
    { type: 'start' },
    { type: 'chunk', text: 'Started the watcher.' },
    { type: 'done' },
    { type: 'bgProcessOutput', id: 'tsc-watch', chunk: 'Watching for file changes.\n' },
  ]);
  const card = w.document.querySelector('.message-bg-process');
  const details = card?.querySelector('details.bg-proc-log-wrap');
  check('the PROC card folds its output away by default', Boolean(details) && !details.open);
  check('...the output is still there to open', /Watching for file changes/.test(details?.querySelector('.bg-process-output')?.textContent || ''));
  check('...its header still says it is running, with a Stop',
    /running/.test(card?.querySelector('.bg-task-status')?.textContent || '') && Boolean(card?.querySelector('.bg-proc-stop')));
  check('the dock shows the same process live, with its own Stop',
    [...w.document.querySelectorAll('#taskDock .task-dock-row')].some(r => /tsc-watch/.test(r.textContent) && r.querySelector('.task-dock-stop')));
  w.close();
}

// ── Goal scope check card ─────────────────────────────────────────────
function scopeCardSuite() {
  console.log('\ngoal scope check: the card says why and offers to allow:');
  const w = run([
    { type: 'start' },
    { type: 'pendingCommand', id: 'sc1', command: 'curl https://target.example.com/login', hosts: ['target.example.com'],
      reason: 'This /goal is about to reach target.example.com - outside this machine.' },
  ]);
  const card = w.document.querySelector('.command-card.scope-check');
  check('a scope check is drawn as its own kind of approval card', Boolean(card) && /Goal scope check/.test(card.textContent));
  check('...saying why it is asking', /outside this machine/.test(card?.querySelector('.scope-reason')?.textContent || ''));
  const labels = [...(card?.querySelectorAll('.command-actions button') || [])].map(b => b.textContent.trim());
  check('...with Once, Allow for this goal and Reject', labels.join('|') === 'Once|Allow for this goal|Reject', labels.join('|'));
  card.querySelector('.scope-allow').click();
  check('"Allow for this goal" approves it and asks to allow the hosts',
    w.sent.some(m => m.type === 'approveCommand' && m.id === 'sc1' && m.allowHosts === true));
  w.post({ type: 'pendingCommand', id: 'pc2', command: 'npm test' });
  const plain = w.document.querySelector('.command-card[data-command-id="pc2"]');
  check('an ordinary command card is unchanged', plain && !plain.classList.contains('scope-check') && !plain.querySelector('.scope-allow'));
  w.close();
}

// ── Folding a long turn ───────────────────────────────────────────────
// One reply of hundreds of steps used to keep every card on the page.
function foldSuite() {
  console.log('\nlong turn: earlier steps fold out of the page:');
  const steps = [{ type: 'start' }];
  // An approval still waiting, early in the turn: it must never fold away.
  steps.push({ type: 'pendingCommand', id: 'keep-me', command: 'npm run build' });
  for (let i = 1; i <= 90; i++) {
    steps.push({ type: 'chunk', text: `Step ${i} text.` });
    steps.push({ type: 'toolCall', tool: 'read_file', args: { path: `f${i}.js` }, callId: 'c' + i });
    steps.push({ type: 'toolResult', tool: 'read_file', result: 'ok', callId: 'c' + i });
  }
  steps.push({ type: 'stepProgress', step: 91 });
  const w = run(steps);
  const msg = w.document.querySelector('article.message.assistant');
  const pieces = () => [...msg.children].filter(c => !c.classList.contains('message-header') && !c.classList.contains('earlier-steps'));
  const holder = msg.querySelector(':scope > .earlier-steps');
  check('a long turn folds its earlier steps behind one button', Boolean(holder) && /^Show \d+ earlier steps of this turn$/.test(holder.textContent.trim()),
    holder?.textContent);
  check('...leaving only the latest steps on the page', pieces().length <= 45, String(pieces().length));
  check('...the newest step is still there', /Step 90 text/.test(msg.textContent) && !/Step 1 text\./.test(msg.textContent));
  check('...an approval still waiting is never folded away', Boolean(msg.querySelector('.command-card[data-command-id="keep-me"] .command-actions')));
  holder.querySelector('button').click();
  const text = msg.textContent;
  check('the button puts them all back, in order',
    !msg.querySelector('.earlier-steps') && /Step 1 text\./.test(text) && text.indexOf('Step 1 text.') < text.indexOf('Step 90 text.'));
  w.post({ type: 'stepProgress', step: 92 });
  check('...and a reply you opened is not folded again', !msg.querySelector('.earlier-steps'));
  w.close();

  // A turn that ends with its steps folded keeps its reply.
  const w2 = run(steps.concat([{ type: 'done' }]));
  check('a folded turn survives the end of the turn', Boolean(w2.document.querySelector('article.message.assistant .earlier-steps')));
  w2.close();
}

// ── Stop feedback ─────────────────────────────────────────────────────
function stopFeedbackSuite() {
  console.log('\nstop: the button answers at once:');
  const w = run([{ type: 'start' }]);
  const btn = w.document.querySelector('#sendButton');
  btn.click();
  check('pressing Stop sends stop', w.sent.some(m => m.type === 'stop'));
  check('...says it is stopping straight away', /Stopping/.test(w.document.querySelector('#statusText')?.textContent || ''));
  check('...and the button takes no second press while it does', btn.classList.contains('stopping'));
  w.post({ type: 'aborted' });
  check('once the turn ends the button is back to normal', !btn.classList.contains('stopping') && !btn.classList.contains('stop-mode'));
  w.close();
}

// ── Auto-compact note ─────────────────────────────────────────────────
function autoCompactNoteSuite() {
  console.log('\nauto-compact: the note in the turn:');
  let w = run([
    { type: 'start' },
    { type: 'chunk', text: 'Reading the files.' },
    { type: 'autoCompacted', steps: 3, before: 121400, after: 38250, summary: '## Findings\n- a.js exports parse()', mechanical: false },
    { type: 'chunk', text: 'Now fixing parse.' },
    { type: 'done' },
  ]);
  const note = w.document.querySelector('.compact-auto');
  check('a compaction is noted inside the turn where it happened',
    Boolean(note) && Boolean(note.closest('.message')) && note.tagName === 'DETAILS');
  check('...saying how many steps and roughly how many tokens',
    note?.querySelector('summary').textContent === 'Context auto-compacted — 3 earlier steps summarised (~121k → ~38.3k tokens)',
    note?.querySelector('summary').textContent);
  check('...with the summary the model now works from, folded away',
    note?.querySelector('.compact-notice-body').textContent === '## Findings\n- a.js exports parse()' && !note.open);
  const bubbles = [...w.document.querySelectorAll('.message-bubble')];
  const follows = (a, b) => Boolean(a && b) && Boolean(a.compareDocumentPosition(b) & w.window.Node.DOCUMENT_POSITION_FOLLOWING);
  check('...between the steps before it and after it',
    follows(bubbles.find(b => /Reading the files/.test(b.textContent)), note) && follows(note, bubbles.find(b => /Now fixing parse/.test(b.textContent))));
  w.close();
  w = run([{ type: 'start' }, { type: 'autoCompacted', steps: 1, before: 900, after: 400, summary: '- read a.js', mechanical: true }, { type: 'done' }]);
  check('a step-list fallback says the summary could not be written',
    /could not be written/.test(w.document.querySelector('.compact-auto .compact-notice-body')?.textContent || '')
    && /1 earlier step summarised \(~900 → ~400 tokens\)/.test(w.document.querySelector('.compact-auto summary')?.textContent || ''));
  w.close();
}

// ── Unfinished turns and seeded commands ──────────────────────────────
// /playthrough is shown as what was typed, a Continue says it continues, and
// a turn that ran out of steps says so when the chat is reopened.
function unfinishedTurnSuite() {
  console.log('\nunfinished turns and /playthrough:');

  let w = createWebview();
  const send = (text) => {
    const p = w.document.querySelector('#prompt');
    p.value = text;
    p.dispatchEvent(new w.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  };
  send('/playthrough localhost:3000 check the cart');
  const started = w.sent.find(m => m.type === 'runPlaythrough');
  check('/playthrough still starts a playthrough', Boolean(started) && started.url === 'localhost:3000 check the cart', JSON.stringify(w.sent));
  check('...drawing no message until the extension has accepted it',
    w.document.querySelectorAll('.message.user').length === 0);
  w.post({ type: 'seededPrompt', text: '/playthrough localhost:3000 check the cart', queueId: started?.queueId });
  const bubble = [...w.document.querySelectorAll('.message.user')].pop();
  check('...then the message the chat saves, as the reopened chat will show it',
    /\/playthrough localhost:3000 check the cart/.test(bubble?.textContent || ''), bubble && bubble.textContent);
  check('...with an id, so it can queue and be cancelled like any other prompt',
    Boolean(started?.queueId) && bubble?.dataset.queueId === started.queueId);
  w.close();

  // Continue carries on the unfinished turn, and says so - that is what gets
  // a seeded turn its brief back.
  w = run([{ type: 'start' }, { type: 'done' }, { type: 'errorContinue' }]);
  w.document.querySelector('.continue-btn')?.dispatchEvent(new w.window.Event('click'));
  check('...and so is Continue after a provider error',
    w.sent.some(m => m.type === 'ask' && m.continues === true), JSON.stringify(w.sent));
  w.close();

  // A reopened chat says how a turn with no reply ended.
  w = run([{ type: 'restore', messages: [
    { role: 'user', text: '/playthrough' },
    { role: 'assistant', text: 'Let me check the footer.', meta: { ended: 'cap', steps: 100 }, endedNote: 'This turn ran out of steps after 100 tool calls before it finished.', cards: [{ tool: 'browser_navigate', args: { url: 'http://x' }, result: 'ok' }] },
  ] }]);
  check('a reopened turn that ran out of steps says so under its cards - even one that wrote something',
    /ran out of steps after 100 tool calls before it finished/.test(w.document.querySelector('#messages').textContent));
  w.close();

  w = run([{ type: 'restore', messages: [
    { role: 'user', text: 'do it' },
    { role: 'assistant', text: '', meta: { ended: 'stopped' }, endedNote: 'This turn was stopped before it finished.', cards: [{ tool: 'read_file', args: { path: 'a' }, result: 'x' }] },
  ] }]);
  check('...and one that was stopped says that', /was stopped before it finished/.test(w.document.querySelector('#messages').textContent));
  w.close();

  // The wording is the extension's; the panel does not work it out itself.
  w = run([{ type: 'restore', messages: [
    { role: 'user', text: 'do it' },
    { role: 'assistant', text: '', meta: { ended: 'cap', steps: 3 }, cards: [{ tool: 'read_file', args: { path: 'a' }, result: 'x' }] },
  ] }]);
  check('...from the note the extension sends, not from the panel guessing at meta',
    !/ran out of steps/.test(w.document.querySelector('#messages').textContent));
  w.close();
}

// ── Custom slash commands ───────────────────────────────────────────────────
// The composer half: merging the files the extension found with the built-ins,
// and expanding a command that was typed out rather than picked from the menu.
function slashCommandSuite() {
  console.log('\ncustom slash commands (composer):');

  const CUSTOM = [
    { cmd: '/triage', label: 'Triage', icon: '🧪', desc: 'Triage the suite', hint: '[suite]',
      prompt: 'Run the integration suite for $ARGUMENTS and fix what fails.',
      origin: 'project', custom: true, removable: true, file: '/p/.navy/commands/triage.md' },
    { cmd: '/fix', label: 'Fix', icon: '🔧', desc: 'Our fix', prompt: 'Fix it OUR way.',
      origin: 'project', custom: true, removable: true, file: '/p/.navy/commands/fix.md' },
  ];
  // What a skill contributes to the same menu — a file to open, but no × (see
  // skillSlashCommands: a skill is a directory, and deleting only its SKILL.md
  // would orphan the rest).
  const SKILL_CMD = { cmd: '/pdf-tools', label: 'pdf-tools', icon: '📘', desc: 'Work with PDFs',
    prompt: 'Use the "pdf-tools" skill for this task. Call activate_skill with name "pdf-tools" '
      + 'to read its instructions, then follow them.\n\n$ARGUMENTS',
    origin: 'skill', custom: true,
    removable: false, file: '/p/.navy/skills/pdf-tools/SKILL.md' };

  const type = (w, text) => {
    const input = w.document.querySelector('#prompt');
    input.value = text;
    input.selectionStart = text.length;
    input.dispatchEvent(new w.window.Event('input'));
    return input;
  };

  // Menu.
  {
    const w = createWebview();
    w.post({ type: 'slashCommands', commands: CUSTOM });
    type(w, '/tri');
    const items = [...w.document.querySelectorAll('#slashDropdown .slash-item')];
    check('slash: a custom command appears in the "/" menu',
      items.some(i => i.dataset.cmd === '/triage'), items.map(i => i.dataset.cmd).join(','));
    check('slash: …labelled with where it came from',
      /project/.test(items.find(i => i.dataset.cmd === '/triage')?.textContent || ''));

    type(w, '/fix');
    const fix = [...w.document.querySelectorAll('#slashDropdown .slash-item')].filter(i => i.dataset.cmd === '/fix');
    check('slash: a custom command shadows the built-in of the same name, once', fix.length === 1);
    fix[0].dispatchEvent(new w.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    check('slash: picking it puts ITS prompt in the box',
      w.document.querySelector('#prompt').value === 'Fix it OUR way.',
      w.document.querySelector('#prompt').value);

    // /problems: the Problems panel, then the project's own checker, then fixes.
    type(w, '/problems');
    const problemsRow = [...w.document.querySelectorAll('#slashDropdown .slash-item')].find(i => i.dataset.cmd === '/problems');
    check('slash: /problems is offered', Boolean(problemsRow));
    problemsRow?.dispatchEvent(new w.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    const problemsPrompt = w.document.querySelector('#prompt').value;
    check('slash: /problems reads the whole Problems panel',
      /get_diagnostics with scope "workspace"/.test(problemsPrompt), problemsPrompt.slice(0, 120));
    check('slash: ...and runs the project\'s own checker, since the panel only covers analysed files',
      /run the project's own checker/.test(problemsPrompt) && /run_command/.test(problemsPrompt));

    // The built-in list must survive a reload of the custom one.
    w.post({ type: 'slashCommands', commands: [] });
    type(w, '/fix');
    check('slash: removing the custom command restores the built-in',
      /Find and fix all bugs/.test((() => {
        const el = w.document.querySelector('#slashDropdown .slash-item');
        el.dispatchEvent(new w.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        return w.document.querySelector('#prompt').value;
      })()), w.document.querySelector('#prompt').value);
    w.close();
  }

  // Discovery, and editing.
  {
    const w = createWebview();
    w.post({ type: 'slashCommands', commands: CUSTOM });
    type(w, '/');
    const rows = [...w.document.querySelectorAll('#slashDropdown .slash-item')];
    const add = rows[rows.length - 1];
    check('slash: the menu offers a way to write a new one', add.classList.contains('slash-item-new'));
    add.dispatchEvent(new w.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    check('slash: …which asks the extension to create it',
      w.sent.some(m => m.type === 'newSlashCommand'));

    type(w, '/tri');
    const triage = w.document.querySelector('#slashDropdown .slash-item');
    triage.dispatchEvent(new w.window.MouseEvent('mousedown', { bubbles: true, cancelable: true, altKey: true }));
    check('slash: alt-click opens the command\'s own file for editing',
      w.sent.some(m => m.type === 'openSlashCommand' && m.file === '/p/.navy/commands/triage.md'));
    check('slash: …and does not also run it',
      w.document.querySelector('#prompt').value.includes('/tri'),
      w.document.querySelector('#prompt').value);
    w.close();
  }

  // Removing one.
  {
    const w = createWebview();
    w.post({ type: 'slashCommands', commands: CUSTOM });
    type(w, '/');
    const rows = [...w.document.querySelectorAll('#slashDropdown .slash-item')];
    const custom = rows.find(r => r.dataset.cmd === '/triage');
    const builtIn = rows.find(r => r.dataset.cmd === '/review');
    check('slash: a custom command has a remove button',
      custom.querySelector('.slash-remove') !== null);
    check('slash: a built-in does not — there is no file to remove',
      builtIn.querySelector('.slash-remove') === null);
    check('slash: the remove button says which command it removes',
      /triage/.test(custom.querySelector('.slash-remove').getAttribute('aria-label') || ''),
      custom.querySelector('.slash-remove').getAttribute('aria-label'));

    const before = w.document.querySelector('#prompt').value;
    custom.querySelector('.slash-remove').dispatchEvent(
      new w.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    check('slash: clicking it asks the extension to remove that file',
      w.sent.some(m => m.type === 'deleteSlashCommand' && m.file === '/p/.navy/commands/triage.md'),
      JSON.stringify(w.sent.filter(m => m.type === 'deleteSlashCommand')));
    check('slash: …and does NOT also run the command it was removing',
      w.document.querySelector('#prompt').value === before,
      w.document.querySelector('#prompt').value);
    check('slash: …and closes the menu rather than leaving a dead row in it',
      w.document.querySelector('#slashDropdown').style.display === 'none');

    // The extension is the one that decides it happened; the menu follows.
    w.post({ type: 'slashCommands', commands: CUSTOM.filter(c => c.cmd !== '/triage') });
    type(w, '/tri');
    check('slash: once removed it is gone from the menu',
      w.document.querySelector('#slashDropdown').style.display === 'none'
      || ![...w.document.querySelectorAll('#slashDropdown .slash-item')].some(i => i.dataset.cmd === '/triage'));
    w.close();
  }

  // Skills share this menu but are directories, not single files.
  {
    const w = createWebview();
    w.post({ type: 'slashCommands', commands: [...CUSTOM, SKILL_CMD] });
    type(w, '/pdf');
    const row = w.document.querySelector('#slashDropdown .slash-item');
    check('skill: an installed skill appears in the "/" menu', row?.dataset.cmd === '/pdf-tools', row?.dataset.cmd);
    check('skill: …tagged as a skill, not as a command', /skill/.test(row.textContent), row.textContent);
    check('skill: …with no × — an × would delete SKILL.md and orphan the rest',
      row.querySelector('.slash-remove') === null);
    row.dispatchEvent(new w.window.MouseEvent('mousedown', { bubbles: true, cancelable: true, altKey: true }));
    check('skill: …but alt-click still opens its SKILL.md',
      w.sent.some(m => m.type === 'openSlashCommand' && m.file === '/p/.navy/skills/pdf-tools/SKILL.md'));
    w.close();
  }

  // Invoking a skill by name is the escape hatch for models that cannot pick
  // one from a description — the user picks instead.
  {
    const w = createWebview();
    w.post({ type: 'slashCommands', commands: [SKILL_CMD] });
    type(w, '/pdf-tools invoice.pdf');
    w.document.querySelector('#chatForm').dispatchEvent(new w.window.Event('submit', { bubbles: true, cancelable: true }));
    const asked = w.sent.find(m => m.type === 'ask');
    check('skill: invoking one by name tells the model to load it',
      /activate_skill/.test(asked?.prompt || '') && /pdf-tools/.test(asked?.prompt || ''), asked?.prompt);
    check('skill: …carrying whatever was typed after it',
      /invoice\.pdf/.test(asked?.prompt || ''), asked?.prompt);
    w.close();
  }

  // A hyphenated or namespaced name has to survive being typed. `\w*` stopped
  // at the hyphen, so the menu closed halfway through `/pr-review`.
  {
    const w = createWebview();
    w.post({ type: 'slashCommands', commands: [{ cmd: '/db:migrate', label: 'Migrate', icon: '🗄', desc: 'Run migrations', prompt: 'Run the migrations.', custom: true }] });
    type(w, '/pr-');
    check('slash: a hyphenated name keeps the menu open',
      w.document.querySelector('#slashDropdown')?.style.display === 'block');
    type(w, '/db:');
    check('slash: a namespaced one does too',
      [...w.document.querySelectorAll('#slashDropdown .slash-item')].some(i => i.dataset.cmd === '/db:migrate'));
    w.close();
  }

  // Typing the command out in full, with arguments.
  {
    const w = createWebview();
    w.post({ type: 'slashCommands', commands: CUSTOM });
    type(w, '/triage auth');
    w.document.querySelector('#chatForm').dispatchEvent(new w.window.Event('submit', { bubbles: true, cancelable: true }));
    const asked = w.sent.find(m => m.type === 'ask');
    check('slash: a typed command is expanded, not sent literally',
      asked?.prompt === 'Run the integration suite for auth and fix what fails.', asked?.prompt);
    check('slash: …and the transcript shows the same text that was sent',
      (w.document.querySelector('.message.user')?.textContent || '').includes('Run the integration suite for auth'));
    w.close();
  }

  // A template with no $ARGUMENTS must not swallow them.
  {
    const w = createWebview();
    type(w, '/search node 24 release notes');
    w.document.querySelector('#chatForm').dispatchEvent(new w.window.Event('submit', { bubbles: true, cancelable: true }));
    check('slash: arguments a template has nowhere to put are appended, not dropped',
      w.sent.find(m => m.type === 'ask')?.prompt === 'Search the web for: node 24 release notes',
      w.sent.find(m => m.type === 'ask')?.prompt);
    w.close();
  }

  // Everything that must NOT be expanded.
  {
    const w = createWebview();
    type(w, '/not-a-command do the thing');
    w.document.querySelector('#chatForm').dispatchEvent(new w.window.Event('submit', { bubbles: true, cancelable: true }));
    check('slash: an unknown command is left exactly as typed',
      w.sent.find(m => m.type === 'ask')?.prompt === '/not-a-command do the thing');
    w.close();

    const w2 = createWebview();
    type(w2, '/bg refactor the parser');
    w2.document.querySelector('#chatForm').dispatchEvent(new w2.window.Event('submit', { bubbles: true, cancelable: true }));
    check('slash: /bg still starts a background task rather than a turn',
      w2.sent.some(m => m.type === 'startBackgroundTask' && m.prompt === 'refactor the parser')
      && !w2.sent.some(m => m.type === 'ask'));
    w2.close();

    // /audit is a route, not a template — its empty prompt once let expansion
    // collapse it to '' so sendPrompt bailed on the blank and NOTHING was sent.
    // Typing it, with or without a trailing word, must reach the project scan.
    const w3 = createWebview();
    type(w3, '/audit');
    w3.document.querySelector('#chatForm').dispatchEvent(new w3.window.Event('submit', { bubbles: true, cancelable: true }));
    check('slash: typing /audit runs the project scan and is not swallowed',
      w3.sent.some(m => m.type === 'runProjectAudit') && !w3.sent.some(m => m.type === 'ask'),
      JSON.stringify(w3.sent.map(m => m.type)));
    check('slash: plain /audit is the fast scan (deep flag is falsy)',
      w3.sent.find(m => m.type === 'runProjectAudit') && !w3.sent.find(m => m.type === 'runProjectAudit').deep);
    w3.close();

    const w4 = createWebview();
    type(w4, '/audit src');
    w4.document.querySelector('#chatForm').dispatchEvent(new w4.window.Event('submit', { bubbles: true, cancelable: true }));
    check('slash: /audit with a trailing argument still routes to the scan',
      w4.sent.some(m => m.type === 'runProjectAudit') && !w4.sent.some(m => m.type === 'ask'));
    w4.close();

    // /audit deep opts into the agentic AI audit — same route, deep flag set.
    const wDeep = createWebview();
    type(wDeep, '/audit deep');
    wDeep.document.querySelector('#chatForm').dispatchEvent(new wDeep.window.Event('submit', { bubbles: true, cancelable: true }));
    check('slash: /audit deep routes to the scan with the deep flag set',
      wDeep.sent.some(m => m.type === 'runProjectAudit' && m.deep === true) && !wDeep.sent.some(m => m.type === 'ask'),
      JSON.stringify(wDeep.sent));
    wDeep.close();

    // Picking /audit from the menu — a no-argument action — fires the scan at
    // once, like /pr-review, and leaves no stray '/audit' text in the box.
    const w5 = createWebview();
    type(w5, '/aud');
    const auditItem = [...w5.document.querySelectorAll('#slashDropdown .slash-item')].find(i => i.dataset.cmd === '/audit');
    check('slash: /audit appears in the menu', Boolean(auditItem));
    auditItem.dispatchEvent(new w5.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    check('slash: picking /audit from the menu runs the scan immediately',
      w5.sent.some(m => m.type === 'runProjectAudit'));
    check('slash: picking /audit leaves no leftover command text in the box',
      w5.document.querySelector('#prompt').value === '');
    w5.close();

    // /playthrough is a route that TAKES a URL argument — it must reach the
    // browser-QA turn with the URL, and must NOT fire with an empty argument
    // (which would launch a browser at nothing).
    const wPlay = createWebview();
    type(wPlay, '/playthrough http://localhost:3000');
    wPlay.document.querySelector('#chatForm').dispatchEvent(new wPlay.window.Event('submit', { bubbles: true, cancelable: true }));
    check('slash: /playthrough <url> routes to the playthrough with the URL',
      wPlay.sent.some(m => m.type === 'runPlaythrough' && m.url === 'http://localhost:3000')
      && !wPlay.sent.some(m => m.type === 'ask'),
      JSON.stringify(wPlay.sent.map(m => m.type)));
    wPlay.close();

    // Bare /playthrough (no URL) routes to the playthrough with an empty url —
    // the extension then discovers and serves the LOCAL project.
    const wPlayEmpty = createWebview();
    type(wPlayEmpty, '/playthrough');
    wPlayEmpty.document.querySelector('#chatForm').dispatchEvent(new wPlayEmpty.window.Event('submit', { bubbles: true, cancelable: true }));
    check('slash: bare /playthrough routes to the local-project playthrough (empty url)',
      wPlayEmpty.sent.some(m => m.type === 'runPlaythrough' && (m.url === '' || m.url == null))
      && !wPlayEmpty.sent.some(m => m.type === 'ask'));
    wPlayEmpty.close();

    // Picking /playthrough from the menu seeds the sentinel and waits for a URL,
    // rather than firing immediately the way the no-argument /audit does.
    const wPlayMenu = createWebview();
    type(wPlayMenu, '/playt');
    const playItem = [...wPlayMenu.document.querySelectorAll('#slashDropdown .slash-item')].find(i => i.dataset.cmd === '/playthrough');
    check('slash: /playthrough appears in the menu', Boolean(playItem));
    playItem.dispatchEvent(new wPlayMenu.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    check('slash: picking /playthrough seeds the sentinel and does not fire yet',
      wPlayMenu.document.querySelector('#prompt').value === '/playthrough '
      && !wPlayMenu.sent.some(m => m.type === 'runPlaythrough'));
    wPlayMenu.close();
  }

  // ── Live transcript trimming ──────────────────────────────────────────────
  // A restored chat only renders its last 60 turns, but a chat that grew that
  // long while you sat in it kept every turn in the DOM — and scrollToBottom()
  // runs a layout pass over all of it on every streaming chunk, which is why a
  // long session got slower and slower until the window was reloaded.
  {
    const w = createWebview();
    for (let i = 0; i < 95; i++) {
      w.post({ type: 'start', model: 'test' });
      w.post({ type: 'chunk', text: 'reply number ' + i });
      w.post({ type: 'done' });
    }
    const live = () => w.document.querySelectorAll('article.message').length;
    check('a long live session does not keep every turn in the DOM',
      live() <= 80, 'live articles=' + live());
    const btn = w.document.querySelector('.history-more-btn');
    check('…and the older turns are offered behind a Show-earlier button', Boolean(btn));
    check('…which says how many it is holding',
      /Show \d+ earlier message/.test(btn ? btn.textContent : ''), btn && btn.textContent);
    // Nothing is destroyed: clicking brings every turn back, in order.
    const before = live();
    btn.dispatchEvent(new w.window.MouseEvent('click', { bubbles: true }));
    check('clicking it restores every archived turn', live() === 95, 'after=' + live() + ' before=' + before);
    const texts = [...w.document.querySelectorAll('article.message')].map(a => a.textContent);
    check('…in their original order',
      texts[0].includes('reply number 0') && texts[94].includes('reply number 94'));
    check('…and the button is gone once they are back',
      w.document.querySelector('.history-more-btn') === null);
    w.close();
  }

  // ── The slash menu has to stay usable as commands accumulate ──────────────
  // It opens UPWARDS from the composer, so an unbounded list runs off the top of
  // the panel and the commands at the far end become unreachable. And a long
  // description used to widen the row rather than ellipsize, because a flex item
  // will not shrink below its own text without min-width:0.
  {
    const css = readSource('media', 'styles.css');
    const block = (sel) => {
      const i = css.indexOf(sel + ' {');
      return i === -1 ? '' : css.slice(i, css.indexOf('}', i));
    };
    const dd = block('.slash-dropdown');
    check('css: the slash menu is capped in height', /max-height:/.test(dd), dd.slice(0, 120));
    check('css: …and scrolls past the cap instead of overflowing the panel',
      /overflow-y:\s*auto/.test(dd), dd.slice(0, 200));
    check('css: …but never widens horizontally', /overflow-x:\s*hidden/.test(dd));
    const desc = block('.slash-desc');
    check('css: a long description truncates rather than stretching the row',
      /text-overflow:\s*ellipsis/.test(desc) && /min-width:\s*0/.test(desc), desc.slice(0, 200));
  }

  // Truncated text still has to be recoverable, and the built-in descriptions
  // have to stay short enough to read at a glance — /playthrough's had grown to
  // twice the length of every other row.
  {
    const w = createWebview();
    type(w, '/');
    const descs = [...w.document.querySelectorAll('#slashDropdown .slash-desc')];
    check('every menu row carries its full description as a tooltip',
      descs.length > 0 && descs.every(d => (d.getAttribute('title') || '') === d.textContent),
      'rows=' + descs.length);
    const longest = descs.map(d => d.textContent.length).sort((a, b) => b - a)[0];
    check('no built-in description is long enough to blow out the row',
      longest <= 70, 'longest=' + longest);
    w.close();
  }

  // ── The Compact button ────────────────────────────────────────────────────
  {
    const w = createWebview();
    const btn = w.document.querySelector('#compactButton');
    check('compact: the button sits in the context row', Boolean(btn) && btn.closest('.context-row') !== null);
    btn.dispatchEvent(new w.window.MouseEvent('click', { bubbles: true }));
    check('compact: clicking asks the extension to compact', w.sent.some(m => m.type === 'compactContext'));
    check('compact: ...and the button is disabled and says so while it works',
      btn.disabled === true && /Compacting/.test(btn.textContent));
    const sentBefore = w.sent.filter(m => m.type === 'compactContext').length;
    btn.dispatchEvent(new w.window.MouseEvent('click', { bubbles: true }));
    check('compact: a second click while it works does not compact twice',
      w.sent.filter(m => m.type === 'compactContext').length === sentBefore);

    // Success: the extension redraws from what was kept, then the notice lands
    // above it with the summary Navy will carry forward.
    w.post({ type: 'restore', messages: [
      { role: 'user', text: 'kept question' }, { role: 'assistant', text: 'kept answer' },
    ] });
    w.post({ type: 'compactResult', ok: true, condensed: 6, kept: 2, summary: '- Decided the retry design' });
    const notice = w.document.querySelector('.compact-notice');
    check('compact: success leaves a notice saying how much was condensed',
      Boolean(notice) && /6 earlier messages condensed/.test(notice.textContent), notice && notice.textContent);
    check('compact: ...showing the summary Navy will carry forward', Boolean(notice) && /retry design/.test(notice.textContent));
    const first = w.document.querySelector('#messages article.message');
    check('compact: ...placed where the condensed turns were, above what was kept',
      Boolean(notice && first) && Boolean(notice.compareDocumentPosition(first) & w.window.Node.DOCUMENT_POSITION_FOLLOWING));
    check('compact: the button comes back once it is done', btn.disabled === false && btn.textContent === 'Compact');

    // A refusal says why, and frees the button.
    btn.dispatchEvent(new w.window.MouseEvent('click', { bubbles: true }));
    w.post({ type: 'compactResult', ok: false, reason: 'Nothing to compact yet — the conversation is still short.' });
    check('compact: a refusal says why', /Nothing to compact yet/.test(w.document.body.textContent));
    check('compact: ...and re-enables the button', btn.disabled === false);

    // A turn in flight disables it.
    w.post({ type: 'start', model: 'test' });
    check('compact: disabled while a turn is running', btn.disabled === true);
    w.post({ type: 'done' });
    check('compact: ...and enabled again after it', btn.disabled === false);

    // The estimate is labelled as one.
    w.post({ type: 'contextUsage', used: 12000, max: 32000, estimated: true });
    const bar = w.document.querySelector('#contextBar');
    check('compact: an estimated context figure says it is an estimate',
      /estimated/.test(bar.getAttribute('aria-valuetext') || ''), bar.getAttribute('aria-valuetext'));
    w.close();
  }

  // A result for a chat that is not on screen must still free the button - it
  // belongs to the panel - but must not draw a notice in the wrong chat.
  {
    const w = createWebview();
    const btn = w.document.querySelector('#compactButton');
    w.post({ type: 'restore', messages: [{ role: 'user', text: 'this chat' }] });
    btn.dispatchEvent(new w.window.MouseEvent('click', { bubbles: true }));
    w.post({ type: 'compactResult', ok: true, condensed: 3, summary: 'x', forSession: 'some-other-chat', sessionId: 'some-other-chat' });
    check('compact: a result for another chat still frees the button',
      btn.disabled === false && btn.textContent === 'Compact');
    check('compact: ...but draws no notice in the chat on screen', w.document.querySelector('.compact-notice') === null);
    w.close();
  }

  // Export is built by the extension from the saved chat, so both entry points
  // just ask for it. The command's own copy used to look for class names the
  // transcript never had and dropped every speaker label.
  {
    const w = createWebview();
    w.document.querySelector('#exportButton').dispatchEvent(new w.window.MouseEvent('click', { bubbles: true }));
    w.post({ type: 'requestExport' });
    check('export: the toolbar button and the command both ask the extension to build the export',
      w.sent.filter(m => m.type === 'exportConversation').length === 2);
    // A cancelled Compact confirmation frees the button and adds nothing.
    const btn = w.document.querySelector('#compactButton');
    btn.dispatchEvent(new w.window.MouseEvent('click', { bubbles: true }));
    const noticesBefore = w.document.querySelectorAll('.system-notice').length;
    w.post({ type: 'compactResult', ok: false, cancelled: true });
    check('compact: cancelling the confirmation frees the button', btn.disabled === false && btn.textContent === 'Compact');
    check('compact: ...and adds nothing to the chat',
      w.document.querySelectorAll('.system-notice').length === noticesBefore && !w.document.querySelector('.compact-notice'));
    w.close();
  }

  // A command name comes from a file on disk, so its text reaches the menu's
  // innerHTML from outside this file for the first time.
  {
    const w = createWebview();
    w.post({ type: 'slashCommands', commands: [
      { cmd: '/evil', label: '<img src=x onerror=alert(1)>', icon: '💀', desc: '<script>bad()</script>', prompt: 'p', custom: true },
    ] });
    type(w, '/ev');
    const row = w.document.querySelector('#slashDropdown .slash-item');
    check('slash: a command\'s text is escaped, never parsed as markup',
      row.querySelector('img') === null && row.querySelector('script') === null
      && row.textContent.includes('<img src=x'), row.innerHTML.slice(0, 120));
    w.close();
  }

  // Junk from the extension must not take the menu down with it.
  {
    const w = createWebview();
    w.post({ type: 'slashCommands', commands: [null, { cmd: 'nope' }, { cmd: '/ok', prompt: 'fine' }, 'string'] });
    type(w, '/ok');
    check('slash: malformed entries are ignored, the good one still works',
      [...w.document.querySelectorAll('#slashDropdown .slash-item')].some(i => i.dataset.cmd === '/ok'));
    w.close();
  }
}

// ── Theme tokens ────────────────────────────────────────────────────────────
// The stylesheet used to write accent tints as literal `rgba(88, 166, 255, α)`
// — the *fallback* value of --gold — at eighteen different alphas. That froze
// the dark-theme blue into every wash, so on a light theme the fills disagreed
// with the accent they were tinting. They are now mixed from the token.
//
// This suite exists because that decays silently: nothing breaks, no test
// fails, the panel just looks wrong on a theme the author wasn't using.
function themeTokenSuite() {
  console.log('\ncss: tints follow the theme instead of freezing one:');

  const css = readSource('media', 'styles.css');

  // The :root block declares the palette; everything after it must consume it.
  const rootEnd = css.indexOf('\n}\n');
  const root = css.slice(0, rootEnd);
  const rules = css.slice(rootEnd);

  // Matches a CSS comment. Built with RegExp rather than a literal so the
  // escaping survives being written by tooling.
  const commentPattern = new RegExp('\\/\\*[\\s\\S]*?\\*\\/', 'g');
  // Literal colours that are tints of a token we already have. Neutral overlays
  // (black/white scrims) are exempt — they sit over user images or over the
  // lightbox scrim, where no theme token can predict the ground.
  const themed = [
    [/rgba\(\s*88,\s*166,\s*255/g, 'accent #58a6ff'],
    [/rgba\(\s*56,\s*139,\s*253/g, 'blue #388bfd'],
    [/rgba\(\s*248,\s*81,\s*73/g, 'red #f85149'],
    [/rgba\(\s*244,\s*112,\s*103/g, 'red #f47067'],
    [/rgba\(\s*210,\s*153,\s*34/g, 'amber #d29922'],
    [/rgba\(\s*63,\s*185,\s*80/g, 'green #3fb950'],
  ];
  for (const [re, label] of themed) {
    const hits = rules.match(re) || [];
    check(`no literal ${label} outside :root`, hits.length === 0,
      hits.length ? `${hits.length} occurrence(s) — use the matching token` : '');
  }

  // Every token the rules reference must actually be declared, or it silently
  // resolves to nothing and the property is dropped.
  const declared = new Set([...root.matchAll(/^\s*(--[a-z0-9-]+):/gm)].map(m => m[1]));
  const used = new Set([...rules.matchAll(/var\((--[a-z0-9-]+)/g)].map(m => m[1]));
  const undeclared = [...used].filter(v => !declared.has(v) && !v.startsWith('--vscode-'));
  check('every var() used in a rule is declared in :root',
    undeclared.length === 0, undeclared.join(', '));

  // The reverse: a token nothing uses is dead weight in every parse.
  const unused = [...declared].filter(v => !used.has(v) && !root.includes(`var(${v})`));
  check('no orphaned tokens in :root', unused.length === 0, unused.join(', '));

  // The tints are built with color-mix(), which needs Chromium 111. Nothing in
  // the stylesheet can enforce that, and the failure mode is silent: on an
  // engine without it every tinted background resolves to nothing and the panel
  // renders flat. `browserslist` is what the CSS compat linter reads, so tying
  // the two together here means lowering the target trips a test rather than
  // shipping a panel that looks broken on the oldest supported VS Code.
  const pkg = require('../package.json');
  const usesColorMix = /color-mix\(/.test(css);
  const floor = (pkg.browserslist || []).map(q => /chrome\s*>=\s*(\d+)/i.exec(q)).find(Boolean);
  check('a browser target is declared for the CSS compat linter',
    !usesColorMix || !!floor, 'add "browserslist": ["chrome >= N"] to package.json');
  check('the declared target supports color-mix (Chromium 111+)',
    !usesColorMix || (floor && Number(floor[1]) >= 111),
    floor ? `declared chrome >= ${floor[1]}` : '');

  // --muted on --bg is 5.05:1, which clears WCAG AA for body text. Dimming it
  // further with opacity does not: nine rules did, and the worst of them
  // (.diff-ln, at 0.45) landed on 2.01:1 — under half the 4.5:1 requirement,
  // on 10px text, where the large-text allowance does not apply either.
  // De-emphasis below --muted has to come from size or weight, not from
  // transparency, because transparency spends contrast that is not there.
  const dimmed = [];
  for (const m of rules.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sel = m[1].trim().split('\n').pop().trim();
    // :disabled is exempt: WCAG 1.4.3 excludes inactive user interface
    // components from the contrast requirement, and dimming is how a disabled
    // control says it is unavailable. This rule is about text meant to be read.
    if (sel.includes(':disabled')) continue;
    if (/(?<!-)color:\s*var\(--muted\)/.test(m[2]) && /opacity:\s*0\.\d+/.test(m[2])) dimmed.push(sel);
  }
  check('no --muted text is further dimmed by opacity', dimmed.length === 0, dimmed.join(', '));


  // Twelve font sizes, four of them fractional (10.5 / 11.5 / 12.5 / 13.5px),
  // which renders blurry at 100% zoom on a non-HiDPI display because half a
  // device pixel cannot be drawn. Rounded to whole pixels on a scale of eight.
  const sizes = [...new Set([...rules.matchAll(/font-size:\s*([\..]+)px/g)].map(m => m[1]))];
  const fractional = sizes.filter(v => v.includes('.'));
  check('no fractional font sizes', fractional.length === 0, fractional.join(', ') + 'px');
  const SCALE = ['9', '10', '11', '12', '13', '14', '16', '22'];
  const offScale = sizes.filter(v => !SCALE.includes(v));
  check('every font size is on the scale', offScale.length === 0, offScale.join(', ') + 'px');

  // The brand mark is also the busy indicator. There used to be a second,
  // near-identical wheel beside it that appeared only during a turn — two logos
  // costing width in the row that runs out of it first on a narrow sidebar.
  check('only one brand wheel exists', !rules.includes('brand-thinking'));
  check('the surviving one spins while a turn runs',
    (() => {
      const at = rules.indexOf('.app.is-thinking .brand-icon');
      if (at === -1) return false;
      return rules.slice(at, rules.indexOf('}', at)).includes('spin-wheel');
    })());

  // Windows and VS Code both offer high-contrast modes, which put the renderer
  // into forced-colors: the OS overrides colours, drops box-shadows and removes
  // gradients. Card type is carried by a coloured left rail and nothing else,
  // so without a block here every card type looks identical there.
  check('forced-colors is handled at all', /@media \(forced-colors: active\)/.test(rules));
  check('…and never opts an element out of the user\'s contrast choice',
    !rules.replace(commentPattern, '').includes('forced-color-adjust: none'));


  // The scroll arrows park beside the scrollbar, never over it. Both the
  // scrollbar and the arrows read one declared width, so the gap cannot drift
  // if either changes; a box-shadow would spread back across it and put the
  // arrow on the track again, so there is deliberately none.
  const arrowRule = (() => {
    const at = rules.indexOf('.scroll-arrow {');
    if (at === -1) return '';
    // Comments stripped: the rule's own comment explains why there is no
    // box-shadow, and a plain substring search would match the explanation.
    return rules.slice(at, rules.indexOf('}', at)).replace(commentPattern, '');
  })();
  check('the scroll arrows exist as a rule', arrowRule.length > 0);
  check('they are positioned from a measured inset, not a hardcoded number',
    arrowRule.includes('var(--scroll-arrow-inset)'));
  check('the scrollbar width is declared once, as the fallback for that inset',
    rules.includes('width: var(--scrollbar-w)')
    && root.includes('--scroll-arrow-inset'));
  check('they are square', arrowRule.includes('border-radius: 0'));
  // The vertical gap is a fixed 1px, deliberately not the measured inset: that
  // one exists to clear the scrollbar, and there is nothing to clear above or
  // below. Tying them together would drag the arrows off the ends of the track
  // whenever the host drew a wider bar.
  check('the vertical gap is a fixed value, not the scrollbar clearance',
    rules.includes('.scroll-arrow.up   { top: 5px; }')
    && rules.includes('.scroll-arrow.down { bottom: 5px; }'));
  check('…while the right inset stays measured',
    arrowRule.includes('var(--scroll-arrow-inset)'));
  check('no shadow to bleed back over the scrollbar', !arrowRule.includes('box-shadow'));

  // The card family shares one geometry. Four card types had drifted to four
  // header paddings, so a turn with several kinds read as several designs.
  for (const tok of ['--card-bg', '--card-pad-x', '--card-pad-y', '--card-margin', '--card-rail']) {
    check(`${tok} is declared`, declared.has(tok));
  }
  const cardRules = ['.diff-card,', '.term-card {', '.run-project-card {'];
  for (const sel of cardRules) {
    const at = rules.indexOf(sel);
    const block = rules.slice(at, rules.indexOf('}', at));
    check(`${sel.replace(/[,{ ]/g, '')} uses the shared card background`,
      at !== -1 && block.includes('var(--card-bg)'));
  }
}

// ── Settings panel ──────────────────────────────────────────────────────────
// The panel's controls used to run together in one undifferentiated column.
// They are now three <fieldset>s. The risk in that change is silent: a mistyped
// closing tag moves a control into the wrong section, or drops it entirely, and
// nothing throws — the field simply stops being saved.
function settingsPanelSuite() {
  console.log('\nsettings: controls are grouped and none were lost:');

  const w = createWebview();
  const d = w.document;

  const sections = [...d.querySelectorAll('#settingsForm .setting-section')];
  check('four sections', sections.length === 4, `got ${sections.length}`);

  const layout = sections.map(s => [
    s.querySelector('legend')?.textContent.trim(),
    [...s.querySelectorAll('input,select,textarea')].map(e => e.id),
  ]);
  check('connection section holds the endpoint fields',
    layout[0]?.[0] === 'Connection'
    && layout[0][1].join() === 'settingProvider,settingOllamaMode,settingHost,settingApiBase,settingApiKey');
  check('search & speech section holds the search key and voice',
    layout[1]?.[0] === 'Search & speech'
    && layout[1][1].join() === 'settingSearchApiKey,settingSpeechVoice,settingSpeechRate');
  check('behaviour section holds the model controls',
    layout[2]?.[0] === 'Behaviour'
    && layout[2][1].join() === 'settingTemperature,settingEditFormat,settingSystemPrompt');

  // Every control the save handler reads must still exist somewhere in the form
  // — this is the check that a lost field would fail.
  for (const id of ['settingProvider', 'settingOllamaMode', 'settingHost', 'settingApiBase',
    'settingApiKey', 'settingSearchApiKey', 'settingTemperature',
    'settingEditFormat', 'settingSpeechVoice', 'settingSpeechRate', 'settingSystemPrompt']) {
    check(`#${id} survives the regrouping`, !!d.querySelector('#' + id));
  }

  // A <legend> inside a <fieldset> is what makes a screen reader announce the
  // section on entering it; styled divs would look identical and say nothing.
  check('sections use real fieldset/legend semantics',
    sections.every(s => s.tagName === 'FIELDSET' && s.querySelector(':scope > legend')));

  d.querySelector('#openVsSettingsLink')?.click();
  check('the VS Code Settings link posts openVsSettings',
    w.sent.some(m => m.type === 'openVsSettings'));

  // ── Specialists rule-builder ──────────────────────────────────────────────
  // Settings arrive with one configured specialist → it renders as a row, and
  // the row asks the extension for that provider's models.
  w.sent.length = 0;
  w.post({ type: 'settings', settings: { provider: 'ollama', specialists: [
    { category: 'vision', provider: 'gemini', model: 'gemini-3-pro' },
  ] } });
  let rows = [...d.querySelectorAll('#specialistRows .specialist-row')];
  check('specialist UI: a configured rule renders as a row', rows.length === 1);
  check('specialist UI: the row shows its category and provider',
    rows[0].querySelector('.spec-category').value === 'vision' && rows[0].querySelector('.spec-provider').value === 'gemini');
  check('specialist UI: the row asks the extension for that provider\'s models',
    w.sent.some(m => m.type === 'getSpecialistModels' && m.provider === 'gemini'));
  // Before models arrive the model control is a text box carrying the saved name.
  check('specialist UI: the saved model shows even before the list loads',
    rows[0].querySelector('.spec-model').value === 'gemini-3-pro');

  // Models arrive → the control becomes a <select> including the saved model.
  w.post({ type: 'specialistModels', provider: 'gemini', models: ['gemini-3-pro', 'gemini-3-flash'] });
  const modelCtl = rows[0].querySelector('.spec-model');
  check('specialist UI: the model control fills from the fetched list',
    modelCtl.tagName === 'SELECT' && [...modelCtl.options].some(o => o.value === 'gemini-3-flash') && modelCtl.value === 'gemini-3-pro');

  // Add a second specialist, fill it, and save → both ride in the payload.
  d.querySelector('#addSpecialistBtn').click();
  rows = [...d.querySelectorAll('#specialistRows .specialist-row')];
  check('specialist UI: + adds a blank row', rows.length === 2);
  rows[1].querySelector('.spec-category').value = 'audio';
  rows[1].querySelector('.spec-provider').value = 'openai';
  w.post({ type: 'specialistModels', provider: 'openai', models: ['gpt-4o-audio'] });
  rows[1].dataset.model = 'gpt-4o-audio';
  paintIfPossible(rows[1]); // re-render so the select reflects the chosen model
  w.sent.length = 0;
  d.querySelector('#settingsForm').dispatchEvent(new w.window.Event('submit', { bubbles: true, cancelable: true }));
  const saved = w.sent.find(m => m.type === 'saveSettings');
  check('specialist UI: save carries every complete rule',
    saved && JSON.stringify(saved.settings.specialists) === JSON.stringify([
      { category: 'vision', provider: 'gemini', model: 'gemini-3-pro' },
      { category: 'audio', provider: 'openai', model: 'gpt-4o-audio' },
    ]), JSON.stringify(saved?.settings?.specialists));

  // Removing a row drops it from the next save.
  w.post({ type: 'settings', settings: { provider: 'ollama', specialists: [
    { category: 'vision', provider: 'gemini', model: 'gemini-3-pro' },
  ] } });
  d.querySelector('#specialistRows .spec-remove').click();
  check('specialist UI: × removes the row', d.querySelectorAll('#specialistRows .specialist-row').length === 0);
  w.sent.length = 0;
  d.querySelector('#settingsForm').dispatchEvent(new w.window.Event('submit', { bubbles: true, cancelable: true }));
  check('specialist UI: a removed rule is gone from the save',
    w.sent.find(m => m.type === 'saveSettings')?.settings.specialists.length === 0);

  w.close();

  // Helper: force a model control repaint in the jsdom row (the change event the
  // real UI relies on is wired, but we set .value directly here).
  function paintIfPossible(row) {
    const sel = row.querySelector('.spec-model');
    if (sel && sel.tagName === 'SELECT') { sel.value = row.dataset.model; }
  }
}

// ── No-models state ─────────────────────────────────────────────────────────
// The most common first-run state used to report itself as the word "No models"
// in a dropdown, with the provider's actual error hidden in a title tooltip and
// no route to a fix — while the welcome chips still invited you to start work
// that could not succeed.
function noModelsSuite() {
  console.log('\nstate: an empty model list explains itself and offers a way out:');

  // A provider that answered with an error.
  let w = createWebview();
  w.post({ type: 'models', models: [], currentModel: '', error: 'invalid api key' });
  let box = w.document.querySelector('#welcomeProblem');
  check('the notice appears when the model list fails', box && !box.hidden);
  check("it shows the provider's own words, not a paraphrase",
    w.document.querySelector('#welcomeProblemDetail').textContent === 'invalid api key');

  w.document.querySelector('#welcomeTestBtn').click();
  check('Test connection runs the same self-test as the Command Palette',
    w.sent.some(m => m.type === 'testProvider'));

  w.document.querySelector('#welcomeSettingsBtn').click();
  check('Open settings shows the panel',
    w.document.querySelector('#settingsPanel').style.display === 'block');
  check('…and asks for the current values, so the form is not blank',
    w.sent.some(m => m.type === 'getSettings'));
  w.close();

  // A provider that answered fine but has nothing pulled — no error string, so
  // the notice has to supply its own explanation rather than render empty.
  w = createWebview();
  w.post({ type: 'models', models: [], currentModel: '' });
  const detail = w.document.querySelector('#welcomeProblemDetail').textContent;
  check('an empty list with no error still explains itself', detail.length > 20, detail);
  check('…and names the fix for both local and hosted providers',
    /pull one first/.test(detail) && /key and base URL/.test(detail));
  w.close();

  // The half that rots: clearing. A notice that never goes away is worse than
  // one that never appears.
  w = createWebview();
  w.post({ type: 'models', models: [], currentModel: '', error: 'nope' });
  w.post({ type: 'models', models: ['llama3', 'qwen'], currentModel: 'llama3' });
  box = w.document.querySelector('#welcomeProblem');
  check('the notice clears once models arrive', box.hidden);
  w.close();
}

// ── Keyboard access ─────────────────────────────────────────────────────────
// Two things here were not "polish" but flatly broken for anyone not using a
// mouse, and neither showed up as an error anywhere.
function keyboardSuite() {
  console.log('\nkeyboard: the panel is operable without a mouse:');

  // Session tabs were <div role="tab"> with no tabindex, so the strip could not
  // be reached at all — while the ✕ inside each tab could, being a real button.
  // You could close a chat by keyboard but never switch to one.
  let w = createWebview();
  w.post({ type: 'sessionList', sessions: [
    { id: 'a', name: 'One', active: true }, { id: 'b', name: 'Two' }, { id: 'c', name: 'Three' }] });
  const tabs = [...w.document.querySelectorAll('#sessionTabs [role="tab"]')];
  check('session tabs exist', tabs.length === 3, String(tabs.length));
  check('exactly one tab is in the tab sequence (roving tabindex)',
    tabs.filter(t => t.tabIndex === 0).length === 1,
    tabs.map(t => t.tabIndex).join(','));
  check('the tab in the sequence is the active one',
    tabs[0].tabIndex === 0 && tabs[0].getAttribute('aria-selected') === 'true');
  check('inactive tabs are reachable by arrow key, not by Tab',
    tabs.slice(1).every(t => t.tabIndex === -1 && t.getAttribute('aria-selected') === 'false'));

  const key = (el, k) => el.dispatchEvent(
    new w.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));

  key(tabs[0], 'ArrowRight');
  check('ArrowRight switches to the next chat',
    w.sent.some(m => m.type === 'switchSession' && m.sessionId === 'b')
    || w.sent.some(m => m.sessionId === 'b'), JSON.stringify(w.sent.slice(-1)));

  key(tabs[0], 'ArrowLeft');
  check('ArrowLeft wraps to the last chat rather than dead-ending',
    w.sent.some(m => m.sessionId === 'c'));

  key(tabs[1], 'Delete');
  check('Delete closes the focused chat',
    w.sent.some(m => m.type === 'closeSessionTab' && m.sessionId === 'b'));

  check('the close button names which chat it closes',
    w.document.querySelector('.session-tab-close').getAttribute('aria-label') === 'Close chat One');
  check('the new-chat button has a name, not just a "+"',
    (w.document.querySelector('.session-tab-add').getAttribute('aria-label') || '').length > 5);
  w.close();

  // A single chat has no ✕ — Delete must not offer to close what cannot close.
  w = createWebview();
  w.post({ type: 'sessionList', sessions: [{ id: 'solo', name: 'Only', active: true }] });
  key(w.document.querySelector('#sessionTabs [role="tab"]'), 'Delete');
  check('Delete does nothing when only one chat is open',
    !w.sent.some(m => m.type === 'closeSessionTab'));
  w.close();

  // The composer drives two listboxes and was wired to neither, so a menu
  // opening — and the arrow-key highlight moving through it — was silent.
  w = createWebview();
  const p = w.document.querySelector('#prompt');
  check('the composer declares itself a combobox', p.getAttribute('role') === 'combobox');
  check('…with a name of its own, since a placeholder is not a label',
    (p.getAttribute('aria-label') || '').length > 5);
  check('it reports closed while no menu is showing',
    p.getAttribute('aria-expanded') === 'false' && !p.hasAttribute('aria-activedescendant'));

  w.post({ type: 'slashCommands', commands: [{ cmd: '/test', prompt: 'x' }, { cmd: '/tell', prompt: 'y' }] });
  p.value = '/t'; p.dispatchEvent(new w.window.Event('input'));
  check('opening the command menu sets aria-expanded',
    p.getAttribute('aria-expanded') === 'true');
  check('…and points aria-controls at the listbox',
    p.getAttribute('aria-controls') === 'slashDropdown');

  key(p, 'ArrowDown');
  const first = p.getAttribute('aria-activedescendant');
  check('arrowing sets aria-activedescendant — the only way a highlight that '
    + 'never moves focus can be announced', !!first, String(first));
  check('…and it names a real option',
    !!first && !!w.document.getElementById(first)
    && w.document.getElementById(first).getAttribute('role') === 'option');
  key(p, 'ArrowDown');
  check('it follows the highlight rather than sticking to the first item',
    p.getAttribute('aria-activedescendant') !== first);

  key(p, 'Escape');
  check('closing the menu clears every combobox attribute',
    p.getAttribute('aria-expanded') === 'false'
    && !p.hasAttribute('aria-controls') && !p.hasAttribute('aria-activedescendant'));
  w.close();

  // Escape: settings was the only dismissible surface ignoring it.
  w = createWebview();
  const panel = w.document.querySelector('#settingsPanel');
  w.document.querySelector('#settingsButton').click();
  check('settings opens', panel.style.display === 'block');
  key(w.document.body, 'Escape');
  check('Escape closes the settings panel', panel.style.display === 'none');
  w.close();
}

// ── Names and announcements ─────────────────────────────────────────────────
// What assistive technology is told about the panel. None of this is visible,
// which is exactly why it rots without a test.
function labellingSuite() {
  console.log('\nnames: every control says what it is:');

  const w = createWebview();
  const d = w.document;

  // Twelve <label class="setting-label"> elements carried the right text and
  // none had a `for`, so the association was purely visual — a screen reader
  // announced "combo box" and nothing else. Placeholders do not substitute:
  // they are not labels, and they vanish as soon as anything is typed.
  const nameless = [];
  const weak = [];
  for (const c of d.querySelectorAll('input,select,textarea')) {
    if (c.hidden || c.type === 'hidden') continue;         // not in the a11y tree
    const byFor = c.id && d.querySelector(`label[for="${c.id}"]`);
    if (byFor || c.closest('label') || c.getAttribute('aria-label')
      || c.getAttribute('aria-labelledby')) continue;
    (c.getAttribute('title') ? weak : nameless).push(c.id || c.type);
  }
  check('every form control has a real accessible name',
    nameless.length === 0, nameless.join(', '));
  check('none rely on title alone, which needs a pointer to reveal',
    weak.length === 0, weak.join(', '));

  const labels = [...d.querySelectorAll('label.setting-label')];
  check('every settings label points at its control',
    labels.length > 0 && labels.every(l => l.getAttribute('for')),
    labels.filter(l => !l.getAttribute('for')).map(l => l.textContent.trim()).join(', '));
  check('…and every one of them resolves to something real',
    labels.every(l => d.getElementById(l.getAttribute('for'))));

  // The context bar was two bare divs whose only readable form was a title on
  // the inner one — a tooltip on a node that cannot take focus.
  const bar = d.querySelector('#contextBar');
  check('the context bar is a progressbar', bar?.getAttribute('role') === 'progressbar');
  w.post({ type: 'contextUsage', used: 64000, max: 128000 });
  check('…that reports how full it is', bar.getAttribute('aria-valuenow') === '50');
  check('…in words, not only as a bar length',
    /64,000/.test(bar.getAttribute('aria-valuetext') || ''),
    bar.getAttribute('aria-valuetext'));
  w.close();
}

function liveRegionSuite() {
  console.log('\nannouncements: the reply is live, the machinery is not:');

  const w = createWebview();
  [{ type: 'start' },
    { type: 'toolCall', tool: 'run_command', args: { command: 'npm run build' }, callId: 'c1' },
    { type: 'shellChunk', chunk: 'a lot of build output\n', streamId: 'c1' }].forEach(m => w.post(m));

  // #messages is aria-live="polite" and every descendant inherits it, so a turn
  // that runs a build used to read thousands of lines of output aloud.
  const nearestLive = (el) => {
    for (let n = el; n && n.getAttribute; n = n.parentElement) {
      const v = n.getAttribute('aria-live');
      if (v) return v;
    }
    return null;
  };
  check('the message area is still a live region',
    w.document.querySelector('#messages').getAttribute('aria-live') === 'polite');
  check('terminal output is excluded from it',
    nearestLive(w.document.querySelector('.term-out')) === 'off');
  const log = w.document.querySelector('.activity-log');
  check('so is the tool activity log', !log || nearestLive(log) === 'off');
  w.close();
}


// ── Chat search ─────────────────────────────────────────────────────────────
// _searchIdx was declared when this feature landed and never read: matches were
// collected and then there was no way to visit them.
function searchSuite() {
  console.log('\nsearch: matches are countable, reachable, and explain themselves:');

  const w = createWebview();
  w.post({ type: 'restore', messages: [
    { role: 'user', text: 'alpha one' }, { role: 'user', text: 'beta two' },
    { role: 'user', text: 'alpha three' }] });
  const si = w.document.querySelector('#searchInput');
  const count = () => w.document.querySelector('#searchCount').textContent;
  const type = (q) => { si.value = q; si.dispatchEvent(new w.window.Event('input')); };
  const enter = (shift) => si.dispatchEvent(new w.window.KeyboardEvent(
    'keydown', { key: 'Enter', shiftKey: !!shift, bubbles: true, cancelable: true }));

  type('alpha');
  check('several matches are counted', count() === '2 results', count());
  type('beta');
  check('one match is not "1 results"', count() === '1 result', count());

  type('zzz');
  const empty = w.document.querySelector('#searchEmpty');
  check('no match says so rather than counting to zero', count() === 'no matches', count());
  check('…and the blanked panel explains itself', empty && !empty.hidden);
  check('…quoting the term back, since it is usually a typo',
    /zzz/.test(empty.textContent), empty.textContent);

  type('alpha');
  check('the explanation clears once something matches', empty.hidden);

  enter();
  check('Enter steps to the first match', count() === '1 of 2', count());
  check('…and marks which one', w.document.querySelectorAll('.message.search-current').length === 1);
  enter();
  check('Enter advances', count() === '2 of 2', count());
  enter();
  check('…and wraps rather than dead-ending', count() === '1 of 2', count());
  enter(true);
  check('Shift+Enter goes back', count() === '2 of 2', count());
  w.close();
}

// ── Jump to latest ──────────────────────────────────────────────────────────
// Autoscroll correctly stops when the reader scrolls up, but there was no way
// back and no sign anything was still arriving.
function jumpLatestSuite() {
  console.log('\nscroll: leaving the bottom is recoverable:');

  const w = createWebview();
  const btn = w.document.querySelector('#jumpLatest');
  check('the control exists', !!btn);
  check('it is hidden while at the bottom', btn.hidden);

  // jsdom reports every dimension as 0, so scrollTop/scrollHeight cannot drive
  // this. Drive the scroll handler the way a real scroll would leave it.
  const messages = w.document.querySelector('#messages');
  Object.defineProperty(messages, 'scrollHeight', { value: 1000, configurable: true });
  Object.defineProperty(messages, 'clientHeight', { value: 200, configurable: true });
  // A wheel first: only a scroll the reader made counts as leaving the bottom
  // (see the scroll handler in main.js).
  messages.dispatchEvent(new w.window.Event('wheel'));
  messages.scrollTop = 0;
  messages.dispatchEvent(new w.window.Event('scroll'));
  check('scrolling away reveals it', !btn.hidden);

  // 'assistant' is not a message type the panel has — replies stream as 'chunk'.
  w.post({ type: 'start' });
  w.post({ type: 'chunk', text: 'a reply that arrived while you were away' });
  check('it reports what arrived, not merely that something did',
    w.document.querySelector('#jumpLatestText').textContent === '1 new message',
    w.document.querySelector('#jumpLatestText').textContent);
  // Counting scrollToBottom() calls reported "3 new messages" for one reply;
  // a reply that streams for a minute is still one message.
  w.post({ type: 'chunk', text: ' and it kept going' });
  check('a long streamed reply stays one message',
    w.document.querySelector('#jumpLatestText').textContent === '1 new message',
    w.document.querySelector('#jumpLatestText').textContent);
  w.post({ type: 'done' });
  w.post({ type: 'start' });
  w.post({ type: 'chunk', text: 'a second reply' });
  check('a second reply counts as two',
    w.document.querySelector('#jumpLatestText').textContent === '2 new messages',
    w.document.querySelector('#jumpLatestText').textContent);

  btn.dispatchEvent(new w.window.Event('click'));
  check('pressing it returns to the bottom and hides again', btn.hidden);
  w.close();

  followSuite();
}

// The live chat stopped following "sometimes". A scroll event arrives a frame
// after the scroll that caused it; output that landed in between made the
// panel's own scroll-to-bottom look like the reader scrolling up, and from then
// on nothing followed. Only the reader's own gestures may stop following now.
function followSuite() {
  console.log('\nscroll: the live chat keeps following until the reader leaves:');
  const w = createWebview();
  const messages = w.document.querySelector('#messages');
  const btn = w.document.querySelector('#jumpLatest');
  let height = 1000;
  Object.defineProperty(messages, 'scrollHeight', { get: () => height, configurable: true });
  Object.defineProperty(messages, 'clientHeight', { value: 200, configurable: true });
  const scrollEvent = () => messages.dispatchEvent(new w.window.Event('scroll'));

  w.post({ type: 'start' });
  w.post({ type: 'chunk', text: 'first part' });
  check('following: a chunk scrolls to the bottom', messages.scrollTop === height, String(messages.scrollTop));

  // The race: the panel scrolled to 1000, then a big card made the content
  // 1600 tall before that scroll's event was handled.
  height = 1600;
  scrollEvent();
  check('following: a scroll event measured after new output landed is not the reader leaving',
    btn.hidden, 'jump button shown');
  check('...and the panel catches up to the new bottom', messages.scrollTop === 1600, String(messages.scrollTop));
  // A tool row scrolls at once; a chunk's scroll waits for its throttled render.
  height = 1700;
  w.post({ type: 'toolCall', tool: 'read_file', args: { path: 'a.js' }, callId: 'f1' });
  check('...and keeps following what comes next', messages.scrollTop === 1700, String(messages.scrollTop));

  // The reader scrolls up with the wheel: that stops following.
  messages.dispatchEvent(new w.window.Event('wheel'));
  messages.scrollTop = 300;
  scrollEvent();
  check('a wheel scroll away from the bottom stops following', !btn.hidden);
  height = 1900;
  w.post({ type: 'toolCall', tool: 'read_file', args: { path: 'b.js' }, callId: 'f2' });
  check('...and new output leaves the reader where they are', messages.scrollTop === 300, String(messages.scrollTop));

  // Back to the bottom by hand: following resumes.
  messages.dispatchEvent(new w.window.Event('wheel'));
  messages.scrollTop = 1700;
  scrollEvent();
  check('scrolling back to the bottom resumes following', btn.hidden);
  height = 2200;
  w.post({ type: 'toolCall', tool: 'read_file', args: { path: 'c.js' }, callId: 'f3' });
  check('...so what comes next is followed again', messages.scrollTop === 2200, String(messages.scrollTop));

  // Dragging the scrollbar is the reader too. A press on the bar lands on the
  // scroller itself, right of its content box.
  const press = new w.window.MouseEvent('pointerdown', { bubbles: true });
  Object.defineProperty(press, 'offsetX', { value: 9999 });
  messages.dispatchEvent(press);
  messages.scrollTop = 500;
  scrollEvent();
  w.window.dispatchEvent(new w.window.MouseEvent('pointerup'));
  check('dragging the scrollbar away from the bottom stops following', !btn.hidden);
  w.close();
}


// ── Chat outline ────────────────────────────────────────────────────────────
// Navigation for a long conversation: scrolling was the only way back to
// something asked twenty turns ago, and search only helps if you remember the
// words. The outline is rebuilt from the DOM on every open, so these also check
// it tracks the transcript rather than drifting from it.
function outlineSuite() {
  console.log('\noutline: a long chat can be navigated, not just scrolled:');

  let w = createWebview();
  let d = w.document;
  const btn = d.querySelector('#outlineButton');
  const panel = d.querySelector('#outlinePanel');

  btn.click();
  check('it opens', panel.style.display === 'block');
  check('an empty chat says what will appear here rather than showing a blank list',
    !d.querySelector('#outlineEmpty').hidden);
  check('…and lists nothing', d.querySelectorAll('.outline-row').length === 0);
  btn.click();
  check('the button toggles it shut', panel.style.display === 'none');
  w.close();

  w = createWebview();
  d = w.document;
  w.post({ type: 'restore', messages: [
    { role: 'user', text: 'Fix the retry loop' },
    { role: 'assistant', text: 'done' },
    { role: 'user', text: 'Now add a test\nand cover timeouts' },
    { role: 'assistant', text: 'done' },
    { role: 'user', text: 'z'.repeat(300) }] });
  d.querySelector('#outlineButton').click();

  const rows = [...d.querySelectorAll('.outline-row')];
  check('one entry per turn, assistant replies excluded', rows.length === 3, String(rows.length));
  check('entries are numbered from one',
    rows.map(r => r.querySelector('.outline-num').textContent).join() === '1,2,3');
  check('the count is worded, not just a number',
    d.querySelector('#outlineCount').textContent === '3 turns',
    d.querySelector('#outlineCount').textContent);

  const label = (i) => rows[i].querySelector('.outline-label').textContent;
  check('a multi-line prompt shows only its first line — a wrapped entry would '
    + 'make the list taller than the scrolling it replaces',
    label(1) === 'Now add a test', JSON.stringify(label(1)));
  check('a very long prompt is truncated', label(2).length < 80 && label(2).endsWith('…'),
    String(label(2).length));
  check('…with the whole thing on the tooltip, since two prompts often differ '
    + 'past the cut', rows[2].title.length === 300);

  // The label must come from the stored text, not the rendered bubble: a long
  // prompt renders as a visible preview plus a hidden overflow span.
  check('the label ignores the hidden overflow half of a collapsed prompt',
    !label(2).includes('undefined'));

  // Jumping.
  rows[1].click();
  check('choosing an entry closes the panel', panel.style.display === 'none');
  check('…and marks where you landed, so a wall of text is not disorienting',
    d.querySelectorAll('.message.outline-target').length === 1);
  check('…the right one', d.querySelector('.message.outline-target').dataset.outlineText
    === 'Now add a test\nand cover timeouts');

  // Only one mark at a time, or every jump would leave another behind.
  d.querySelector('#outlineButton').click();
  [...d.querySelectorAll('.outline-row')][0].click();
  check('an earlier mark is cleared on the next jump',
    d.querySelectorAll('.message.outline-target').length === 1);
  w.close();


  // The outline and the arrows must offer the same turns. They were two
  // separate queries and only the arrows filtered out messages hidden by an
  // active search, so the outline still listed what the search had hidden and
  // choosing one scrolled to an element with no box — landing nowhere.
  {
    const ws = createWebview();
    ws.post({ type: 'restore', messages: [
      { role: 'user', text: 'alpha first' },
      { role: 'user', text: 'beta second' },
      { role: 'user', text: 'alpha third' }] });
    const si = ws.document.querySelector('#searchInput');
    si.value = 'alpha';
    si.dispatchEvent(new ws.window.Event('input'));
    ws.document.querySelector('#outlineButton').click();
    const rows = [...ws.document.querySelectorAll('.outline-row')];
    check('the outline skips turns an active search has hidden',
      rows.length === 2, String(rows.length));
    check('…and counts only what it offers',
      ws.document.querySelector('#outlineCount').textContent === '2 turns',
      ws.document.querySelector('#outlineCount').textContent);
    ws.close();
  }

  // Settings and the outline are both full-width sheets under the topbar; open
  // together they leave almost none of the conversation showing.
  {
    const wp = createWebview();
    wp.document.querySelector('#settingsButton').click();
    wp.document.querySelector('#outlineButton').click();
    check('opening the outline closes settings',
      wp.document.querySelector('#settingsPanel').style.display === 'none');
    wp.document.querySelector('#settingsButton').click();
    check('…and opening settings closes the outline',
      wp.document.querySelector('#outlinePanel').style.display === 'none');
    wp.close();
  }

  // Keyboard.
  w = createWebview();
  d = w.document;
  w.post({ type: 'restore', messages: [
    { role: 'user', text: 'one' }, { role: 'user', text: 'two' }, { role: 'user', text: 'three' }] });
  const key = (el, k, mods) => el.dispatchEvent(new w.window.KeyboardEvent(
    'keydown', Object.assign({ key: k, bubbles: true, cancelable: true }, mods || {})));

  d.querySelector('#outlineButton').click();
  check('opening focuses the first entry, so it is usable without a Tab first',
    d.activeElement?.classList.contains('outline-row'));
  const lab = () => d.activeElement.querySelector('.outline-label').textContent;
  key(d.activeElement, 'ArrowDown');
  check('ArrowDown walks the list', lab() === 'two', lab());
  key(d.activeElement, 'End');
  check('End reaches the last turn without a dozen keypresses', lab() === 'three', lab());
  key(d.activeElement, 'Home');
  check('Home returns to the first', lab() === 'one', lab());
  key(d.activeElement, 'ArrowUp');
  check('it wraps rather than dead-ending', lab() === 'three', lab());

  key(d.body, 'Escape');
  check('Escape closes it', d.querySelector('#outlinePanel').style.display === 'none');
  check('…and reports closed to assistive tech',
    d.querySelector('#outlineButton').getAttribute('aria-expanded') === 'false');

  d.dispatchEvent(new w.window.KeyboardEvent(
    'keydown', { key: 'o', ctrlKey: true, bubbles: true, cancelable: true }));
  check('Ctrl+O opens it', d.querySelector('#outlinePanel').style.display === 'block');
  check('…and reports open', d.querySelector('#outlineButton').getAttribute('aria-expanded') === 'true');
  w.close();
}


// ── Step one message ────────────────────────────────────────────────────────
// Reading back through a long conversation meant scrolling and guessing where
// one message ended. jsdom has no layout, so every offsetTop is 0 — the geometry
// is stubbed here, which is also what makes the assertions exact rather than
// approximate.
function msgStepSuite() {
  console.log('\nstep: the conversation moves one turn at a time:');

  let w = createWebview();
  // Visibility now lives on each arrow: they sit at opposite ends of the
  // scrollbar, so there is no shared container to toggle.
  const step = () => ({ hidden: w.document.querySelector('#msgPrev').hidden
    && w.document.querySelector('#msgNext').hidden });
  // jsdom reports every dimension as 0, which reads as "nothing to scroll" — so
  // a transcript taller than its viewport has to be declared before visibility
  // means anything here.
  const scrollable = (ww) => {
    const m = ww.document.querySelector('#messages');
    Object.defineProperty(m, 'scrollHeight', { value: 1500, configurable: true });
    Object.defineProperty(m, 'clientHeight', { value: 300, configurable: true });
  };
  scrollable(w);
  check('nothing to step through in an empty chat', step().hidden);
  w.post({ type: 'restore', messages: [{ role: 'user', text: 'only one' }] });
  check('…nor with a single turn', step().hidden);
  w.post({ type: 'restore', messages: [
    { role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }] });
  check('…nor when the only extra message is a reply', step().hidden);
  w.post({ type: 'restore', messages: [
    { role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }, { role: 'user', text: 'c' }] });
  check('the arrows appear once there are two turns', !step().hidden);
  w.close();

  // A conversation that fits on screen has nothing to navigate, and two dead
  // arrows read as broken rather than as "nothing to do here".
  w = createWebview();
  const shortM = w.document.querySelector('#messages');
  Object.defineProperty(shortM, 'scrollHeight', { value: 200, configurable: true });
  Object.defineProperty(shortM, 'clientHeight', { value: 300, configurable: true });
  w.post({ type: 'restore', messages: [
    { role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }, { role: 'user', text: 'c' }] });
  check('a chat short enough to fit hides them entirely',
    w.document.querySelector('#msgPrev').hidden && w.document.querySelector('#msgNext').hidden);
  w.close();

  w = createWebview();
  const d = w.document;
  w.post({ type: 'restore', messages: [
    { role: 'user', text: 'one' }, { role: 'assistant', text: 'r1' },
    { role: 'user', text: 'two' }, { role: 'assistant', text: 'r2' },
    { role: 'user', text: 'three' }] });

  const messages = d.querySelector('#messages');

  // jsdom has no layout, so geometry is simulated — and simulated the way a real
  // browser reports it: a rect top is relative to the VIEWPORT and therefore
  // moves as the container scrolls. Using a fixed number here instead would let
  // an implementation that never scrolls still pass.
  //
  // This is also what the bug was. The code used offsetTop, which is relative to
  // the nearest positioned ancestor — and .messages is not positioned, so the
  // measurement silently included the topbar. The container is given a non-zero
  // viewport top here to represent exactly that, so a regression to offsetTop
  // arithmetic cannot pass.
  const CONTAINER_TOP = 90;   // the topbar sits above the transcript
  messages.getBoundingClientRect = () => ({ top: CONTAINER_TOP, bottom: CONTAINER_TOP + 300 });
  const turns = [...d.querySelectorAll('#messages .message.user')];
  const layout = new Map();
  [...d.querySelectorAll('#messages .message')].forEach((el, i) => {
    layout.set(el, i * 300);   // position within the scroll content
    el.getBoundingClientRect = () => ({ top: CONTAINER_TOP + layout.get(el) - messages.scrollTop });
  });
  Object.defineProperty(messages, 'scrollHeight', { value: 1500, configurable: true });
  Object.defineProperty(messages, 'clientHeight', { value: 300, configurable: true });

  check('three user turns among five messages', turns.length === 3, String(turns.length));

  const prev = d.querySelector('#msgPrev');
  const next = d.querySelector('#msgNext');
  // They must live OUTSIDE the scroll container: an absolutely positioned child
  // of .messages scrolls away with the content, which is the whole reason the
  // transcript is wrapped.
  check('the arrows are anchored outside the scrolling transcript',
    !d.querySelector('#messages #msgPrev') && !d.querySelector('#messages #msgNext'));
  check('…in the wrapper that holds it', !!d.querySelector('.messages-wrap > #msgPrev')
    && !!d.querySelector('.messages-wrap > #msgNext'));
  messages.dispatchEvent(new w.window.Event('wheel'));
  messages.scrollTop = 0;
  messages.dispatchEvent(new w.window.Event('scroll'));

  // Both arrows stay present at every scroll position and go disabled at their
  // ends. Hiding them individually was tidier and unusable: Next hides at the
  // bottom, Prev at the top, and the bottom is where every reply leaves you — so
  // each blinked in and out during ordinary scrolling and could not be aimed at.
  check('at the first turn, Previous is present but disabled',
    !prev.hidden && prev.disabled);
  check('…and Next is present and live', !next.hidden && !next.disabled);

  next.click();
  check('Next lands exactly on the next USER message, not the reply between them',
    messages.scrollTop === 600, String(messages.scrollTop));
  check('…with no slack — a few pixels short would leave the previous message '
    + 'on screen and read as landing in the wrong place',
    messages.scrollTop === layout.get(turns[1]), String(messages.scrollTop));
  check('…and Previous becomes live without having moved',
    !prev.hidden && !prev.disabled);

  next.click();
  check('Next reaches the third turn', messages.scrollTop === 1200, String(messages.scrollTop));
  check('…and Next disables at the end rather than vanishing',
    !next.hidden && next.disabled);
  const atEnd = messages.scrollTop;
  next.click();
  check('pressing past the end does nothing rather than wrapping',
    messages.scrollTop === atEnd, String(messages.scrollTop));

  prev.click();
  check('Previous steps back one turn', messages.scrollTop === 600, String(messages.scrollTop));
  prev.click();
  check('…and back to the first', messages.scrollTop === 0, String(messages.scrollTop));
  check('…where Previous disables again, still in place', !prev.hidden && prev.disabled);

  const alt = (k) => d.dispatchEvent(new w.window.KeyboardEvent(
    'keydown', { key: k, altKey: true, bubbles: true, cancelable: true }));
  alt('ArrowDown');
  check('Alt+Down steps forward', messages.scrollTop === 600, String(messages.scrollTop));
  alt('ArrowUp');
  check('Alt+Up steps back', messages.scrollTop === 0, String(messages.scrollTop));

  const before = messages.scrollTop;
  d.dispatchEvent(new w.window.KeyboardEvent(
    'keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  check('a bare arrow key is left to whatever has focus',
    messages.scrollTop === before, String(messages.scrollTop));


  // The instability report: an arrow that is sometimes absent cannot be aimed
  // at. Walk the whole scroll range and require both to be present throughout.
  const absent = [];
  for (const pos of [0, 150, 300, 600, 900, 1200]) {
    messages.dispatchEvent(new w.window.Event('wheel'));
    messages.scrollTop = pos;
    messages.dispatchEvent(new w.window.Event('scroll'));
    if (prev.hidden || next.hidden) absent.push(pos);
  }
  check('both arrows are present at every scroll position, never blinking out',
    absent.length === 0, 'missing at scrollTop ' + absent.join(', '));

  // The outline must land a message in the same place the arrows do, or the two
  // navigation paths disagree about where a message begins.
  messages.scrollTop = 0;
  d.querySelector('#outlineButton').click();
  [...d.querySelectorAll('.outline-row')][1].click();
  check('the outline lands a turn exactly where the arrows would',
    messages.scrollTop === 600, String(messages.scrollTop));
  w.close();
}


// ── Scrollbar clearance ─────────────────────────────────────────────────────
// The arrows park beside the scrollbar. Asking the stylesheet for 5px and
// adding a pixel was not enough: VS Code's webview applies its own scrollbar
// styling, so the drawn width is not the requested one and the arrows sat on
// the track. The inset is measured off the element instead.
function scrollArrowInsetSuite() {
  console.log('\narrows: clearance is measured, not assumed:');

  const w = createWebview();
  const root = w.document.documentElement;
  const messages = w.document.querySelector('#messages');
  const inset = () => root.style.getPropertyValue('--scroll-arrow-inset');

  check('an inset is set as soon as the panel loads', inset().endsWith('px'), inset());

  // A classic scrollbar takes its width out of the box, so offsetWidth exceeds
  // clientWidth by exactly that much.
  Object.defineProperty(messages, 'offsetWidth', { value: 400, configurable: true });
  Object.defineProperty(messages, 'clientWidth', { value: 385, configurable: true });
  w.post({ type: 'restore', messages: [{ role: 'user', text: 'a' }, { role: 'user', text: 'b' }] });
  check('a wide scrollbar pushes the arrows further in', inset() === '19px', inset());

  // An overlay scrollbar reserves no room at all, so the measurement is 0 and
  // the requested width has to act as a floor — otherwise the arrows would sit
  // flush against the edge, under the overlay.
  Object.defineProperty(messages, 'clientWidth', { value: 400, configurable: true });
  w.post({ type: 'restore', messages: [{ role: 'user', text: 'a' }, { role: 'user', text: 'b' }] });
  check('an overlay scrollbar falls back to the declared width', inset() === '9px', inset());
  w.close();
}


// ── Command approval ────────────────────────────────────────────────────────
// The one card whose whole job is letting you read something before it runs.
function commandApprovalSuite() {
  console.log('\napproval: the command being approved is readable:');

  const w = createWebview();
  const long = 'npm run build -- --flag=' + 'y'.repeat(200);
  w.post({ type: 'pendingCommand', id: 'x', command: long });
  const pre = w.document.querySelector('.tool-details');
  check('the approval card shows the command', !!pre && pre.textContent === long);

  // .tool-details was set in JS with no CSS rule behind it. A bare <pre> does
  // not wrap, and .command-card sets overflow: hidden, so a command wider than
  // the sidebar was clipped with no way to scroll to the rest — approving
  // something you could not finish reading.
  const css = readSource('media', 'styles.css');
  const at = css.indexOf('.tool-details {');
  const rule = at === -1 ? '' : css.slice(at, css.indexOf('}', at));
  check('.tool-details has a rule at all', at !== -1);
  check('…that wraps instead of clipping', rule.includes('white-space: pre-wrap'));
  check('…and breaks an unbroken command rather than overflowing',
    rule.includes('overflow-wrap: anywhere'));
  w.close();
}


// ── File chips ──────────────────────────────────────────────────────────────
function fileChipSuite() {
  console.log('\nchips: attached files read correctly, glyphs included:');

  const w = createWebview();
  const d = w.document;
  w.post({ type: 'workspaceFiles', files: [
    'src/main.cpp', 'deep/héllo—ünicode.tsx', 'a/テスト.py'] });
  const p = d.querySelector('#prompt');
  p.value = '@';
  p.dispatchEvent(new w.window.Event('input'));
  const items = [...d.querySelectorAll('#atDropdown .at-dropdown-item')];
  check('the file menu offers all three', items.length === 3, String(items.length));
  for (const i of items) {
    i.dispatchEvent(new w.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  }

  const chips = [...d.querySelectorAll('.chip-file')];
  check('each attached file gets a chip', chips.length === 3, String(chips.length));

  // This button used to carry a literal U+FFFD — the replacement character left
  // behind when bytes fail to decode as UTF-8 — and drew as a missing-glyph box
  // beside three siblings that rendered fine. It now draws from the icon sprite,
  // which removes that whole class of bug: an <svg><use> reference either
  // resolves or draws nothing, and cannot be corrupted into a different glyph
  // by an encoding mistake. What is worth pinning is that it references the
  // close icon at all.
  for (const c of chips) {
    const use = c.querySelector('.chip-remove use');
    check('the remove button draws the close icon from the sprite',
      use?.getAttribute('href') === '#i-close', use?.getAttribute('href') || 'no <use>');
  }

  // And the labels themselves: non-ASCII filenames survive intact.
  const labels = chips.map(c => c.querySelector('.chip-label').textContent);
  check('an accented, em-dashed filename survives',
    labels.includes('héllo—ünicode.tsx'), labels.join(', '));
  check('a CJK filename survives', labels.includes('テスト.py'), labels.join(', '));
  w.close();
}

// ── Icons ───────────────────────────────────────────────────────────────────
// The panel used to label its controls with emoji: a fixed-colour glyph the OS
// chooses, drawn at its own metrics, which cannot follow a VS Code theme and
// renders differently (or not at all) per platform. They are now Font Awesome
// Free paths bundled as an inline sprite. The failure mode of a sprite is a
// silent one — a mistyped name renders nothing at all — so what these tests
// pin above all is that every name actually resolves.

// The panel has drawn a plan card since 0.2.x, built by scraping a numbered
// list out of the streamed prose and advancing it from the tool-loop iteration
// counter — "approximate, not a guarantee" in its own comment. update_plan
// makes both of those unnecessary when the model declares a plan, and these pin
// that the real thing wins while the guesses survive for models that don't.

// Rewind names a message by its index in the extension's own history array, so
// the panel has to keep a count that agrees with it exactly. An off-by-one here
// discards the wrong turn, which is the one bug this feature must not have.
// The panel had no timestamps anywhere — not live, not after restoring a chat.
// In a long session there was no way to tell whether something happened two
// minutes ago or yesterday, which is the one thing a transcript is uniquely
// placed to answer.
function messageTimeSuite() {
  console.log('\nmessage timestamps:');

  const now = Date.now();
  const w = run([{ type: 'restore', messages: [
    { role: 'user', text: 'asked just now', ts: now },
    { role: 'assistant', text: 'answered' },
    { role: 'user', text: 'asked last week', ts: now - 7 * 24 * 3600 * 1000 },
    { role: 'assistant', text: 'answered again' },
  ] }]);
  const d = w.document;

  const times = [...d.querySelectorAll('.msg-time')];
  check('a persisted timestamp is shown', times.length === 2, times.length);

  // One per exchange, on the message that started it. Stamping the reply too
  // would print two near-identical times per turn for no information.
  check('replies carry no timestamp of their own',
    d.querySelectorAll('.message.assistant .msg-time').length === 0);

  // Today is the time alone; older needs the date, or "3:04" is ambiguous
  // across days.
  check('something from today shows the time only',
    /^\d{1,2}[:.]\d{2}/.test(times[0].textContent.trim()), times[0].textContent);
  check('something older shows the date as well',
    times[1].textContent.length > times[0].textContent.length
    && /\d/.test(times[1].textContent), times[1].textContent);
  check('the exact moment is available on hover', Boolean(times[0].getAttribute('title')));

  // It is a caption, not a control — it sits in the actions row but must not
  // read as another button.
  check('the timestamp lives in the actions row', Boolean(times[0].closest('.msg-actions')));
  check('…first in it, so it reads before the actions',
    times[0].parentElement.firstElementChild === times[0]);
  check('…and is not a button', times[0].tagName !== 'BUTTON' && !times[0].classList.contains('msg-action'));

  // A chat saved before this existed has no ts. Showing nothing is right;
  // showing an epoch-zero date or an empty gap is not.
  const old = run([{ type: 'restore', messages: [
    { role: 'user', text: 'from an older chat' },
    { role: 'assistant', text: 'answered' },
  ] }]);
  check('a chat saved before timestamps existed shows none, rather than a wrong one',
    old.document.querySelectorAll('.msg-time').length === 0);
  check('…and still renders its messages and actions normally',
    old.document.querySelectorAll('.message.user').length === 1
    && old.document.querySelectorAll('.msg-actions').length === 2);

  // A malformed value must not render "Invalid Date".
  const bad = run([{ type: 'restore', messages: [{ role: 'user', text: 'x', ts: 'not-a-time' }] }]);
  const badTime = bad.document.querySelector('.msg-time');
  check('a malformed timestamp renders nothing rather than "Invalid Date"',
    !badTime || !/invalid/i.test(badTime.textContent), badTime && badTime.textContent);

  // And the extension has to actually record one, or none of the above ever
  // has anything to show.
  const extSrc = readSource('src', 'extension.js');
  check('the extension stamps the user message it persists',
    /role: 'user',[\s\S]{0,80}ts: Date\.now\(\)/.test(extSrc));
}

function rewindControlSuite() {
  console.log('\nrewind control (indexes the panel must get exactly right):');

  const w = run([{ type: 'restore', messages: [
    { role: 'user', text: 'question one' },
    { role: 'assistant', text: 'answer one' },
    { role: 'user', text: 'question two' },
    { role: 'assistant', text: 'answer two' },
  ] }]);
  const d = w.document;

  const buttons = [...d.querySelectorAll('.msg-edit-btn')];
  check('every one of your messages offers Edit', buttons.length === 2, buttons.length);
  check('replies do not — editing a reply has no meaning',
    [...d.querySelectorAll('.message.assistant .msg-edit-btn')].length === 0);

  // Named for the intent, not the machinery. It rewinds — the extension
  // discards this message and everything after it and hands the prompt back —
  // but "Rewind" described the mechanism to a user who only wanted to reword a
  // question. The protocol below keeps the accurate name.
  check('the control is called Edit, not Rewind',
    /edit/i.test(buttons[0].getAttribute('aria-label') || '') &&
    !/rewind/i.test(buttons[0].getAttribute('aria-label') || ''),
    buttons[0].getAttribute('aria-label'));
  check('…and says what it costs, since it discards work',
    /discards/i.test(buttons[0].getAttribute('title') || ''), buttons[0].getAttribute('title'));
  check('Edit is an icon from the sprite, like its siblings',
    /<svg[^>]*class="icon"/.test(buttons[0].innerHTML) && /#i-edit/.test(buttons[0].innerHTML),
    buttons[0].innerHTML.slice(0, 80));

  // ── The row, which is the point. These were three absolutely-positioned
  //    buttons stacked by hand at 4px, 34px and 64px, sitting ON the message
  //    text — a third one on a user bubble landed in the middle of it. ──────
  const rows = [...d.querySelectorAll('.msg-actions')];
  check('every message carries exactly one actions row', rows.length === 4, rows.length);
  check('every action lives inside that row, not floating over the message',
    [...d.querySelectorAll('.msg-action')].every(b => b.closest('.msg-actions')));
  check('copy, read-aloud and Edit share one class rather than three near-copies',
    [...d.querySelectorAll('.msg-copy-btn, .msg-speak-btn, .msg-edit-btn')]
      .every(b => b.classList.contains('msg-action')));

  const css = readSource('media', 'styles.css');
  const rowRule = /\.msg-actions\s*\{([^}]*)\}/.exec(css)?.[1] || '';
  check('the row takes real layout space rather than being positioned over the text',
    !/position:\s*absolute/.test(rowRule), rowRule.trim());
  // An assistant turn keeps appending bubbles and cards while it streams, so a
  // row inserted at creation time would end up mid-turn without this.
  check('…and orders itself last, however the article was assembled',
    /order:\s*\d/.test(rowRule), rowRule.trim());
  check('the actions are visible at rest, not hover-only — an action nobody finds is not a feature',
    /opacity:\s*0?\.[1-9]/.test(rowRule), rowRule.trim());
  check('no rule still positions the old floating buttons',
    !/msg-(copy|speak|rewind)-btn\s*\{/.test(css));

  buttons[0].click();
  buttons[1].click();
  const sent = w.sent.filter(m => m.type === 'rewindTo').map(m => m.index);
  check('the indexes match the history array the extension holds',
    JSON.stringify(sent) === '[0,2]', JSON.stringify(sent));

  // The panel decides nothing: no confirmation, no file question, no local
  // truncation. It asks, and the extension owns the consequences.
  check('the panel does not truncate anything itself',
    d.querySelectorAll('.message.user').length === 2);

  // Live messages continue the same count, or a rewind after a fresh turn
  // would name the wrong message.
  w.post({ type: 'start', model: 'test' });
  w.post({ type: 'chunk', text: 'streamed reply' });
  w.post({ type: 'done' });
  const w2 = run([{ type: 'restore', messages: [{ role: 'user', text: 'only one' }] }]);
  const only = [...w2.document.querySelectorAll('.msg-edit-btn')];
  only[0].click();
  check('a rebuilt transcript restarts the count at zero',
    w2.sent.filter(m => m.type === 'rewindTo')[0].index === 0);

  // The report, and the prompt handed back so re-asking is not retyping.
  const w3 = run([
    { type: 'restore', messages: [{ role: 'user', text: 'kept question' }] },
    { type: 'rewound', index: 0, files: 2, prompt: 'the question I rewound to' },
  ]);
  check('a rewind reports what happened', /Rewound/.test(w3.document.body.textContent));
  check('…including how many files were restored',
    /2 files restored/.test(w3.document.body.textContent), w3.document.body.textContent.slice(0, 200));
  check('the prompt is handed back to the composer, so re-asking is not retyping',
    w3.document.querySelector('#prompt').value === 'the question I rewound to');

  // …but never over something already typed.
  const w4 = run([{ type: 'restore', messages: [{ role: 'user', text: 'x' }] }]);
  w4.document.querySelector('#prompt').value = 'something I was already writing';
  w4.post({ type: 'rewound', index: 0, files: 0, prompt: 'the old question' });
  check('a draft in progress is never overwritten by the returned prompt',
    w4.document.querySelector('#prompt').value === 'something I was already writing');
  check('a rewind with no files says so without a file count',
    !/files restored/.test(w4.document.body.textContent.split('Rewound')[1] || ''));
}


// Row 1 was carrying the brand, the live status and nine controls, and had been
// wrapping to two lines on a normal-width sidebar for a while. The four that
// moved are the four that were never about the chat as a whole: they decide how
// the NEXT message is handled, which is a thing you settle beside the box you
// type it in.
//
// What this pins is the DIVISION, not the pixels — jsdom does not paint. A
// control drifting back to the title bar is the regression worth catching.
// The stylesheet is 4,000 lines maintained by hand beside a 6,000-line renderer,
// and nothing connected the two. It had accumulated 173 lines of rules for a
// tool-card design replaced by .activity-row, an eight-value border-radius
// "scale" whose two tokens (8px and 5px) described none of the values actually
// used, and 157 font-size literals against a single token. None of that is
// visible in a screenshot; all of it is why controls stopped matching.
function designSystemSuite() {
  console.log('\ndesign system: one scale, and nothing rendering-dead:');
  const css = readSource('media', 'styles.css');
  const rendered = readSource('media', 'main.js') + readSource('src', 'webview-html.js');

  // ── No rule may target a class the panel never renders. ────────────────
  // The catch is that some class names are BUILT — the syntax highlighter emits
  // '<span class="tok-' + kind + '">', so "tok-string" appears nowhere as a
  // literal while being entirely live. A class counts as rendered if its own
  // name appears, or if a prefix of it appears as a quoted fragment.
  const cssClasses = [...new Set([...css.matchAll(/\.([a-z][\w-]*)/g)].map(m => m[1]))];
  const builtPrefixes = [...new Set([...rendered.matchAll(/['"`]([a-z][\w-]*-)['"`+]/g)].map(m => m[1]))];
  const isLive = (cls) => rendered.includes(cls)
    || builtPrefixes.some(p => cls.startsWith(p) && cls.length > p.length);
  const dead = cssClasses.filter(c => !isLive(c));
  check('every CSS class targets something the panel can actually render',
    dead.length === 0, dead.slice(0, 12).join(', '));

  // ── The scales are named, and describe what is really used. ────────────
  const rawFont = [...css.matchAll(/font-size:\s*(\d+)px/g)].map(m => m[1] + 'px');
  // 16px and 22px are one use each: a token used once is noise, not a scale.
  const unexpectedFont = rawFont.filter(v => !['16px', '22px'].includes(v));
  check('font sizes come from the scale, not from eye',
    unexpectedFont.length === 0, [...new Set(unexpectedFont)].join(', '));

  const rawRadius = [...css.matchAll(/border-radius:\s*(\d+)px/g)].map(m => m[1] + 'px');
  const unexpectedRadius = rawRadius.filter(v => v !== '16px');
  check('corner radii come from the scale',
    unexpectedRadius.length === 0, [...new Set(unexpectedRadius)].join(', '));

  // A token nobody uses is drift waiting to happen, and a token used once is
  // not a scale — both were true of the pair this replaced.
  for (const tok of ['--fs-2xs', '--fs-xs', '--fs-sm', '--fs-md', '--fs-lg', '--fs-xl',
                     '--radius-sm', '--radius-md', '--radius', '--radius-pill']) {
    const declared = new RegExp('^\\s*' + tok + ':', 'm').test(css);
    const uses = (css.match(new RegExp('var\\(' + tok + '\\)', 'g')) || []).length;
    check(`${tok} is declared and actually used`, declared && uses > 0, `declared=${declared} uses=${uses}`);
  }

  // ── The one that started this: controls sharing a row share a radius. ──
  const radiusOf = (sel) => {
    const body = new RegExp('(^|\\})\\s*\\' + sel + '\\s*\\{([^}]*)\\}', 'm').exec(css)?.[2] || '';
    return /border-radius:\s*var\((--[\w-]+)\)/.exec(body)?.[1] || '(none)';
  };
  check('the chip and the mode selects in the composer row share one radius',
    radiusOf('.chip') === radiusOf('.select-compact') && radiusOf('.chip') !== '(none)',
    `chip=${radiusOf('.chip')} select=${radiusOf('.select-compact')}`);
}

function composerModesSuite() {
  console.log('\ncomposer modes: per-turn controls sit with the composer:');

  const w = createWebview();
  const d = w.document;

  // The context window moved back up beside the model: it is a property OF the
  // model, populated from whatever window the active one reports, so "Max ·
  // 256k ctx" is meaningless without the model it is the max for.
  const TURN_CONTROLS = ['#thinkingLevelSelect', '#approvalModeSelect', '#commandApprovalSelect'];
  for (const sel of TURN_CONTROLS) {
    const el = d.querySelector(sel);
    check(`${sel} exists`, Boolean(el));
    check(`${sel} sits in the composer, not the title bar`,
      Boolean(el?.closest('.composer-modes')) && !el?.closest('.topbar-row'), sel);
  }

  // Everything that stayed up top is either identity, live status, or an action
  // on the conversation as a whole — none of it changes what the next turn does.
  const CHAT_LEVEL = ['#memoryButton', '#undoButton', '#redoButton', '#newChatButton', '#settingsButton',
    // What you are working on, with what, and how much of it — one row.
    '#projectSelect', '#modelSelect', '#contextSelect'];
  for (const sel of CHAT_LEVEL) {
    const el = d.querySelector(sel);
    if (!el) continue; // not every build has every one; absence is not this test's business
    check(`${sel} stays in the title bar`, Boolean(el.closest('.topbar-row')), sel);
  }
  check('the token counter stays up top — it is status, not a control',
    Boolean(d.querySelector('#tokenCounter')?.closest('.topbar-info')));

  // Reading order: how much it may read, how hard to think, then what it may do
  // without asking — with the separator marking the point where the choices
  // start having consequences.
  const inGroup = [...d.querySelectorAll('.composer-modes > *')].map(e => e.id || e.className);
  check('the modes read in the order you would decide them',
    JSON.stringify(inGroup) === JSON.stringify([
      'thinkingLevelSelect', 'composer-modes-sep',
      'approvalModeSelect', 'commandApprovalSelect']), JSON.stringify(inGroup));
  check('a separator divides the two approval gates from the rest',
    d.querySelectorAll('.composer-modes-sep').length === 1);
  // The pairing that was split and is now not: a window size means nothing
  // without the model whose window it is.
  check('the context window sits with the model, not away from it',
    d.querySelector('#contextSelect')?.parentElement === d.querySelector('#modelSelect')?.parentElement);

  // The group sits between the file chips and the send controls — the gap that
  // was already empty in that row.
  const meta = d.querySelector('.input-meta');
  const order = [...meta.children].map(e => e.className.split(' ')[0]);
  check('the modes take the empty middle of the composer row',
    JSON.stringify(order) === JSON.stringify(['file-chips', 'composer-modes', 'composer-actions']),
    JSON.stringify(order));

  // Both rows have to survive a narrow sidebar by wrapping. Nothing here can be
  // allowed to clip off an edge, where it becomes unreachable rather than ugly.
  const css = readSource('media', 'styles.css');
  const metaRule = /\.input-meta\s*\{([^}]*)\}/.exec(css)?.[1] || '';
  check('the composer row wraps rather than crushing the send button',
    /flex-wrap:\s*wrap/.test(metaRule), metaRule.trim());
  // The group may POSITION the controls and must not restyle them. It briefly
  // did — overriding border-color without color, on top of a transparent
  // resting border — and the result was three identical controls rendering as
  // three different things depending on which happened to be hovered or
  // focused: gold text on a gold border, bright text on a visible border, and
  // muted text on no border at all. A second opinion about .select-compact is
  // the bug; the specific values it disagreed on are incidental.
  const modeOverrides = [...css.matchAll(/\.composer-modes\s+\.select-compact[^{]*\{([^}]*)\}/g)]
    .map(m => m[1]).join(' ');
  check('the composer modes do not restyle .select-compact — one control, one appearance',
    !/(^|;|\s)(color|background|background-color|border|border-color|font-size|height)\s*:/.test(modeOverrides),
    modeOverrides.trim() || '(no overrides, as intended)');

  // The same rule, enforced per-id: this is where it actually drifted. The
  // edits and thinking selects each carried their own gold/bold styling while
  // the commands select had none, so three identical controls read as two
  // accented and one muted (the mismatch that reported this). A per-id opinion
  // about a .select-compact is the same bug as a per-group one.
  const modeIdOverrides = ['thinkingLevelSelect', 'approvalModeSelect', 'commandApprovalSelect']
    .map(id => (new RegExp('#' + id + '\\s*\\{([^}]*)\\}').exec(css)?.[1] || ''))
    .join(' ');
  check('no composer-mode select restyles itself by id — they stay one appearance',
    !/(^|;|\s)(color|background|background-color|border|border-color|font-size|font-weight|letter-spacing|height|padding)\s*:/.test(modeIdOverrides),
    modeIdOverrides.trim() || '(no per-id overrides, as intended)');

  const modesRule = /\.composer-modes\s*\{([^}]*)\}/.exec(css)?.[1] || '';
  check('the modes group wraps too', /flex-wrap:\s*wrap/.test(modesRule));
  check('…and yields space before the file chips do',
    /flex:\s*0 1 auto/.test(modesRule) && /flex:\s*0 1 auto/.test(/\.file-chips\s*\{([^}]*)\}/.exec(css)?.[1] || ''));
  check('row 1 still wraps, having lost four controls but not the rest',
    /\.topbar-row1\s*\{[^}]*flex-wrap:\s*wrap/.test(css));

  // Still wired: moving an element must not detach its handler.
  const w2 = createWebview();
  w2.document.querySelector('#thinkingLevelSelect').value = 'fast';
  w2.document.querySelector('#thinkingLevelSelect').dispatchEvent(new w2.window.Event('change'));
  check('a moved control still reaches the extension',
    w2.sent.some(m => m.type === 'setThinkingLevel' && m.level === 'fast'),
    JSON.stringify(w2.sent.slice(-3)));

  w2.post({ type: 'approvalMode', mode: 'auto-approve', commandMode: 'ask-always' });
  check('…and still receives state from it',
    w2.document.querySelector('#approvalModeSelect').value === 'auto-approve'
    && w2.document.querySelector('#commandApprovalSelect').value === 'ask-always');
}

function planCardSuite() {
  console.log('\nplan card (declared beats inferred):');
  const w = run([{ type: 'start', model: 'test-model' }]);
  const d = w.document;

  const steps = (s) => [...d.querySelectorAll('.plan-step')].map(li => ({
    text: li.querySelector('.plan-step-text').textContent,
    state: li.classList.contains('done') ? 'done' : li.classList.contains('active') ? 'active' : 'pending',
  }));

  w.post({ type: 'planUpdate', steps: [
    { step: 'Read the auth module', status: 'done' },
    { step: 'Patch the retry', status: 'in_progress' },
    { step: 'Run the tests', status: 'pending' },
  ] });

  check('a declared plan renders one card', d.querySelectorAll('.plan-card').length === 1);
  check('…with every step in its declared state',
    JSON.stringify(steps()) === JSON.stringify([
      { text: 'Read the auth module', state: 'done' },
      { text: 'Patch the retry', state: 'active' },
      { text: 'Run the tests', state: 'pending' },
    ]), JSON.stringify(steps()));
  check('…and a header that counts progress rather than just steps',
    /1\/3 done/.test(d.querySelector('.plan-card-header').textContent));

  // A revised plan updates in place. A trail of superseded copies down the
  // transcript is exactly what makes a plan card useless.
  w.post({ type: 'planUpdate', steps: [
    { step: 'Read the auth module', status: 'done' },
    { step: 'Patch the retry', status: 'done' },
    { step: 'Run the tests', status: 'in_progress' },
  ] });
  check('a revised plan updates the same card, it does not append another',
    d.querySelectorAll('.plan-card').length === 1);
  check('…and moves the steps to their new states',
    steps()[1].state === 'done' && steps()[2].state === 'active');
  check('…and the header follows', /2\/3 done/.test(d.querySelector('.plan-card-header').textContent));

  // A verify step marked done with no passing check after the last edit.
  w.post({ type: 'planUpdate', steps: [
    { step: 'Read the auth module', status: 'done' },
    { step: 'Patch the retry', status: 'done' },
    { step: 'Run the tests', status: 'done', unverified: true },
  ] });
  const lastStep = () => d.querySelectorAll('.plan-step')[2];
  check('an unverified step is labelled so',
    lastStep().classList.contains('unverified') && /unverified/.test(lastStep().querySelector('.plan-step-unverified')?.textContent || ''));
  check('…and only that one', d.querySelectorAll('.plan-step-unverified').length === 1);
  w.post({ type: 'planUpdate', steps: [
    { step: 'Read the auth module', status: 'done' },
    { step: 'Patch the retry', status: 'done' },
    { step: 'Run the tests', status: 'in_progress' },
  ] });
  check('the label goes once the step is no longer flagged', d.querySelectorAll('.plan-step-unverified').length === 0);

  // The iteration counter must not overwrite what the model actually said.
  w.post({ type: 'stepProgress', step: 2, max: 100 });
  check('the tool-iteration guess no longer moves a declared plan',
    steps()[1].state === 'done' && steps()[2].state === 'active', JSON.stringify(steps()));

  // Nor may the prose scraper.
  w.post({ type: 'chunk', text: '**Plan:**\n1. something else entirely\n2. and another\n\n' });
  check('the prose scraper no longer replaces a declared plan',
    d.querySelectorAll('.plan-card').length === 1 && steps().length === 3);

  // An incomplete plan is stated in the panel too.
  w.post({ type: 'planIncomplete', note: 'Plan incomplete — 2/3 steps done. Still open: Run the tests.' });
  const sys = [...d.querySelectorAll('.system-message, .message.system')].map(e => e.textContent).join(' ');
  check('an incomplete plan is stated in the panel', /Plan incomplete/.test(sys + d.body.textContent));

  // A new turn starts clean — the previous turn's plan must not look like this
  // one's, which is the whole reason resetPlanCard exists.
  w.post({ type: 'start', model: 'test-model' });
  w.post({ type: 'stepProgress', step: 3, max: 100 });
  check('a new turn does not inherit the previous plan card as authoritative',
    d.querySelectorAll('.plan-card').length === 1);

  // Models that never call update_plan keep the old behaviour rather than
  // losing the card entirely.
  w.post({ type: 'chunk', text: '**Plan:**\n1. read it\n2. fix it\n\n' });
  check('a model that only writes prose still gets a card', d.querySelectorAll('.plan-card').length === 2);
  const latest = [...d.querySelectorAll('.plan-card')].pop();
  check('…scraped from its prose', /read it/.test(latest.textContent) && /fix it/.test(latest.textContent));

  // Restoring a chat replays the plan the turn ended with.
  const w2 = run([{ type: 'restore', messages: [
    { role: 'user', text: 'do the thing' },
    { role: 'assistant', text: 'Done.', meta: { plan: [
      { step: 'first', status: 'done' }, { step: 'second', status: 'done' }] } },
  ] }]);
  const restored = w2.document.querySelectorAll('.plan-card');
  check('a restored chat replays the plan its turn ended with', restored.length === 1, restored.length);
  check('…with the states it ended in',
    [...w2.document.querySelectorAll('.plan-step')].every(li => li.classList.contains('done')));

  // A model-declared plan the turn ended WITHOUT finishing must NOT be force-
  // completed just because the turn succeeded — that struck every step through
  // while the header still read "0/3 done", a plan that looked done without the
  // work being done (the reported bug). Its declared statuses are the truth.
  const w3 = run([{ type: 'start', model: 'test-model' }]);
  w3.post({ type: 'planUpdate', steps: [
    { step: 'Read the sources', status: 'pending' },
    { step: 'Fix bug #1', status: 'pending' },
    { step: 'Run the tests', status: 'pending' },
  ] });
  w3.post({ type: 'done' });
  const w3steps = [...w3.document.querySelectorAll('.plan-step')];
  check('plan: a declared plan left at 0 done is NOT force-completed when the turn ends',
    w3steps.length === 3 && w3steps.every(li => !li.classList.contains('done')),
    w3steps.map(li => li.className).join(' | '));
  check('plan: …and the header still reads 0/3, not a phantom completion',
    /0\/3 done/.test(w3.document.querySelector('.plan-card-header')?.textContent || ''),
    w3.document.querySelector('.plan-card-header')?.textContent);
  w3.close();

  // The INFERRED plan (no update_plan, scraped from prose) still completes on a
  // successful finish — it never reported progress, so the finish is all there is.
  const w4 = run([{ type: 'start', model: 'test-model' }]);
  w4.post({ type: 'chunk', text: '**Plan:**\n1. read it\n2. fix it\n\n' });
  w4.post({ type: 'done' });
  const w4steps = [...w4.document.querySelectorAll('.plan-step')];
  check('plan: an inferred (prose) plan IS still marked done on a successful finish',
    w4steps.length > 0 && w4steps.every(li => li.classList.contains('done')),
    w4steps.map(li => li.className).join(' | '));
  w4.close();
}

function iconSuite() {
  console.log('\nicons: bundled SVG, theme-following, no emoji left:');

  const w = createWebview();
  const d = w.document;

  const sprite = d.querySelector('#iconSprite');
  check('the sprite is embedded in the document', Boolean(sprite));
  check('…exactly once — a second copy would duplicate every id',
    d.querySelectorAll('#iconSprite').length === 1);
  check('…and is hidden, so it takes no space at the top of the panel',
    /display:\s*none/.test(sprite?.getAttribute('style') || ''));

  // Symbol ids carry an `i-` prefix so they cannot collide with any other id in
  // the document; the names the call sites use are the bare ones.
  const defined = new Set([...d.querySelectorAll('#iconSprite symbol')]
    .map(s => (s.getAttribute('id') || '').replace(/^i-/, '')));
  check('the sprite defines icons', defined.size >= 30, String(defined.size));

  // Every name used anywhere must exist in the sprite. This is the test that
  // earns its keep: `icon('closee')` throws nothing, logs nothing, and simply
  // draws an empty box where a control's only label should be.
  const mainSrc = readSource('media', 'main.js');
  const htmlSrc = readSource('src', 'webview-html.js');
  const used = new Set();
  for (const src of [mainSrc, htmlSrc]) {
    for (const m of src.matchAll(/\bicon\('([a-z0-9-]+)'/g)) used.add(m[1]);
    for (const m of src.matchAll(/#i-([a-z0-9-]+)/g)) used.add(m[1]);
  }
  const unresolved = [...used].filter(n => !defined.has(n));
  check('every icon name used resolves to a symbol in the sprite',
    unresolved.length === 0, unresolved.join(', '));
  check('…and enough names are actually in use for that to mean something',
    used.size >= 20, String(used.size));

  // The whole point of leaving emoji behind: an icon takes the colour and size
  // of the text it sits in, so it follows the theme like everything else.
  const css = readSource('media', 'styles.css');
  const iconRule = /\.icon\s*\{([^}]*)\}/.exec(css)?.[1] || '';
  check('icons are filled with currentColor, so they follow the theme',
    /fill:\s*currentColor/.test(iconRule), iconRule.trim());
  check('…and sized in em, so they follow the text they label',
    /width:\s*1em/.test(iconRule) && /height:\s*1em/.test(iconRule));

  // Emoji creeping back in would be invisible until someone opened the panel on
  // a light theme or a machine with different emoji fonts. Comments are allowed
  // to mention them (several explain this very change); rendered strings are not.
  // Arrows (U+2190-21FF) are deliberately NOT listed: "Ctrl+Shift+P → Reload
  // Window" is prose, not an icon, and an SVG in the middle of a sentence would
  // be the wrong fix for it.
  const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2900}-\u{2AFF}\u{2B00}-\u{2BFF}]/u;
  const offenders = [];
  for (const [name, src] of [['media/main.js', mainSrc], ['src/webview-html.js', htmlSrc]]) {
    src.split('\n').forEach((line, i) => {
      const code = line.replace(/^\s*(\/\/|\*|<!--).*$/, '').split('//')[0];
      if (EMOJI.test(code)) offenders.push(`${name}:${i + 1}`);
    });
  }
  check('no emoji left in the markup or the rendered strings',
    offenders.length === 0, offenders.slice(0, 6).join(', '));

  // The icon-spacing rules name containers by class. A container that gets
  // renamed leaves a rule that matches nothing — invisible in a screenshot,
  // and it reads as a wobble in the spacing rather than as a bug — so every
  // class those rules mention has to exist somewhere that renders an icon.
  const spacingSelectors = [...css.matchAll(/\.([a-z-]+) \.icon[,{]/g)].map(m => m[1]);
  const rendered = mainSrc + htmlSrc;
  const dead = [...new Set(spacingSelectors)].filter(cls => !rendered.includes(cls));
  check('every icon-spacing rule names a container the panel really renders',
    dead.length === 0, dead.join(', '));
  check('…and there are rules for both sides, leading and trailing',
    /margin-right:\s*0\.4em/.test(css) && /margin-left:\s*0\.4em/.test(css));

  // A slash command from a repository can name its own icon, and that name
  // reaches an href — so it is sanitised rather than trusted.
  w.post({ type: 'slashCommands', commands: [
    { cmd: '/evil', label: 'Evil', desc: 'x', prompt: 'p', custom: true,
      iconName: 'close"/><script>bad()</script><x y="' }] });
  const p = d.querySelector('#prompt');
  p.value = '/';
  p.dispatchEvent(new w.window.Event('input'));
  check('an icon name from a repo file cannot break out of the attribute',
    d.querySelectorAll('#slashDropdown script').length === 0);
  w.close();

  // Built-ins: every one of them must name an icon that exists, or the command
  // menu — the feature most people meet first — draws a column of blanks.
  const listed = [...mainSrc.matchAll(/iconName:\s*'([a-z0-9-]+)'/g)].map(m => m[1]);
  check('every built-in slash command names a real icon',
    listed.length >= 15 && listed.every(n => defined.has(n)),
    listed.filter(n => !defined.has(n)).join(', ') || String(listed.length));

  // Provenance: Font Awesome Free is CC BY 4.0, which requires attribution.
  const icons = readSource('src', 'icons.js');
  check('the generated icon file carries its Font Awesome attribution',
    /Font Awesome Free/.test(icons) && /CC BY 4\.0/.test(icons));
  check('…and the README does too, where a reader of the repo will see it',
    /Font Awesome/.test(readSource('README.md')));
  check('the icon file is generated, and says so',
    /GENERATED by tools\/build-icons\.js/.test(icons));
}

// ── The running-task dock ───────────────────────────────────────────────────
// A dev server announces itself as a card where it was started, and the
// transcript scrolls. Twenty replies later the server is still up and both its
// status and its Stop button are somewhere above the fold, so the only way to
// stop one you had forgotten was to hunt for the card. The dock mirrors what is
// running, immediately above the composer, and empties itself as things end.
function taskDockSuite() {
  console.log('\ntask dock: anything still running stays above the composer:');

  const w = createWebview();
  const d = w.document;
  const el = d.querySelector('#taskDock');
  const rows = () => [...el.querySelectorAll('.task-dock-row')];
  const names = () => rows().map(r => r.querySelector('.task-dock-name').textContent);

  check('the dock is out of the way when nothing is running', el.hidden === true);

  w.post({ type: 'runProjectStart', projectName: 'my-app', command: 'npm run dev' });
  check('a starting dev server appears in the dock', el.hidden === false && names().join() === 'my-app');
  check('…showing the command it is running',
    rows()[0].querySelector('.task-dock-detail').textContent === 'npm run dev');
  check('…and marked as not yet up',
    !rows()[0].querySelector('.task-dock-dot').classList.contains('ready'));
  check('…with its own Stop button',
    rows()[0].querySelector('.task-dock-stop').title === 'Stop server');

  w.post({ type: 'runProjectReady', url: 'http://localhost:5173/my-app/' });
  check('once live, the dock shows the URL rather than the command',
    rows()[0].querySelector('.task-dock-detail').textContent === 'http://localhost:5173/my-app/');
  check('…and the status light turns',
    rows()[0].querySelector('.task-dock-dot').classList.contains('ready'));

  // A second kind of running thing shares the dock.
  w.post({ type: 'bgProcessOutput', id: 'watcher', chunk: 'building…' });
  check('a background process joins it', names().join() === 'my-app,watcher');
  check('…with the stop action that belongs to a process',
    rows()[1].querySelector('.task-dock-stop').title === 'Stop process');

  // The dock is a control, not just a readout.
  rows()[0].querySelector('.task-dock-stop').click();
  check('Stop in the dock asks the extension to stop that server',
    w.sent.some(m => m.type === 'stopRunProject'));
  check('…and the button cannot be pressed twice while that is in flight',
    rows()[0].querySelector('.task-dock-stop').disabled === true);

  w.post({ type: 'runProjectStopped', exitCode: 0 });
  check('a stopped server leaves the dock', names().join() === 'watcher');
  check('…but its card stays in the conversation, where it happened',
    d.querySelectorAll('.run-project-card').length === 1);

  w.post({ type: 'bgProcessDone', id: 'watcher', exitCode: 0 });
  check('with nothing running the dock hides again',
    el.hidden === true && rows().length === 0);
  w.close();

  // Clicking a row is how you get from "something is running" to "what has it
  // been doing" — the card is the log, the dock is only the handle.
  const w2 = createWebview();
  const d2 = w2.document;
  w2.post({ type: 'runProjectStart', projectName: 'my-app', command: 'npm run dev' });
  d2.querySelector('.task-dock-label').click();
  check('clicking the row marks the card it belongs to',
    d2.querySelectorAll('.run-project-card.outline-target').length === 1);
  w2.close();

  // The rows point at cards. Replacing the transcript detaches every one of
  // them, so a row left behind would scroll nowhere at all.
  const w3 = createWebview();
  const d3 = w3.document;
  w3.post({ type: 'runProjectStart', projectName: 'my-app', command: 'npm run dev' });
  w3.post({ type: 'restore', messages: [{ role: 'user', text: 'different chat' }] });
  check('switching chats empties the dock rather than stranding a row',
    d3.querySelector('#taskDock').hidden === true);
  w3.close();

  // A process can outlive the window that started it (navy.persistBackgroundProcesses).
  // Navy records each one under a task path — navy/<project>/<task> — so on
  // reopen it can say WHICH task is still running, not just that some pid is.
  // Before this, the only sign was a notification at startup: dismiss it, or
  // miss it while the window was still loading, and nothing anywhere said a
  // dev server was still up.
  const w4 = createWebview();
  const d4 = w4.document;
  w4.post({ type: 'restoredProcesses', root: 'E:/my-app', processes: [
    { taskPath: 'navy/my-app/dev-server', id: '__run_project__', label: 'my-app',
      command: 'npm run dev', url: 'http://localhost:5173/', pid: 123 },
    { taskPath: 'navy/my-app/tsc-watch', id: 'tsc-watch', label: 'tsc-watch',
      command: 'tsc -w', url: '', pid: 456 },
  ] });
  const r4 = () => [...d4.querySelectorAll('.task-dock-row')];
  check('a process from a previous session appears on reopen', r4().length === 2);
  check('…marked as predating this window',
    r4().every(r => r.classList.contains('restored')));
  check('…and saying so in words, not only by colour',
    /previous session/i.test(r4()[0].querySelector('.task-dock-tag')?.textContent || ''));
  check('a recovered dev server still knows its address',
    r4()[0].querySelector('.task-dock-detail').textContent === 'http://localhost:5173/');
  check('…and offers to open it', Boolean(r4()[0].querySelector('.task-dock-open')));
  check('one without a URL shows its command instead, and offers no Open',
    r4()[1].querySelector('.task-dock-detail').textContent === 'tsc -w'
    && !r4()[1].querySelector('.task-dock-open'));
  check('each offers its log — the only record of it that survived',
    r4().every(r => r.querySelector('.task-dock-log')));

  // These belong to the project, not to a conversation.
  w4.post({ type: 'restore', messages: [{ role: 'user', text: 'a different chat' }] });
  check('switching chats does NOT retire a recovered process',
    d4.querySelectorAll('.task-dock-row').length === 2);

  // Stopping one names the task path — the webview never gets to name a pid.
  r4()[0].querySelector('.task-dock-stop').click();
  const stopMsg = w4.sent.find(m => m.type === 'stopRestoredProcess');
  check('Stop asks by task path, not by pid',
    stopMsg && stopMsg.taskPath === 'navy/my-app/dev-server' && stopMsg.pid === undefined,
    JSON.stringify(stopMsg));
  check('…and names the project it belongs to', stopMsg.root === 'E:/my-app');
  r4()[0].querySelector('.task-dock-log').click();
  check('Log asks for that task path too',
    w4.sent.some(m => m.type === 'showRestoredLog' && m.taskPath === 'navy/my-app/dev-server'));

  w4.post({ type: 'restoredProcesses', root: 'E:/my-app', processes: [] });
  check('once the extension confirms none are left, the dock goes',
    d4.querySelector('#taskDock').hidden === true);
  w4.close();

  // The dock takes real height instead of floating: the composer must still be
  // reachable, and the last line of a reply must not end up behind it.
  const css = readSource('media', 'styles.css');
  const rule = /\.task-dock\s*\{([^}]*)\}/.exec(css)?.[1] || '';
  check('the dock is laid out in the flow, not floated over the transcript',
    !/position:\s*(?:absolute|fixed)/.test(rule), rule.trim());
  check('…and is capped so it cannot push the composer off a short panel',
    /max-height/.test(rule) && /overflow-y:\s*auto/.test(rule), rule.trim());
}

// ── Cancelling a queued prompt ──────────────────────────────────────────────
// A prompt typed while Navy is working sits in the queue, sometimes for
// minutes, and used to be unstoppable: the transcript showed it as if sent and
// the only way out was Stop, which killed the running turn too. These drive the
// real send path and the real message protocol.
function queueCancelSuite() {
  console.log('\nqueue: a queued prompt can be taken back:');

  // Sending while a turn is running: the prompt goes out with an id, and the
  // bubble only gets its Cancel row once the extension confirms it is queued.
  let w = createWebview();
  let d = w.document;
  // While a turn runs the send BUTTON is the Stop button, so Enter in the
  // composer is the real way a prompt gets queued — drive that. Reads w/d on
  // each call because the suite rebuilds them for each scenario.
  const send = (text) => {
    const p = d.querySelector('#prompt');
    p.value = text;
    p.dispatchEvent(new w.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  };

  w.post({ type: 'start' });
  send('second thing');
  const ask = w.sent.filter(m => m.type === 'ask').pop();
  check('the send carries an id the extension can queue it under',
    Boolean(ask && ask.queueId), JSON.stringify(ask));
  check('no Cancel appears before the extension says it was queued',
    d.querySelectorAll('.msg-queue-cancel').length === 0);

  w.post({ type: 'queued', id: ask.queueId, position: 1 });
  const cancelBtn = d.querySelector('.msg-queue-cancel');
  check('once queued, the bubble carries a Cancel button', Boolean(cancelBtn));
  check('…on the queued message itself, not the topbar',
    d.querySelector('.message.user.is-queued .msg-queue-cancel') !== null);
  check('…labelled for a screen reader too',
    cancelBtn.getAttribute('aria-label') === 'Cancel queued message');
  check('…and it is visible without hovering (no hover-only rule for it)',
    !readSource('media', 'styles.css').match(/:hover\s+\.msg-queue-cancel/));
  check('the topbar still counts what is waiting',
    d.querySelector('#queuedBadge').textContent === '1 queued');

  // Clicking asks the extension; nothing is resolved locally, because only the
  // extension knows whether the turn has already picked the prompt up.
  cancelBtn.click();
  check('clicking asks the extension to cancel that id',
    w.sent.some(m => m.type === 'cancelQueued' && m.id === ask.queueId));
  check('…and the button cannot be clicked twice while that is in flight',
    cancelBtn.disabled === true);
  check('the message is NOT removed on click alone',
    d.querySelectorAll('.message.user').length === 1);

  w.post({ type: 'queueCancelled', id: ask.queueId, ok: true, remaining: 0 });
  check('confirmed: the bubble stays — the words are the user\'s own',
    d.querySelectorAll('.message.user').length === 1);
  check('…but is marked cancelled, so the transcript never implies it was sent',
    d.querySelector('.message.user.is-cancelled') !== null);
  check('…and says so in words, not just a colour',
    /Cancelled/.test(d.querySelector('.msg-queue-tag.cancelled')?.textContent || ''));
  check('…with no Cancel button left to press',
    d.querySelectorAll('.msg-queue-cancel').length === 0);
  check('the badge clears when nothing is left waiting',
    d.querySelector('#queuedBadge').style.display === 'none');

  // A cancelled prompt never became a turn, so it is not a navigation target.
  d.querySelector('#outlineButton').click();
  check('the outline does not offer a jump to a message that was never sent',
    d.querySelectorAll('.outline-row').length === 0,
    String(d.querySelectorAll('.outline-row').length));
  w.close();

  // Losing the race: the turn picked the prompt up between click and handler.
  w = createWebview();
  d = w.document;
  w.post({ type: 'start' });
  send('too late');
  const lateId = w.sent.filter(m => m.type === 'ask').pop().queueId;
  w.post({ type: 'queued', id: lateId, position: 1 });
  d.querySelector('.msg-queue-cancel').click();
  w.post({ type: 'queueCancelled', id: lateId, ok: false, remaining: 0 });
  check('a prompt that already started is not marked cancelled',
    d.querySelector('.message.user.is-cancelled') === null);
  check('…and its dead Cancel button goes away rather than lying',
    d.querySelectorAll('.msg-queue-cancel').length === 0);
  w.close();

  // Draining: the prompt starts running, so there is nothing left to cancel.
  w = createWebview();
  d = w.document;
  w.post({ type: 'start' });
  send('runs next');
  const runId = w.sent.filter(m => m.type === 'ask').pop().queueId;
  w.post({ type: 'queued', id: runId, position: 1 });
  w.post({ type: 'queueDrained', id: runId, remaining: 0 });
  check('a prompt that starts running loses its Cancel button',
    d.querySelectorAll('.msg-queue-cancel').length === 0);
  check('…and is a normal sent message again, not a cancelled one',
    d.querySelector('.message.user.is-cancelled') === null &&
    d.querySelector('.message.user.is-queued') === null);
  w.close();

  // The same drain, in the order the extension REALLY sends it: the turn's
  // finally block posts 'done' first and drains the queue only afterwards. Any
  // state the webview discards on 'done' is therefore gone before the drain
  // refers to it — which is precisely how a Cancel button came to outlive its
  // prompt and sit on a finished turn forever, with nothing left to cancel.
  w = createWebview();
  d = w.document;
  w.post({ type: 'start' });
  send('runs after done');
  const doneId = w.sent.filter(m => m.type === 'ask').pop().queueId;
  w.post({ type: 'queued', id: doneId, position: 1 });
  w.post({ type: 'done' });
  check('a queued prompt keeps its Cancel button when the turn ahead finishes '
    + '— it has not run yet, so it can still be taken back',
    d.querySelectorAll('.msg-queue-cancel').length === 1);
  w.post({ type: 'queueDrained', id: doneId, remaining: 0 });
  check('…and loses it once the drain starts it, even after that done',
    d.querySelectorAll('.msg-queue-cancel').length === 0);
  w.post({ type: 'start' });
  check('…leaving no queue row behind on the finished turn',
    d.querySelectorAll('.msg-queue-row').length === 0);
  w.post({ type: 'done' });
  check('…and none after the whole exchange ends',
    d.querySelectorAll('.msg-queue-row').length === 0);
  w.close();

  // Stop drops the whole queue. Those bubbles must not keep posing as sent.
  w = createWebview();
  d = w.document;
  w.post({ type: 'start' });
  send('first queued');
  const idA = w.sent.filter(m => m.type === 'ask').pop().queueId;
  send('second queued');
  const idB = w.sent.filter(m => m.type === 'ask').pop().queueId;
  w.post({ type: 'queued', id: idA, position: 1 });
  w.post({ type: 'queued', id: idB, position: 2 });
  check('two waiting prompts, two Cancel buttons',
    d.querySelectorAll('.msg-queue-cancel').length === 2);
  check('the badge counts both', d.querySelector('#queuedBadge').textContent === '2 queued');
  w.post({ type: 'queueCleared', ids: [idA, idB], remaining: 0 });
  check('Stop marks every dropped prompt, rather than leaving them looking sent',
    d.querySelectorAll('.message.user.is-cancelled').length === 2,
    String(d.querySelectorAll('.message.user.is-cancelled').length));
  check('…and clears the badge', d.querySelector('#queuedBadge').style.display === 'none');
  w.close();

  // The backend dying is the one case with nothing left to announce the queue's
  // fate: those prompts will never be sent, and no queueCleared is coming. The
  // watchdog's recovery has to retire them itself, or the panel shows Cancel
  // buttons for prompts nothing is holding. Called directly — the real trigger
  // is four minutes of silence.
  w = createWebview();
  d = w.document;
  w.post({ type: 'start' });
  send('never runs');
  const deadId = w.sent.filter(m => m.type === 'ask').pop().queueId;
  w.post({ type: 'queued', id: deadId, position: 1 });
  w.window.busyRecovery();
  check('a dead backend marks its queued prompts cancelled, not still-waiting',
    d.querySelectorAll('.message.user.is-cancelled').length === 1);
  check('…and leaves no Cancel button for a prompt nothing is holding',
    d.querySelectorAll('.msg-queue-cancel').length === 0);
  check('…and clears the count', d.querySelector('#queuedBadge').style.display === 'none');
  w.close();

  // The webview's idea of "busy" is not the extension's. The extension goes
  // busy at the top of a turn and only posts 'start' hundreds of lines later,
  // after the repo map and retrieval — seconds, on a large project. A prompt
  // sent in THAT window is genuinely queued, so it must still get its handle;
  // the first version only remembered sends made while the webview already
  // believed it was busy, which left these with no tag, no Cancel button, and
  // nothing for Stop to mark afterwards.
  w = createWebview();
  d = w.document;
  send('sent before start arrives');   // no 'start' posted yet — webview thinks idle
  const earlyId = w.sent.filter(m => m.type === 'ask').pop().queueId;
  w.post({ type: 'queued', id: earlyId, position: 1 });
  check('a prompt queued before the turn announces itself still gets a Cancel button',
    d.querySelectorAll('.msg-queue-cancel').length === 1);
  w.post({ type: 'queueCleared', ids: [earlyId], remaining: 0 });
  check('…and Stop can still mark it, rather than leaving it looking sent',
    d.querySelectorAll('.message.user.is-cancelled').length === 1);
  w.close();

  // A prompt can be queued TWICE: the drain hands it to askNavy a tick later,
  // and if another turn has begun by then it goes back in the queue. It carries
  // its id both times, so the bubble has to be re-markable after being cleared.
  w = createWebview();
  d = w.document;
  w.post({ type: 'start' });
  send('queued, drained, queued again');
  const againId = w.sent.filter(m => m.type === 'ask').pop().queueId;
  w.post({ type: 'queued', id: againId, position: 1 });
  w.post({ type: 'done' });
  w.post({ type: 'queueDrained', id: againId, remaining: 0 });
  check('cleared on drain', d.querySelectorAll('.msg-queue-cancel').length === 0);
  w.post({ type: 'queued', id: againId, position: 1 });
  check('a re-queued prompt gets its Cancel button back',
    d.querySelectorAll('.msg-queue-cancel').length === 1);
  check('…on the same bubble, not a second one',
    d.querySelectorAll('.message.user').length === 1);
  w.close();

  // Every bubble carries an id now, so what keeps an ordinary message plain is
  // that nothing ever says it was queued — a 'queued' event naming some OTHER
  // id must not decorate it.
  w = createWebview();
  d = w.document;
  send('not busy');
  w.post({ type: 'queued', id: 'some-other-id', position: 1 });
  check('an idle send grows no queue row',
    d.querySelectorAll('.msg-queue-row').length === 0);
  w.close();
}

// ── Indented code fences ────────────────────────────────────────────────────
// A fenced block had to begin hard against the left margin. One leading space
// stopped it being a code block at all — and a block written inside a list item
// is always indented, to the list's content column, so the commonest shape in an
// instruction list rendered as a paragraph with its fences shown literally. It
// looked flush-left in the panel only because HTML collapses leading whitespace,
// which is what made it read as "code fences are broken" rather than "indented
// ones are".
function indentedFenceSuite() {
  console.log('\nmarkdown: a fence works wherever it is indented to:');

  const F = '`'.repeat(3);
  const render = (md) => {
    const w = createWebview();
    w.post({ type: 'start' });
    w.post({ type: 'chunk', text: md });
    w.post({ type: 'done' });
    const card = w.document.querySelector('.code-block');
    const out = {
      cards: w.document.querySelectorAll('.code-block').length,
      literal: [...w.document.querySelectorAll('.message-bubble')]
        .some((b) => b.textContent.includes(F)),
      code: card ? card.querySelector('code').textContent : null,
    };
    w.close();
    return out;
  };

  const body = 'call build.bat';
  const cases = [['flush left', ''], ['one space', ' '], ['three spaces', '   '],
    ['four spaces', '    '], ['a tab', '\t']];
  for (const [name, pad] of cases) {
    const md = 'Run:\n\n' + pad + F + 'cmd\n' + pad + body + '\n' + pad + F + '\n';
    const r = render(md);
    check('a fence indented by ' + name + ' still makes a card', r.cards === 1, JSON.stringify(r));
    check(' …with the list indentation stripped off the code', r.code === body, JSON.stringify(r.code));
  }

  // The shape from the report: a block inside a numbered instruction list.
  const listed = render('1. **Build it:**\n   1. Open a terminal.\n   2. Run:\n\n'
    + '   ' + F + 'cmd\n   cd /d c:\\tmp\n   call build.bat\n   ' + F + '\n');
  check('a block inside a list item is a card, not a paragraph', listed.cards === 1,
    JSON.stringify(listed));
  check(' …and no fence is left showing as text', !listed.literal);
  check(' …and the command keeps its backslashes', listed.code.includes('c:\\tmp'),
    JSON.stringify(listed.code));

  // Indentation INSIDE the block belongs to the code and must survive.
  const nested = render('1. Run:\n\n   ' + F + 'js\n   function f() {\n'
    + '     return 1;\n   }\n   ' + F + '\n');
  check('indentation within the block is preserved',
    nested.code === 'function f() {\n  return 1;\n}', JSON.stringify(nested.code));

  // The closing fence need not sit at the opening indent.
  const ragged = render('Run:\n\n   ' + F + 'cmd\n   ' + body + '\n' + F + '\n');
  check('a closing fence at a different indent still closes the block',
    ragged.cards === 1 && !ragged.literal, JSON.stringify(ragged));

  // The fence length is capped so this stays linear — a long backtick run once
  // froze the renderer for 14.5 seconds. Relaxing the indent must not undo that.
  const t0 = Date.now();
  render('`'.repeat(160000));
  const ms = Date.now() - t0;
  check('a 160k-backtick run still renders in well under a second', ms < 1000, ms + 'ms');
}

// A pipe inside a table cell — in inline code, escaped, or just an unescaped one
// the model forgot — used to split the row into phantom narrow columns, which is
// what shattered the real report's version-range table into unreadable slivers.
function tableSuite() {
  console.log('\nmarkdown tables: a pipe in a cell must not shatter the layout:');
  const render = (md) => {
    const w = createWebview();
    w.post({ type: 'restore', messages: [{ role: 'assistant', text: md }] });
    const table = w.document.querySelector('.message-bubble table');
    return {
      cols: table ? table.querySelectorAll('thead th').length : 0,
      rows: table ? [...table.querySelectorAll('tbody tr')].map(tr => [...tr.querySelectorAll('td')].map(td => td.textContent)) : [],
      w,
    };
  };

  let r = render('| Check | Result |\n| --- | --- |\n| JSON | Valid |\n| Deps | 33 packages |');
  check('table: a plain table has exactly the header\'s column count', r.cols === 2, 'cols=' + r.cols);
  check('table: every body row has that many cells too',
    r.rows.length === 2 && r.rows.every(row => row.length === 2), JSON.stringify(r.rows));
  r.w.close();

  // The reported bug: a pipe inside an inline-code span is not a delimiter.
  r = render('| Check | Result |\n| --- | --- |\n| Engines | `>=22.12.0 | ^2.12.0` chain |');
  check('table: a pipe inside inline code does not add a column', r.cols === 2 && r.rows[0]?.length === 2, JSON.stringify(r.rows));
  check('table: …and the piped content survives in the one cell',
    />=22\.12\.0/.test(r.rows[0]?.[1] || '') && /\^2\.12\.0/.test(r.rows[0]?.[1] || ''), JSON.stringify(r.rows[0]));
  r.w.close();

  // An escaped pipe is a literal pipe in the cell, not a delimiter.
  r = render('| A | B |\n| --- | --- |\n| x | a \\| b \\| c |');
  check('table: an escaped pipe stays in the cell, not a new column', r.cols === 2 && r.rows[0]?.length === 2, JSON.stringify(r.rows));
  check('table: …and renders as a literal pipe', /a \| b \| c/.test(r.rows[0]?.[1] || ''), JSON.stringify(r.rows[0]));
  r.w.close();

  // A row with MORE unescaped pipes than the header folds the overflow into the
  // last cell instead of spilling into phantom columns (GFM-ish, and legible).
  r = render('| A | B |\n| --- | --- |\n| x | >=22 | ^2 | >=23 |');
  check('table: an over-long row is clamped to the header column count', r.cols === 2 && r.rows[0]?.length === 2, JSON.stringify(r.rows));
  check('table: …with the overflow folded into the last cell, not lost',
    /\^2/.test(r.rows[0]?.[1] || '') && />=23/.test(r.rows[0]?.[1] || ''), JSON.stringify(r.rows[0]));
  r.w.close();

  // A wide table is allowed to grow past the panel and scroll, rather than a
  // hard width:100% cramming every column to a few characters.
  const css = require('fs').readFileSync(require('path').join(__dirname, '..', 'media', 'styles.css'), 'utf8');
  const tableRule = /\.message-bubble table\s*\{([^}]*)\}/.exec(css)?.[1] || '';
  check('table: styling lets a wide table scroll, not crush its columns',
    /width:\s*auto/.test(tableRule) && /min-width:\s*100%/.test(tableRule), tableRule.trim());
}

orderingSuite();
themeTokenSuite();
settingsPanelSuite();
noModelsSuite();
keyboardSuite();
labellingSuite();
liveRegionSuite();
searchSuite();
jumpLatestSuite();
outlineSuite();
msgStepSuite();
scrollArrowInsetSuite();
commandApprovalSuite();
fileChipSuite();
designSystemSuite();
composerModesSuite();
planCardSuite();
messageTimeSuite();
rewindControlSuite();
iconSuite();
taskDockSuite();
queueCancelSuite();
indentedFenceSuite();
slashCommandSuite();
terminalSuite();
taskSuite();
runningSuite();
snakeCaseSuite();
listNumberingSuite();
linkParenSuite();
noContentLossSuite();
streamConsistencySuite();
bubbleSuite();
highlightSuite();
tableSuite();
speechSuite();
diffSuite();
screenshotCardSuite();
questionCardSuite();
questionFormSuite();
unfinishedTurnSuite();
goalSuite();
autoCompactNoteSuite();
specialistListSuite();
procCardSuite();
stopFeedbackSuite();
scopeCardSuite();
foldSuite();

// Shut every jsdom window still open before reporting. main.js arms a 250ms
// self-watchdog interval in each one, so a window a test forgot to close keeps
// Node's event loop alive indefinitely: the suite printed this very summary and
// then hung forever, which made `npm test` never return on Windows.
closeAllWebviews();

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
