const { TOOLS_API, TOOLS } = require('./tools.js');
const { openAiCompatBase, providerRequestHeaders, ollamaHost, ollamaAuthHeaders, ANTHROPIC_BASE, GEMINI_NATIVE_BASE } = require('./endpoints.js');
// Navy's five thinking levels and what each provider is sent for them.
const thinking = require('../thinking.js');
const { ReasoningLoopGuard, ReasoningLoopError } = require('../reasoning-loop.js');
// The loop guard of each model call in flight, keyed by that call's signal -
// the one thing every provider path already has in hand. See emitThinking.
const callGuards = new WeakMap();
const vscode = require('vscode');
const https = require('https');

// Abortable sleep for retry backoff. The abort listener is removed on normal
// completion — otherwise every retry leaks a listener on the turn's signal.
function backoffSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// fetch with automatic retry on transient failures (429 rate limit, 5xx, network
// error). Safe here because retries only happen BEFORE any stream chunk is consumed.
// Honors Retry-After when present; backs off 1s → 2s → gives up (3 attempts total).
async function fetchWithRetry(url, init) {
  const RETRYABLE = new Set([429, 500, 502, 503, 529]);
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    let res;
    try {
      res = await fetch(url, init);
    } catch (e) {
      if (e.name === 'AbortError' || attempt === 2) throw e;
      lastError = e;
      await backoffSleep(1000 * 2 ** attempt, init.signal);
      continue;
    }
    if (RETRYABLE.has(res.status) && attempt < 2) {
      const retryAfter = Number(res.headers.get('retry-after')) || 0;
      const delay = Math.min(Math.max(retryAfter * 1000, 1000 * 2 ** attempt), 15000);
      await backoffSleep(delay, init.signal);
      continue;
    }
    return res;
  }
  throw lastError || new Error('fetch failed after retries');
}



  // Returns { text, nativeToolCalls } where nativeToolCalls is an array of
  // { function: { name, arguments } } objects from the model's native tool-calling API.
  // If the model does not support native tool calling, nativeToolCalls is empty and the
  // caller should fall back to parseToolCalls(text).
  // `override`, when given, is { aiProvider, apiBase } — used by
  // _streamWithFallback to run this call against a DIFFERENT configured
  // provider than navy.provider/navy.apiBase, without ever touching those
  // global settings (which would leak into every other concurrent turn/tab
  // reading the same config while the override was "in effect"). `model`
  // stays a normal top-level argument — the caller already passes the
  // fallback's own model there, same as any other call.
  // `toolsApiOverride`, when given, replaces the built-in TOOLS_API for this
  // call (MCP tools are still appended) — the turn loop passes the reduced core
  // set here for small models, see _shouldReduceTools in extension.js.
  // Each model call gets its own abort, chained to the caller's, so the
  // reasoning-loop guard can stop THIS call without stopping the turn: Stop
  // still reaches the call through the chain, and a call stopped for looping
  // comes back as a ReasoningLoopError the turn can handle - not as the
  // AbortError that means the person pressed Stop.
  // `callOpts`, for a call Navy makes on its own behalf (the /goal verifier, an
  // auto-compaction summary): { quiet } keeps its reasoning out of the chat's
  // Thinking block, which belongs to the turn, and { thinkingLevel } runs it
  // at that level instead of the one the user chose for the turn. Kept with
  // the call's guard entry, so every provider path reads it by signal.
  async function streamAssistant(provider, host, model, messages, temperature, signal = null, onChunk = null, override = null, toolsApiOverride = null, callOpts = null) {
    const parent = signal || provider.abortController?.signal || null;
    const call = new AbortController();
    const onParentAbort = () => call.abort(parent.reason);
    if (parent) {
      if (parent.aborted) call.abort(parent.reason);
      else parent.addEventListener('abort', onParentAbort, { once: true });
    }
    const guard = new ReasoningLoopGuard(() => call.abort());
    callGuards.set(call.signal, { guard, model, quiet: Boolean(callOpts?.quiet), thinkingLevel: callOpts?.thinkingLevel || '' });
    // Every content chunk is also progress for the turn watchdog, so a long
    // answer (like a long reasoning stream) is not aborted as a hang. Thinking
    // chunks poke it from emitThinking; this covers the visible output.
    const watched = onChunk
      ? (t) => { provider._noteStreamActivity?.(); return onChunk(t); }
      : onChunk;
    try {
      const result = await streamAssistantCall(provider, host, model, messages, temperature, call.signal, watched, override, toolsApiOverride);
      // The loop can be spotted in the last piece of a stream that has already
      // been read to the end, so the abort had nothing left to stop: the
      // response is still the looping one, and is not used.
      if (guard.tripped && !parent?.aborted) throw new ReasoningLoopError(model);
      return result;
    } catch (e) {
      if (e?.name === 'ReasoningLoopError') throw e;
      if (guard.tripped && !parent?.aborted) throw new ReasoningLoopError(model);
      throw e;
    } finally {
      parent?.removeEventListener('abort', onParentAbort);
    }
  }

  // The thinking level a call runs at: its own (callOpts.thinkingLevel), else
  // the one the user chose.
  function levelFor(provider, signal) {
    return (signal && callGuards.get(signal)?.thinkingLevel) || provider.thinkingLevel;
  }

  // Reasoning streamed by any provider goes through here: to the panel, to
  // this call's loop guard, and to the provider's record of which models
  // really reason (see _turnTemperature in extension.js).
  function emitThinking(provider, signal, text) {
    if (!text) return;
    const quiet = signal && callGuards.get(signal)?.quiet;
    if (!quiet) provider.view?.webview.postMessage({ type: 'thinkingChunk', text });
    // Reasoning is progress too: keep the turn watchdog from killing a long
    // but active thinking stream (see _noteStreamActivity).
    provider._noteStreamActivity?.();
    const entry = signal && callGuards.get(signal);
    if (!entry) return;
    provider._noteReasoningModel?.(entry.model);
    entry.guard.feed(text);
  }

  async function streamAssistantCall(provider, host, model, messages, temperature, signal = null, onChunk = null, override = null, toolsApiOverride = null) {
    const config = vscode.workspace.getConfiguration('navy');
    // aiProvider drives the secrets lookup key below, so overriding it here
    // is sufficient — no separate branch needed for the apiKey fetch itself.
    const aiProvider = override?.aiProvider || config.get('provider', 'ollama');
    const apiKey = await provider.context.secrets.get('navy.apiKey.' + aiProvider)
                || await provider.context.secrets.get('navy.apiKey') || '';
    const apiBase = override ? (override.apiBase || '') : config.get('apiBase', '');

    // Built-in tools plus any live MCP server tools (dynamic per request, so
    // connecting/disconnecting a server needs no reload). An explicitly EMPTY
    // override means no tools at all - a call that must answer in text, like
    // the /goal verifier, which a tool list would only invite to act instead.
    const noTools = Array.isArray(toolsApiOverride) && toolsApiOverride.length === 0;
    const toolsApi = noTools ? [] : (toolsApiOverride || TOOLS_API)
      .concat(provider.mcp?.getToolsApi?.() || [])
      // consult_specialist, only when the user configured specialist models.
      .concat(provider._specialistToolsApi?.() || []);

    if (aiProvider === 'anthropic') {
      return await streamAnthropic(provider, model, messages, temperature, apiKey, apiBase, signal, onChunk, toolsApi);
    }

    // Gemini 2.5+/3.x always attach a thoughtSignature to functionCall parts when
    // tools are involved, and Google REQUIRES it to be echoed back on the next
    // request — a field the OpenAI-compatibility shim has no way to carry. Route
    // those specific models through Gemini's native API, which can round-trip it.
    // Older/non-thinking Gemini models (1.5, 2.0-flash) are unaffected by this and
    // keep using the proven OpenAI-compat path — this is additive, not a replacement.
    if (aiProvider === 'gemini' && isGeminiThinkingModel(model)) {
      return await streamGeminiNative(provider, model, messages, temperature, apiKey, apiBase, signal, onChunk, toolsApi);
    }

    const compatBase = openAiCompatBase(aiProvider, apiBase, host);
    if (compatBase) {
      // What this provider wants beyond the key - OpenCode's client name and
      // per-conversation session id, which Go refuses a request without.
      const extraHeaders = providerRequestHeaders(aiProvider, provider._session?.id);
      return await streamOpenAI(provider, compatBase, model, messages, temperature, apiKey, signal, onChunk, toolsApi, extraHeaders);
    }

    const options = { temperature };
    if (provider.modelContextLength) options.num_ctx = provider.modelContextLength;

    // Ollama uses a separate `images` field (base64 strings, no data-URI prefix) rather than
    // the OpenAI content-array format, so convert any vision messages here.
    // Also strip _rawBlocks/_rawBlocksProvider (Anthropic/Gemini-only replay state).
    const ollamaMessages = messages.map(({ _rawBlocks, _rawBlocksProvider, _cacheBreak, ...msg }) => {
      if (!Array.isArray(msg.content)) return msg;
      const texts = [];
      const imgs = [];
      for (const part of msg.content) {
        if (part.type === 'text') texts.push(part.text);
        else if (part.type === 'image_url') {
          const url = part.image_url?.url || '';
          if (url.startsWith('data:')) imgs.push(url.split(',')[1] || '');
        }
      }
      return { role: msg.role, content: texts.join('\n'), ...(imgs.length ? { images: imgs } : {}) };
    });

    const ollamaBody = {
      model,
      messages: ollamaMessages,
      stream: true,
      options,
      ...(toolsApi.length ? { tools: toolsApi } : {}),
    };
    // Toggle native thinking for model families that support it. Only sent when the
    // name matches — Ollama 400s if `think` is passed to a non-thinking model.
    // gpt-oss takes a level and ignores true/false; the others take on or off.
    {
      const asked = thinking.normalizeThinkingLevel(levelFor(provider, signal));
      const { think, used } = thinking.ollamaThink(model, asked, provider._ollamaThinking?.get(model));
      if (think !== undefined) {
        ollamaBody.think = think;
        thinking.noteThinkingLimit(provider, model, asked, used);
      }
    }

    // Ollama Cloud serves this exact endpoint at ollama.com with a bearer
    // token, so 'cloud' is a host swap plus auth — no separate code path. A
    // local server ignores the Authorization header, so it is sent whenever a
    // key exists rather than being branched on the mode.
    // An override (a provider fallback) defaults to local, since a fallback
    // entry names its own host. One that carries its own mode keeps it: a
    // specialist on Ollama runs wherever its model list came from, and forcing
    // local sent Cloud-mode users' specialists to localhost, where the model
    // has a different name, and it failed with 404 "model not found".
    const ollamaMode = override ? (override.ollamaMode || 'local') : config.get('ollamaMode', 'local');
    const ollamaBase = ollamaHost(ollamaMode, host);
    const response = await fetchWithRetry(ollamaBase + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...ollamaAuthHeaders(apiKey) },
      body: JSON.stringify(ollamaBody),
      signal: signal || provider.abortController?.signal
    });

    if (!response.ok || !response.body) {
      const text = await response.text();
      throw new Error('Ollama returned ' + response.status + ': ' + (text || response.statusText));
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let text = '';
    const nativeToolCalls = [];
    const tokenCounts = { prompt: 0, completion: 0 };

    const processLine = (line) => {
      if (!line.trim()) return;
      const events = extractJsonObjects(line);
      for (const event of events) {
        // Ollama reports mid-stream failures (model crash, OOM) as {"error": "..."} —
        // surface them instead of silently ending with an empty response.
        if (event.error) throw new Error('Ollama error: ' + event.error);
        // Native think mode streams reasoning in a separate field — surface it in
        // the panel's collapsible block, and keep the status line moving so the UI
        // doesn't look frozen while it thinks.
        if (event.message?.thinking) {
          emitThinking(provider, signal, event.message.thinking);
          if (!event.message?.content) provider.view?.webview.postMessage({ type: 'statusText', text: 'Reasoning…' });
        }
        const content = event.message?.content || '';
        if (content) {
          text += content;
          if (onChunk) onChunk(content);
          else provider.view?.webview.postMessage({ type: 'chunk', text: content });
        }
        // Collect native tool calls from the model's function-calling API.
        const tcs = event.message?.tool_calls;
        if (Array.isArray(tcs)) {
          for (const tc of tcs) {
            if (tc?.function?.name) nativeToolCalls.push(tc);
          }
        }
        // Capture token usage from the final Ollama chunk (done: true).
        if (event.done) {
          if (event.prompt_eval_count) tokenCounts.prompt = event.prompt_eval_count;
          if (event.eval_count) tokenCounts.completion = event.eval_count;
        }
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) processLine(line);
    }
    buffer += decoder.decode();
    if (buffer.trim()) processLine(buffer);

    return { text, nativeToolCalls, tokenCounts };
  }

  // Anthropic prompt caching: mark the static prefix (system + tools) and the
  // newest message block as ephemeral cache breakpoints. On a multi-step agent
  // turn the ~10k-token prefix is then billed at ~10% and served far faster from
  // the second call on. Pure — clones instead of mutating, so breakpoints never
  // accumulate across iterations (Anthropic allows at most 4 per request).
  function applyAnthropicCacheControl(systemText, tools, messages) {
    const cc = { cache_control: { type: 'ephemeral' } };
    const system = systemText ? [{ type: 'text', text: systemText, ...cc }] : undefined;
    const outTools = tools.length
      ? tools.map((t, i) => i === tools.length - 1 ? { ...t, ...cc } : t)
      : tools;
    const mark = (m) => {
      const out = { ...m };
      if (typeof out.content === 'string' && out.content) {
        out.content = [{ type: 'text', text: out.content, ...cc }];
      } else if (Array.isArray(out.content) && out.content.length) {
        const blocks = out.content.slice();
        blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], ...cc };
        out.content = blocks;
      }
      return out;
    };
    // _cacheBreak marks the end of the replayed history: the part of this
    // request the NEXT turn will repeat byte for byte. A breakpoint there is
    // what lets turn N+1 read the whole earlier conversation from cache; the
    // one on the last message only ever helps the next call within this turn.
    // Tools + system + history end + last message is four, Anthropic's limit.
    const outMsgs = messages.map(({ _cacheBreak, ...m }, i) =>
      (_cacheBreak && i < messages.length - 1) || i === messages.length - 1 ? mark(m) : m);
    return { system, tools: outTools, messages: outMsgs };
  }

  async function streamAnthropic(provider, model, messages, temperature, apiKey, baseUrl = '', signal = null, onChunk = null, toolsApi = TOOLS_API) {
    // Convert OpenAI-format messages to Anthropic Messages API format.
    let systemText = '';
    const anthropicMessages = [];
    for (const msg of messages) {
      if (msg.role === 'system') {
        systemText += (systemText ? '\n' : '') + (typeof msg.content === 'string' ? msg.content : '');
      } else if (msg.role === 'tool') {
        // Fold tool results into the preceding user block or open a new one.
        const last = anthropicMessages[anthropicMessages.length - 1];
        const toolBlock = { type: 'tool_result', tool_use_id: msg.tool_call_id || '', content: String(msg.content) };
        if (last?.role === 'user' && Array.isArray(last.content)) {
          last.content.push(toolBlock);
        } else {
          anthropicMessages.push({ role: 'user', content: [toolBlock] });
        }
      } else if (msg.role === 'assistant' && msg._rawBlocksProvider === 'anthropic' && Array.isArray(msg._rawBlocks) && msg._rawBlocks.length) {
        // Replay the exact content blocks from a previous streaming turn. Required when
        // extended thinking is enabled: Anthropic rejects tool_use turns whose thinking
        // blocks were stripped or reconstructed. Provider-tag-gated: if the user
        // switched provider mid-conversation, rawBlocks from a DIFFERENT provider
        // (e.g. Gemini's parts shape) must never be replayed here — fall through
        // to the generic tool_calls reconstruction branch below instead.
        anthropicMessages.push({ role: 'assistant', content: msg._rawBlocks });
      } else if (msg.role === 'assistant' && msg.tool_calls?.length) {
        // Convert OpenAI tool-call assistant turn to Anthropic tool_use blocks.
        const blocks = [];
        if (msg.content) blocks.push({ type: 'text', text: String(msg.content) });
        for (const tc of msg.tool_calls) {
          let inp = {};
          try { inp = JSON.parse(tc.function?.arguments || '{}'); } catch {}
          blocks.push({ type: 'tool_use', id: tc.id || '', name: tc.function?.name || '', input: inp });
        }
        anthropicMessages.push({ role: 'assistant', content: blocks });
      } else if (Array.isArray(msg.content)) {
        // Vision message — convert OpenAI content array to Anthropic blocks.
        const blocks = [];
        for (const part of msg.content) {
          if (part.type === 'text') {
            blocks.push({ type: 'text', text: part.text });
          } else if (part.type === 'image_url') {
            const url = part.image_url?.url || '';
            if (url.startsWith('data:')) {
              const [meta, data] = url.split(',');
              const mediaType = meta.slice(5).split(';')[0]; // "data:image/png;base64" → "image/png"
              blocks.push({ type: 'image', source: { type: 'base64', media_type: mediaType, data } });
            }
          }
        }
        if (blocks.length > 0) {
          anthropicMessages.push({ role: msg.role === 'assistant' ? 'assistant' : 'user', content: blocks });
        }
      } else {
        // Regular text user / assistant message.
        const content = typeof msg.content === 'string' ? msg.content : '';
        if (content || msg.role === 'user') {
          anthropicMessages.push({ role: msg.role === 'assistant' ? 'assistant' : 'user', content: String(content) });
        }
      }
      // Whatever the branches above made of it, the cache hint goes on the
      // Anthropic message this one ended up in.
      if (msg._cacheBreak && msg.role !== 'system' && anthropicMessages.length) {
        anthropicMessages[anthropicMessages.length - 1]._cacheBreak = true;
      }
    }

    // Merge consecutive same-role messages — Anthropic 400s when roles don't alternate.
    // (Happens after an aborted turn: two user entries land back to back in history.)
    const mergedMessages = [];
    for (const m of anthropicMessages) {
      const prev = mergedMessages[mergedMessages.length - 1];
      if (prev && prev.role === m.role) {
        const toBlocks = (c) => Array.isArray(c) ? c : [{ type: 'text', text: String(c) }];
        prev.content = [...toBlocks(prev.content), ...toBlocks(m.content)];
        // The merged message now ends with m's content, so a break at the end
        // of m is a break at the end of the merge; one at the end of prev
        // would now sit mid-message, and is dropped.
        prev._cacheBreak = Boolean(m._cacheBreak);
      } else {
        mergedMessages.push(m);
      }
    }

    // Convert the OpenAI-format tool list (built-ins + MCP) to Anthropic format.
    const anthropicTools = toolsApi.map(t => ({
      name: t.function.name,
      description: t.function.description || '',
      input_schema: t.function.parameters || { type: 'object', properties: {} },
    }));

    // Older model generations cap max_tokens lower — exceeding the cap is a 400 error.
    const baseMaxTokens = /claude-3-(opus|sonnet|haiku)-/.test(model) ? 4096
                    : /claude-3-5-/.test(model) ? 8192
                    : 16384;
    // High thinking levels → Anthropic extended thinking. Temperature must be omitted
    // (the API requires the default of 1 when thinking is enabled). Claude 3.x
    // generations don't support the thinking parameter — fall back to temperature.
    const supportsThinking = !/claude-3-(opus|sonnet|haiku|5)/.test(model);
    const askedLevel = thinking.normalizeThinkingLevel(levelFor(provider, signal));
    // Starts from the deepest level this model is already known to take; a
    // level it turns down is asked again one step lower, below.
    let thinkingLevel = thinking.effectiveLevel(provider, 'anthropic', model, askedLevel);
    // The legacy shape's fixed thinking budget, per level.
    const LEGACY_BUDGET = { high: 6000, xhigh: 12000, max: 24000 };
    // Thinking counts against max_tokens, so the deep levels need much more of
    // it or the answer is cut off: 32k for the legacy shape (every Claude 4
    // model takes that), 64k for adaptive (the 4.6+ generations take 128k). A
    // backend that refuses the larger cap is asked again with the usual one.
    let capMaxTokens = false;
    const maxTokensFor = (adaptive) => (capMaxTokens || !supportsThinking || !thinking.isDeep(thinkingLevel))
      ? baseMaxTokens : (adaptive ? 64000 : 32000);

    // Prompt caching: system + tools + end of history + newest message become
    // cache breakpoints. The uncached fallback sends the same messages with the
    // internal _cacheBreak flag removed.
    const cached = applyAnthropicCacheControl(systemText, anthropicTools, mergedMessages);
    const uncachedMessages = mergedMessages.map(({ _cacheBreak, ...m }) => m);

    // Newer model generations reject the legacy thinking shape ({type:'enabled',
    // budget_tokens}) and reject `temperature` outright, wanting
    // {type:'adaptive'} + output_config.effort instead. We can't know which
    // generation a given model name belongs to ahead of time without going stale
    // the moment a new one ships, so build both shapes and fall back at runtime
    // on the API's own error text — same pattern as the cache_control fallback.
    const buildBody = (useAdaptive, withCaching) => {
      const b = {
        model,
        max_tokens: maxTokensFor(useAdaptive),
        stream: true,
        messages: withCaching ? cached.messages : uncachedMessages,
        ...(anthropicTools.length ? { tools: withCaching ? cached.tools : anthropicTools } : {}),
      };
      // A budget must stay under max_tokens, with room left for the answer.
      const budget = supportsThinking && LEGACY_BUDGET[thinkingLevel]
        ? Math.min(LEGACY_BUDGET[thinkingLevel], b.max_tokens - 4096) : 0;
      if (useAdaptive) {
        b.thinking = { type: 'adaptive' };
        b.output_config = { effort: thinking.effortFor(thinkingLevel) };
      } else if (budget) {
        b.thinking = { type: 'enabled', budget_tokens: budget };
      } else {
        b.temperature = temperature;
      }
      const sys = withCaching ? cached.system : systemText;
      if (sys) b.system = sys;
      return b;
    };

    const anthropicEndpoint = (baseUrl || ANTHROPIC_BASE).replace(/\/$/, '') + '/v1/messages';
    const anthropicHeaders = {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    };
    const postAnthropic = (b) => fetchWithRetry(anthropicEndpoint, {
      method: 'POST',
      headers: anthropicHeaders,
      body: JSON.stringify(b),
      signal: signal || provider.abortController?.signal,
    });

    const looksLikeCachingIssue = (txt) => /cache_control|cache/i.test(txt);
    const needsAdaptiveRetry = (txt) => /thinking\.type\.enabled|thinking\.type\.adaptive|output_config\.effort|`?temperature`?\s+is deprecated/i.test(txt);

    let withCaching = true;
    // A model already found to want the adaptive shape gets it from the start,
    // rather than a legacy request it is known to refuse every time.
    let useAdaptive = Boolean(provider._anthropicAdaptiveModels && provider._anthropicAdaptiveModels.has(model));
    const again = async () => {
      const r = await postAnthropic(buildBody(useAdaptive, withCaching));
      return { r, t: (r.ok && r.body) ? null : await r.text() };
    };
    let response = await postAnthropic(buildBody(useAdaptive, withCaching));
    let txt = null;
    if (!response.ok || !response.body) {
      txt = await response.text();

      if (response.status === 400 && looksLikeCachingIssue(txt) && !needsAdaptiveRetry(txt)) {
        withCaching = false;
        ({ r: response, t: txt } = await again());
      }

      if (txt !== null && response.status === 400 && !useAdaptive && needsAdaptiveRetry(txt)) {
        useAdaptive = true;
        ({ r: response, t: txt } = await again());
      }

      // A deep level this model doesn't have - xhigh on Opus 4.6, max on an
      // older model - is asked again one step lower.
      while (txt !== null && response.status === 400 && useAdaptive && /effort/i.test(txt) && thinking.stepDown(thinkingLevel)) {
        thinkingLevel = thinking.stepDown(thinkingLevel);
        ({ r: response, t: txt } = await again());
      }

      // A backend that won't take the larger output cap the deep levels ask for.
      if (txt !== null && response.status === 400 && /max_tokens/i.test(txt) && !capMaxTokens && thinking.isDeep(thinkingLevel)) {
        capMaxTokens = true;
        ({ r: response, t: txt } = await again());
      }

      if (txt !== null) {
        throw new Error('Anthropic API error ' + response.status + ': ' + txt);
      }
    }
    if (useAdaptive) {
      if (!provider._anthropicAdaptiveModels) provider._anthropicAdaptiveModels = new Set();
      provider._anthropicAdaptiveModels.add(model);
    }
    if (thinkingLevel !== askedLevel) {
      thinking.rememberCeiling(provider, 'anthropic', model, thinkingLevel);
      thinking.noteThinkingLimit(provider, model, askedLevel, thinkingLevel);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let text = '';
    const nativeToolCalls = [];
    const tokenCounts = { prompt: 0, completion: 0 };
    // Track streaming tool-use blocks by index.
    const toolBlocks = {};
    // Preserve the exact ordered content blocks (thinking/text/tool_use) so the next
    // iteration can replay them verbatim — mandatory when extended thinking is on.
    const rawBlocks = [];
    const rawByIndex = {};

    const processLine = (line) => {
      const dataLine = line.startsWith('data: ') ? line.slice(6).trim() : null;
      if (!dataLine) return;
      let evt;
      try { evt = JSON.parse(dataLine); } catch { return; }

      // Mid-stream API errors (overloaded, rate limit) arrive as an error event —
      // throw so the user sees the real reason instead of "No response received".
      if (evt.type === 'error') {
        throw new Error('Anthropic stream error: ' + (evt.error?.message || JSON.stringify(evt.error || {})));
      }
      if (evt.type === 'message_start' && evt.message?.usage) {
        tokenCounts.prompt = evt.message.usage.input_tokens || 0;
      }
      if (evt.type === 'message_delta' && evt.usage) {
        tokenCounts.completion = evt.usage.output_tokens || 0;
      }
      if (evt.type === 'content_block_start') {
        const cb = evt.content_block;
        if (cb?.type === 'tool_use') {
          toolBlocks[evt.index] = { id: cb.id, name: cb.name, argsJson: '' };
          rawByIndex[evt.index] = { type: 'tool_use', id: cb.id, name: cb.name, input: {} };
        } else if (cb?.type === 'thinking') {
          rawByIndex[evt.index] = { type: 'thinking', thinking: '', signature: '' };
          provider.view?.webview.postMessage({ type: 'statusText', text: 'Reasoning…' });
        } else if (cb?.type === 'redacted_thinking') {
          rawByIndex[evt.index] = { type: 'redacted_thinking', data: cb.data || '' };
        } else if (cb?.type === 'text') {
          rawByIndex[evt.index] = { type: 'text', text: '' };
          // Reasoning finished — reflect that the model is now writing the answer.
          provider.view?.webview.postMessage({ type: 'statusText', text: 'Working…' });
        }
        if (rawByIndex[evt.index]) rawBlocks.push(rawByIndex[evt.index]);
      }
      if (evt.type === 'content_block_delta') {
        const delta = evt.delta;
        const raw = rawByIndex[evt.index];
        if (delta?.type === 'text_delta') {
          text += delta.text;
          if (raw?.type === 'text') raw.text += delta.text;
          if (onChunk) onChunk(delta.text);
          else provider.view?.webview.postMessage({ type: 'chunk', text: delta.text });
        }
        if (delta?.type === 'thinking_delta' && raw?.type === 'thinking') {
          raw.thinking += delta.thinking || '';
          // Surface the reasoning so the panel can show it in a collapsible block
          // (streamed, not stored on the turn). onChunk callers only want the
          // answer text, so this goes straight to the webview.
          if (delta.thinking) emitThinking(provider, signal, delta.thinking);
        }
        if (delta?.type === 'signature_delta' && raw?.type === 'thinking') {
          raw.signature = delta.signature || '';
        }
        if (delta?.type === 'input_json_delta' && toolBlocks[evt.index]) {
          toolBlocks[evt.index].argsJson += delta.partial_json || '';
        }
      }
      if (evt.type === 'content_block_stop' && toolBlocks[evt.index]) {
        const tb = toolBlocks[evt.index];
        let args = {};
        try { args = JSON.parse(tb.argsJson || '{}'); } catch {}
        nativeToolCalls.push({ id: tb.id, function: { name: tb.name, arguments: JSON.stringify(args) } });
        if (rawByIndex[evt.index]?.type === 'tool_use') rawByIndex[evt.index].input = args;
        delete toolBlocks[evt.index];
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) processLine(line);
    }
    buffer += decoder.decode();
    if (buffer) buffer.split('\n').forEach(processLine);

    return { text, nativeToolCalls, tokenCounts, rawBlocks };
  }

  async function streamOpenAI(provider, baseUrl, model, messages, temperature, apiKey, signal = null, onChunk = null, toolsApi = TOOLS_API, extraHeaders = null) {
    const headers = { 'Content-Type': 'application/json', ...(extraHeaders || {}) };
    if (apiKey) headers['Authorization'] = 'Bearer ' + apiKey;

    const body = {
      model,
      // _rawBlocks/_rawBlocksProvider are Anthropic/Gemini-only replay state, and
      // _cacheBreak an Anthropic-only cache hint — never send them to
      // OpenAI-compat APIs, some of which reject unknown message fields.
      messages: messages.map(({ _rawBlocks, _rawBlocksProvider, _cacheBreak, ...m }) => m),
      stream: true,
      // OpenAI rejects an empty list outright rather than reading it as "none".
      ...(toolsApi.length ? { tools: toolsApi } : {}),
    };
    // Without this, OpenAI-compatible streams never include usage and the token
    // counter / context gauge stay at 0. Gemini's compat layer rejects the field.
    if (!baseUrl.includes('generativelanguage')) {
      body.stream_options = { include_usage: true };
    }
    // o-series and GPT-5 reasoning models reject `temperature` and take
    // `reasoning_effort` instead - up to xhigh, and max on some.
    const reasoning = thinking.isOpenAiReasoningModel(model);
    const askedLevel = thinking.normalizeThinkingLevel(levelFor(provider, signal));
    let effortLevel = thinking.effectiveLevel(provider, 'openai', model, askedLevel);
    // Some models take no temperature at all - OpenCode's list marks 29 of its
    // models that way (Claude, Kimi K3) - and which ones is the provider's to
    // say. One that refuses it is asked again without, and remembered.
    const tempKey = baseUrl + '|' + model;
    if (!reasoning && !provider._noTemperature?.has(tempKey)) body.temperature = temperature;
    const post = () => {
      if (reasoning) body.reasoning_effort = thinking.effortFor(effortLevel);
      return fetchWithRetry(baseUrl + '/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: signal || provider.abortController?.signal
      });
    };

    let response = await post();
    if (!response.ok || !response.body) {
      let txt = await response.text();
      if (response.status === 400 && 'temperature' in body && /temperature/i.test(txt)) {
        delete body.temperature;
        (provider._noTemperature || (provider._noTemperature = new Set())).add(tempKey);
        response = await post();
        txt = (response.ok && response.body) ? null : await response.text();
      }
      // A level this model doesn't have - max on GPT-5.5, xhigh on an older
      // model - is asked again one step lower.
      while (txt !== null && reasoning && response.status === 400 && /reasoning[._]?effort/i.test(txt) && thinking.stepDown(effortLevel)) {
        effortLevel = thinking.stepDown(effortLevel);
        response = await post();
        txt = (response.ok && response.body) ? null : await response.text();
        if (txt === null) break;
      }
      if (txt !== null) throw new Error('API error ' + response.status + ': ' + txt);
    }
    if (reasoning && effortLevel !== askedLevel) {
      thinking.rememberCeiling(provider, 'openai', model, effortLevel);
      thinking.noteThinkingLimit(provider, model, askedLevel, effortLevel);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let text = '';
    const nativeToolCalls = [];
    const tokenCounts = { prompt: 0, completion: 0 };

    const processSSE = (line) => {
      if (!line.startsWith('data: ')) return;
      const data = line.slice(6).trim();
      if (data === '[DONE]') return;
      try {
        const evt = JSON.parse(data);
        const delta = evt.choices?.[0]?.delta;
        if (delta?.content) {
          text += delta.content;
          if (onChunk) onChunk(delta.content);
          else provider.view?.webview.postMessage({ type: 'chunk', text: delta.content });
        }
        if (delta?.tool_calls) {
          for (const tc of delta.tool_calls) {
            // OpenAI streams tool calls in fragments: first chunk has name+id,
            // later chunks have only arguments fragments at the same index.
            const idx = tc.index ?? nativeToolCalls.length;
            if (!nativeToolCalls[idx]) {
              nativeToolCalls[idx] = { id: '', function: { name: '', arguments: '' } };
            }
            if (tc.id) nativeToolCalls[idx].id = tc.id;
            if (tc.function?.name) nativeToolCalls[idx].function.name = tc.function.name;
            if (tc.function?.arguments) nativeToolCalls[idx].function.arguments += tc.function.arguments;
          }
        }
        if (evt.usage) {
          tokenCounts.prompt = evt.usage.prompt_tokens || 0;
          tokenCounts.completion = evt.usage.completion_tokens || 0;
        }
      } catch {}
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) processSSE(line);
    }
    buffer += decoder.decode();
    if (buffer.trim()) processSSE(buffer);

    // Sparse indexes (a provider skipping tc.index values) leave holes that would
    // crash the caller's .map(tc => tc.function.name) — compact them out.
    return { text, nativeToolCalls: nativeToolCalls.filter(Boolean), tokenCounts };
  }

  // Gemini 2.5+ and 3.x always think, and Google requires the resulting
  // thoughtSignature to be echoed back on functionCall parts on the next request
  // or tool use breaks outright ("Function call is missing a thought_signature").
  // The OpenAI-compat shim (used for older Gemini models) has no field for it.
  function isGeminiThinkingModel(model) {
    return /gemini-(2\.5|3(?:\.\d+)?)/i.test(String(model || ''));
  }

  // Native Gemini streaming (generateContent SSE), used only for isGeminiThinkingModel().
  // Mirrors the Anthropic native path's approach: preserve the exact "parts" the
  // model returned (including thought/thoughtSignature) in rawBlocks, and replay
  // them verbatim as the next request's "model" turn — Gemini's analogue of
  // Anthropic's _rawBlocks requirement for thinking + tool use.
  async function streamGeminiNative(provider, model, messages, temperature, apiKey, baseUrl = '', signal = null, onChunk = null, toolsApi = TOOLS_API) {
    // Convert the OpenAI-shaped internal message list to Gemini's `contents`.
    // Track tool_call_id → name so 'tool' role results (which only carry the id)
    // can be turned into Gemini's name-keyed functionResponse parts.
    let systemText = '';
    const contents = [];
    const idToName = {};

    const toGeminiParts = (content) => {
      if (typeof content === 'string') return content ? [{ text: content }] : [];
      if (!Array.isArray(content)) return [];
      const parts = [];
      for (const part of content) {
        if (part.type === 'text' && part.text) parts.push({ text: part.text });
        else if (part.type === 'image_url') {
          const url = part.image_url?.url || '';
          if (url.startsWith('data:')) {
            const [meta, data] = url.split(',');
            const mimeType = meta.slice(5).split(';')[0];
            parts.push({ inlineData: { mimeType, data } });
          }
        }
      }
      return parts;
    };

    for (const msg of messages) {
      if (msg.role === 'system') {
        systemText += (systemText ? '\n' : '') + (typeof msg.content === 'string' ? msg.content : '');
      } else if (msg.role === 'assistant' && msg._rawBlocksProvider === 'gemini' && Array.isArray(msg._rawBlocks) && msg._rawBlocks.length) {
        // Exact replay — required to keep thoughtSignature intact. Gated on the
        // provider tag for the same cross-provider-switch reason as Anthropic's
        // replay branch above.
        contents.push({ role: 'model', parts: msg._rawBlocks });
        for (const tc of (msg.tool_calls || [])) if (tc.id) idToName[tc.id] = tc.function?.name || '';
      } else if (msg.role === 'assistant' && msg.tool_calls?.length) {
        // No native rawBlocks available (e.g. history from a different provider) —
        // reconstruct a best-effort functionCall-only turn.
        const parts = [];
        if (msg.content) parts.push({ text: String(msg.content) });
        for (const tc of msg.tool_calls) {
          let args = {};
          try { args = JSON.parse(tc.function?.arguments || '{}'); } catch {}
          parts.push({ functionCall: { name: tc.function?.name || '', args } });
          if (tc.id) idToName[tc.id] = tc.function?.name || '';
        }
        contents.push({ role: 'model', parts });
      } else if (msg.role === 'tool') {
        const name = idToName[msg.tool_call_id] || 'unknown_function';
        const responsePart = { functionResponse: { name, response: { result: String(msg.content) } } };
        const last = contents[contents.length - 1];
        if (last?.role === 'user' && last.parts.every(p => p.functionResponse)) last.parts.push(responsePart);
        else contents.push({ role: 'user', parts: [responsePart] });
      } else if (Array.isArray(msg.content)) {
        const parts = toGeminiParts(msg.content);
        if (parts.length) contents.push({ role: msg.role === 'assistant' ? 'model' : 'user', parts });
      } else {
        const text = typeof msg.content === 'string' ? msg.content : '';
        if (text || msg.role === 'user') contents.push({ role: msg.role === 'assistant' ? 'model' : 'user', parts: text ? [{ text }] : [{ text: '' }] });
      }
    }

    const geminiTools = toolsApi.length
      ? [{ functionDeclarations: toolsApi.map(t => ({
          name: t.function.name,
          description: t.function.description || '',
          parameters: t.function.parameters || { type: 'object', properties: {} },
        })) }]
      : undefined;

    // Gemini 3 takes a thinkingLevel whose deepest is "high"; 2.5 a token budget.
    const askedLevel = thinking.normalizeThinkingLevel(levelFor(provider, signal));
    const gThink = thinking.geminiThinking(model, askedLevel);
    thinking.noteThinkingLimit(provider, model, askedLevel, gThink.used);
    const body = {
      contents,
      ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
      ...(geminiTools ? { tools: geminiTools } : {}),
      generationConfig: {
        temperature,
        maxOutputTokens: gThink.maxOutputTokens,
        ...(gThink.thinkingConfig ? { thinkingConfig: gThink.thinkingConfig } : {}),
      },
    };

    const base = (baseUrl || GEMINI_NATIVE_BASE).replace(/\/$/, '');
    const url = base + '/v1beta/models/' + encodeURIComponent(model) + ':streamGenerateContent?alt=sse';
    const response = await fetchWithRetry(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
      signal: signal || provider.abortController?.signal,
    });

    if (!response.ok || !response.body) {
      const txt = await response.text();
      throw new Error('Gemini API error ' + response.status + ': ' + txt);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let text = '';
    const nativeToolCalls = [];
    const tokenCounts = { prompt: 0, completion: 0 };
    const rawBlocks = []; // exact parts, replayed verbatim next turn
    let thinkingStarted = false;

    const processLine = (line) => {
      const dataLine = line.startsWith('data: ') ? line.slice(6).trim() : null;
      if (!dataLine || dataLine === '[DONE]') return;
      let evt;
      try { evt = JSON.parse(dataLine); } catch { return; }
      if (evt.usageMetadata) {
        tokenCounts.prompt = evt.usageMetadata.promptTokenCount || tokenCounts.prompt;
        tokenCounts.completion = evt.usageMetadata.candidatesTokenCount || tokenCounts.completion;
      }
      const parts = evt.candidates?.[0]?.content?.parts || [];
      for (const part of parts) {
        if (part.functionCall) {
          const id = part.functionCall.id || (part.functionCall.name + '_' + Math.random().toString(16).slice(2, 10));
          nativeToolCalls.push({ id, function: { name: part.functionCall.name, arguments: JSON.stringify(part.functionCall.args || {}) } });
          rawBlocks.push(part); // preserves thoughtSignature on this part, if present
        } else if (part.thought) {
          if (!thinkingStarted) {
            thinkingStarted = true;
            provider.view?.webview.postMessage({ type: 'statusText', text: 'Reasoning…' });
          }
          // A thought part carries its reasoning text in `part.text` — surface it.
          if (typeof part.text === 'string' && part.text) emitThinking(provider, signal, part.text);
          rawBlocks.push(part);
        } else if (typeof part.text === 'string') {
          text += part.text;
          rawBlocks.push(part);
          if (thinkingStarted) provider.view?.webview.postMessage({ type: 'statusText', text: 'Working…' });
          if (onChunk) onChunk(part.text);
          else provider.view?.webview.postMessage({ type: 'chunk', text: part.text });
        }
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) processLine(line);
    }
    buffer += decoder.decode();
    if (buffer.trim()) buffer.split('\n').forEach(processLine);

    return { text, nativeToolCalls, tokenCounts, rawBlocks };
  }

  function extractJsonObjects(text) {
    const events = [];
    let pos = 0;
    while (pos < text.length) {
      while (pos < text.length && text[pos] !== '{') pos++;
      if (pos >= text.length) break;
      const start = pos;
      let depth = 0;
      let inString = false;
      let escaped = false;
      let end = -1;
      for (let i = pos; i < text.length; i++) {
        const ch = text[i];
        if (escaped) { escaped = false; continue; }
        if (ch === '\\') { escaped = true; continue; }
        if (ch === '"') { inString = !inString; continue; }
        if (inString) continue;
        if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) { end = i + 1; break; }
        }
      }
      if (end === -1) break;
      const jsonText = text.slice(start, end);
      try { events.push(JSON.parse(jsonText)); } catch {}
      pos = end;
    }
    return events;
  }

  function parseToolCalls(text) {
    const calls = [];

    const CLOSE = '(?:</tool\\s*>|<\\|tool_call_end\\|>)';
    const regex1 = new RegExp('<tool\\s+name="([^"]+)"[^>]*>([\\s\\S]*?)' + CLOSE, 'g');
    let match;
    while ((match = regex1.exec(text)) !== null) {
      const name = match[1].trim();
      // A tool that takes no arguments has nothing to put between the tags, and
      // models write it exactly that way: `<tool name="finish"></tool>`. An
      // empty body is not malformed JSON, it is the absence of arguments — but
      // JSON.parse('') throws, so this used to become a __parse_error__ call and
      // the tool never ran. Affects every zero-argument tool: finish,
      // request_more_tools, git_status.
      const body = match[2].trim();
      if (!body) { calls.push({ name, args: {} }); continue; }
      try {
        calls.push({ name, args: JSON.parse(body) });
      } catch {
        const fixed = body.replace(/,\s*}/, '}').replace(/'/g, '"');
        try { calls.push({ name, args: JSON.parse(fixed) }); }
        catch (e) { calls.push({ name: '__parse_error__', args: { tool: name, error: e.message } }); }
      }
    }

    const regex2 = /<\|tool_call_begin\|>([\s\S]*?)<\|tool_call_end\|>/g;
    while ((match = regex2.exec(text)) !== null) {
      try {
        const obj = JSON.parse(match[1].trim());
        if (obj.name) calls.push({ name: obj.name, args: obj.parameters || obj.arguments || obj.args || {} });
      } catch {}
    }

    const regex3 = /```(?:json)?\s*\n(\{[\s\S]*?\})\s*\n```/g;
    while ((match = regex3.exec(text)) !== null) {
      try {
        const obj = JSON.parse(match[1]);
        const toolName = obj.tool || obj.function || obj.name;
        const toolArgs = obj.arguments || obj.parameters || obj.args || {};
        // mcp__<server>__<tool> is Navy's own reserved namespace for connected MCP
        // servers — allow it through even though it's not in the static TOOLS list
        // (that list only knows the built-ins). A name that doesn't correspond to
        // an actually-connected server is handled gracefully by McpManager.call().
        if (toolName && (TOOLS.some(t => t.name === toolName) || /^mcp__/.test(toolName))) {
          calls.push({ name: toolName, args: toolArgs });
        }
      } catch {}
    }

    // Bare JSON tool calls — small local models (qwen-coder, llama, etc.) often
    // can't use native tool calling or the XML format and just print the call as
    // raw JSON text. Fallback only: fire when nothing else matched AND the object
    // clearly names a KNOWN tool with an arguments object, so we never mistake
    // JSON the user is merely discussing for a tool call.
    if (calls.length === 0) {
      for (const obj of extractJsonObjects(text)) {
        if (!obj || typeof obj !== 'object') continue;
        const name = obj.name || obj.tool || obj.function;
        const rawArgs = obj.arguments ?? obj.parameters ?? obj.args ?? obj.input;
        if (typeof name !== 'string' || rawArgs === undefined) continue;
        if (!TOOLS.some(t => t.name === name) && !/^mcp__/.test(name)) continue;
        let args = rawArgs;
        if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
        calls.push({ name, args: args && typeof args === 'object' ? args : {} });
      }
    }

    return calls;
  }

  function extractCodeEdits(text) {
    const edits = [];
    // Fence length bounded — `{3,}` plus the \2 backreference backtracks
    // quadratically on a long backtick run, and this parses raw model output.
    // Real fences are 3-4 backticks; 8 covers every legitimate case.
    const regex = /(^|\n)(`{3,8})(\w+)?(?::([^\s\n]+))?\n([\s\S]*?)\n\2($|\n)/g;
    let match;
    while ((match = regex.exec(text)) !== null) {
      const language = match[3] || '';
      const filePath = match[4] || '';
      const code = match[5];
      if (!filePath) continue;
      edits.push({ language, path: filePath, code });
    }
    return edits;
  }

  
module.exports = { streamAssistant, parseToolCalls, extractCodeEdits, applyAnthropicCacheControl, isGeminiThinkingModel };
