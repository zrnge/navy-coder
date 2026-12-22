const { fs, path, check, makeContext, sharedMock } = require('./harness.js');

// ── Gateway providers: DeepInfra, OpenCode Zen, OpenCode Go ─────────────────
// All three ride the shared OpenAI-compatible path; what is theirs is the
// model list. DeepInfra's holds everything it hosts, not just chat models;
// OpenCode's holds free models that answer its own client only; and both
// state each model's window and price, which beat any table Navy ships. The
// sample entries below are trimmed copies of the live lists.
async function gatewayProviderSuite() {
  console.log('\ngateway providers (DeepInfra, OpenCode):');
  const { openAiCompatBase, providerRequestHeaders, providerDisplayName } = require('../src/providers/endpoints.js');
  const { contextOf, priceOf, usableModel, usableModels } = require('../src/providers/model-list.js');
  const { estimateCost } = require('../src/providers/pricing.js');
  const { NavyCoderViewProvider } = require('../src/extension.js');
  const PACKAGE = require('../package.json');

  // ── Where they live ────────────────────────────────────────────────────────
  check('deepinfra: the OpenAI-compatible surface is under /v1/openai, not /v1',
    openAiCompatBase('deepinfra', '', '') === 'https://api.deepinfra.com/v1/openai');
  check('opencode: Zen and Go are two bases, not one',
    openAiCompatBase('opencode', '', '') === 'https://opencode.ai/inference/openai/v1'
    && openAiCompatBase('opencode-go', '', '') === 'https://opencode.ai/inference/go/openai/v1');
  check('...each with a name a person would recognise',
    providerDisplayName('deepinfra') === 'DeepInfra' && providerDisplayName('opencode') === 'OpenCode Zen' && providerDisplayName('opencode-go') === 'OpenCode Go');
  const config = PACKAGE.contributes.configuration;
  const props = Array.isArray(config) ? Object.assign({}, ...config.map(c => c.properties)) : config.properties;
  const ids = ['deepinfra', 'opencode', 'opencode-go'];
  check('all three can be picked as the provider and as the escalation model\'s',
    ids.every(id => props['navy.provider'].enum.includes(id) && props['navy.escalationProvider'].enum.includes(id)));
  check('...with a description for every provider in the list',
    props['navy.provider'].enum.length === props['navy.provider'].enumDescriptions.length);
  check('...and each has models to offer when the list cannot be fetched',
    ids.every(id => (NavyCoderViewProvider.MODEL_FALLBACKS[id] || []).length > 0));

  // The settings panel keeps its own copy of the defaults (it cannot require
  // the extension's); a provider added to one and not the other is a dropdown
  // entry that fills in no URL.
  const mainJs = fs.readFileSync(path.join(__dirname, '..', 'media', 'main.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'webview-html.js'), 'utf8');
  check('the settings panel offers all three, with the same base URLs the extension uses',
    ids.every(id => html.includes(`<option value="${id}">`) && mainJs.includes(`base: '${openAiCompatBase(id, '', '')}'`)));

  // ── What OpenCode asks of a client ─────────────────────────────────────────
  const go = providerRequestHeaders('opencode-go', '384c44c77f16');
  check('opencode: a request names Navy as the client, with its version',
    go['User-Agent'] === 'navy-coder/' + PACKAGE.version, JSON.stringify(go));
  check('...and carries the chat\'s own id as the session (Go refuses a request without one)',
    go['x-opencode-session'] === 'navy-384c44c77f16');
  check('...the same id for every request of that chat',
    providerRequestHeaders('opencode', '384c44c77f16')['x-opencode-session'] === go['x-opencode-session']);
  const bare = providerRequestHeaders('opencode-go');
  check('...and one stable id when there is no chat (inline completions, the model list)',
    /^navy-\w+$/.test(bare['x-opencode-session']) && providerRequestHeaders('opencode')['x-opencode-session'] === bare['x-opencode-session']);
  check('...with nothing in it but id characters, whatever it was given',
    providerRequestHeaders('opencode', 'a b\r\nX-Evil: 1')['x-opencode-session'] === 'navy-abX-Evil1');
  check('no other provider is sent any of it',
    ['openai', 'deepinfra', 'openrouter', 'custom', 'ollama'].every(p => Object.keys(providerRequestHeaders(p, 'x')).length === 0));

  // ── Reading a list entry ───────────────────────────────────────────────────
  const diChat = { id: 'zai-org/GLM-5.3', metadata: { context_length: 1048576, max_tokens: 1048576, pricing: { input_tokens: 0.9, output_tokens: 4, cache_read_tokens: 0.2 }, tags: ['chat', 'prompt_cache', 'reasoning'] } };
  const diClaude = { id: 'anthropic/claude-opus-4-8', metadata: { context_length: 1000000, pricing: { input_tokens: 5, output_tokens: 25 }, tags: ['chat', 'vlm', 'vision'] } };
  const diImage = { id: 'Bria/blur_background', metadata: { context_length: null, pricing: { per_image_unit: 0.04 }, tags: ['image-gen'] } };
  const diEmbed = { id: 'BAAI/bge-m3', metadata: { context_length: 8192, pricing: { input_tokens: 0.01 }, tags: ['embed'] } };
  const diSpeech = { id: 'openai/whisper-large-v3', metadata: { context_length: null, pricing: { input_seconds: 0.0000075 }, tags: ['stt'] } };
  const ocPaid = { id: 'kimi-k3', type: 'chat', limit: { context: 1048576, output: 131072 }, cost: { text: { input: { price: 3, cache: { read: 0.3 } }, output: { price: 15 } } } };
  const ocClaude = { id: 'claude-sonnet-5-5', type: 'chat', limit: { context: 1000000 }, cost: { text: { input: { price: 2 }, output: { price: 10 } } } };
  const ocFree = { id: 'glm-5.3-flash-free', type: 'chat', limit: { context: 200000 }, cost: { text: { input: { price: 0 }, output: { price: 0 } } } };
  const ocPickle = { id: 'big-pickle', type: 'chat', limit: { context: 200000 }, cost: { text: { input: { price: 0, cache: { read: 0, write: 0 } }, output: { price: 0 } } } };

  check('context: read from where DeepInfra and OpenCode each put it',
    contextOf(diChat) === 1048576 && contextOf(ocClaude) === 1000000);
  check('...still from where OpenRouter and vLLM put it',
    contextOf({ id: 'x', context_length: 128000 }) === 128000 && contextOf({ id: 'y', max_model_len: 32768 }) === 32768);
  check('...and unknown is unknown, never a guess',
    contextOf(diImage) === null && contextOf({ id: 'z' }) === null && contextOf('z') === null);
  check('price: per million tokens, in and out, from each shape',
    JSON.stringify(priceOf(diChat)) === '{"in":0.9,"out":4}' && JSON.stringify(priceOf(ocPaid)) === '{"in":3,"out":15}');
  check('...a free model is priced at zero, which is an answer', JSON.stringify(priceOf(ocFree)) === '{"in":0,"out":0}');
  check('...and a model not sold by the token has no token price',
    priceOf(diImage) === null && priceOf(diEmbed) === null && priceOf(diSpeech) === null && priceOf({ id: 'gpt-x' }) === null);

  check('deepinfra: only models tagged chat can hold a turn',
    usableModel('deepinfra', diChat) && !usableModel('deepinfra', diImage) && !usableModel('deepinfra', diEmbed) && !usableModel('deepinfra', diSpeech));
  check('opencode Zen: free-tier models answer OpenCode\'s own client only, so they are not offered',
    usableModel('opencode', ocPaid) && !usableModel('opencode', ocFree) && !usableModel('opencode', ocPickle));
  check('opencode Go: its free models are part of the subscription and stay', usableModel('opencode-go', ocFree));
  check('an entry that says nothing is kept - an unread field never drops a model',
    usableModel('deepinfra', { id: 'new/thing' }) && usableModel('opencode', { id: 'new-thing' }) && usableModel('openai', diImage));
  const rawDi = new Map([diChat, diClaude, diImage, diEmbed, diSpeech].map(m => [m.id, m]));
  check('the list is filtered to what can chat',
    usableModels('deepinfra', [...rawDi.keys()], rawDi).join() === 'zai-org/GLM-5.3,anthropic/claude-opus-4-8');
  check('...but never down to nothing',
    usableModels('deepinfra', [diImage.id], new Map([[diImage.id, diImage]])).join() === diImage.id);
  check('...and is left alone without the entries to judge by', usableModels('deepinfra', ['a', 'b'], null).join() === 'a,b');

  // ── Through the provider: one fetch gives the list, the windows, the prices
  const os = require('os');
  const { vscode } = sharedMock();
  const realFetch = global.fetch;
  let provider;
  try {
    provider = new NavyCoderViewProvider(makeContext(fs.mkdtempSync(path.join(os.tmpdir(), 'navy-gw-'))));
    const req = provider._modelListRequest('opencode-go', '', '', 'k');
    check('the model list is asked for at the provider\'s own base, as a named client',
      req.url === 'https://opencode.ai/inference/go/openai/v1/models' && req.headers.Authorization === 'Bearer k'
      && Boolean(req.headers['x-opencode-session']) && /^navy-coder\//.test(req.headers['User-Agent']), JSON.stringify(req));
    const diReq = provider._modelListRequest('deepinfra', '', '', 'k');
    check('...and DeepInfra\'s with the key alone',
      diReq.url === 'https://api.deepinfra.com/v1/openai/models' && !('x-opencode-session' in diReq.headers));

    global.fetch = async () => ({ ok: true, json: async () => ({ object: 'list', data: [diChat, diClaude, diImage, diEmbed, diSpeech] }) });
    const contexts = new Map(), raw = new Map();
    const listed = provider._sanitizeModelList('deepinfra', await provider._fetchModelList('http://x/models', {}, contexts, raw), raw);
    check('deepinfra: the dropdown gets the chat models only', listed.join() === 'zai-org/GLM-5.3,anthropic/claude-opus-4-8', String(listed));
    check('...with each one\'s real window',
      contexts.get('zai-org/GLM-5.3') === 1048576 && contexts.get('anthropic/claude-opus-4-8') === 1000000);
    provider._noteLivePrices('deepinfra', raw);
    check('...and its price as DeepInfra lists it',
      JSON.stringify(provider._livePrice('deepinfra', 'anthropic/claude-opus-4-8')) === '{"in":5,"out":25}');
    check('...kept per provider - the same model name elsewhere is not priced by it',
      provider._livePrice('openrouter', 'anthropic/claude-opus-4-8') === null && provider._livePrice('deepinfra', 'never/listed') === null);

    global.fetch = async () => ({ ok: true, json: async () => ({ object: 'list', data: [ocPaid, ocClaude, ocFree, ocPickle] }) });
    const rawOc = new Map();
    const zen = provider._sanitizeModelList('opencode', await provider._fetchModelList('http://x/models', {}, null, rawOc), rawOc);
    check('opencode Zen: the dropdown leaves the free-tier models out', zen.join() === 'kimi-k3,claude-sonnet-5-5', String(zen));
    check('opencode Go: the same list keeps them',
      provider._sanitizeModelList('opencode-go', ['kimi-k3', 'glm-5.3-flash-free'], rawOc).join() === 'kimi-k3,glm-5.3-flash-free');
    check('a caller with only the ids (the old two-argument call) still gets them all',
      provider._sanitizeModelList('deepinfra', ['a', 'Bria/blur_background']).length === 2);

    // ── The price that reaches the cost estimate ────────────────────────────
    const M = 1_000_000;
    check('cost: a gateway\'s own price beats the maker\'s price in the built-in table',
      estimateCost('deepinfra', 'anthropic/claude-opus-4-8', M, M, {}, provider._livePrice('deepinfra', 'anthropic/claude-opus-4-8')) === 30
      && estimateCost('deepinfra', 'anthropic/claude-opus-4-8', M, M, {}) === 90);
    check('cost: ...and prices a model the table has never heard of',
      estimateCost('opencode', 'kimi-k3', M, M, {}) === null && estimateCost('opencode', 'kimi-k3', M, M, {}, priceOf(ocPaid)) === 18);
    check('cost: the user\'s own override still wins over both',
      estimateCost('opencode', 'kimi-k3', M, M, { 'kimi-k3': { in: 1, out: 1 } }, priceOf(ocPaid)) === 2);
    check('cost: a malformed listed price is ignored, not multiplied',
      estimateCost('opencode', 'kimi-k3', M, M, {}, { in: NaN, out: 1 }) === null
      && estimateCost('opencode', 'kimi-k3', M, M, {}, { in: -1, out: 1 }) === null);

    // ── A chat request ──────────────────────────────────────────────────────
    const { streamAssistant } = require('../src/providers/llm.js');
    const sse = (text) => {
      let sent = false;
      const buf = new TextEncoder().encode(`data: {"choices":[{"delta":{"content":"${text}"}}]}\n\ndata: [DONE]\n\n`);
      return { getReader: () => ({ async read() { if (sent) return { done: true }; sent = true; return { done: false, value: buf }; } }) };
    };
    const fakeProvider = {
      abortController: new AbortController(), context: { secrets: { get: async () => 'test-key' } },
      thinkingLevel: 'high', mcp: null, view: undefined, _session: { id: 'abc123def456' },
    };
    const calls = [];
    const record = (reply) => async (url, init) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return reply(calls.length);
    };
    const ok = () => ({ ok: true, status: 200, body: sse('hi'), text: async () => '' });
    const say = (model, text = 'hi') => streamAssistant(fakeProvider, 'http://x', model, [{ role: 'user', content: text }], 0.2, undefined, () => {});

    await vscode.workspace.getConfiguration().update('provider', 'opencode-go');
    global.fetch = record(ok);
    const reply = await say('glm-5.3');
    check('opencode Go: a turn goes to its chat endpoint and comes back',
      calls[0].url === 'https://opencode.ai/inference/go/openai/v1/chat/completions' && reply.text === 'hi', calls[0]?.url);
    check('...with the key, the client name and that chat\'s session id',
      calls[0].headers.Authorization === 'Bearer test-key' && calls[0].headers['x-opencode-session'] === 'navy-abc123def456'
      && calls[0].headers['User-Agent'] === 'navy-coder/' + PACKAGE.version, JSON.stringify(calls[0].headers));

    calls.length = 0;
    await vscode.workspace.getConfiguration().update('provider', 'deepinfra');
    global.fetch = record(ok);
    await say('zai-org/GLM-5.3');
    check('deepinfra: a turn goes to /v1/openai/chat/completions with the key and nothing of OpenCode\'s',
      calls[0].url === 'https://api.deepinfra.com/v1/openai/chat/completions' && calls[0].headers.Authorization === 'Bearer test-key'
      && !('x-opencode-session' in calls[0].headers) && calls[0].body.model === 'zai-org/GLM-5.3', JSON.stringify(calls[0]));

    // A model that takes no temperature (OpenCode marks Claude and Kimi K3 so)
    // refuses the request; it is asked again without, and not sent one again.
    calls.length = 0;
    await vscode.workspace.getConfiguration().update('provider', 'opencode');
    global.fetch = record((n) => (n === 1
      ? { ok: false, status: 400, body: null, text: async () => '{"error":{"message":"`temperature` is not supported for this model"}}' }
      : ok()));
    const retried = await say('claude-sonnet-5-5');
    check('a model that refuses a temperature is asked again without one, and answers',
      calls.length === 2 && calls[0].body.temperature === 0.2 && !('temperature' in calls[1].body) && retried.text === 'hi',
      JSON.stringify(calls.map(c => c.body.temperature)));
    global.fetch = record(ok);
    await say('claude-sonnet-5-5', 'again');
    check('...and the next request to it does not send one in the first place',
      calls.length === 3 && !('temperature' in calls[2].body));
    await say('glm-5.3');
    check('...while another model on the same provider still gets its temperature', calls[3].body.temperature === 0.2);

    calls.length = 0;
    global.fetch = record(() => ({ ok: false, status: 400, body: null, text: async () => '{"error":{"message":"model not found"}}' }));
    let threw = '';
    try { await say('nope'); } catch (e) { threw = e.message; }
    check('any other 400 is reported as it came, not retried', calls.length === 1 && /model not found/.test(threw), threw);
  } catch (e) {
    check('gateway provider suite ran', false, e.stack || e.message);
  } finally {
    global.fetch = realFetch;
    await vscode.workspace.getConfiguration().update('provider', 'ollama');
    try { provider?.dispose?.(); } catch {}
  }

  // ── Inline completions ride the same headers ───────────────────────────────
  {
    const { requestCompletion } = require('../src/inline-completions.js');
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push({ url, headers: init.headers });
      return { ok: true, json: async () => ({ choices: [{ message: { content: 'x' } }] }) };
    };
    const ctx = { mode: 'line', prefix: 'const a = ', suffix: ';', header: '', relPath: 'a.js', languageId: 'javascript' };
    await requestCompletion({ provider: 'opencode-go', model: 'glm-5.3-flash', apiKey: 'k', ctx, fetchImpl });
    check('an inline completion through OpenCode Go carries the session header too, or it would be refused',
      seen[0].url === 'https://opencode.ai/inference/go/openai/v1/chat/completions' && Boolean(seen[0].headers['x-opencode-session'])
      && seen[0].headers.Authorization === 'Bearer k', JSON.stringify(seen[0]));
  }
}

module.exports = { gatewayProviderSuite };
