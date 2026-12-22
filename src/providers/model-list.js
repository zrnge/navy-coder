// What a provider's own /models list says about each model, beyond its id.
//
// The OpenAI shape is only {id}; gateways put the rest wherever they like.
// Three things are worth reading, because the list is already being fetched
// and the provider's own answer beats any table Navy ships:
//
//   * the context window - how much Navy may send;
//   * the price - a gateway resells other vendors' models at its own rates, so
//     pricing "anthropic/claude-opus-4-8" on DeepInfra from the built-in
//     Anthropic row would show a confident, wrong number;
//   * whether the model can be chatted with at all, from this client.
//
// Pure, and every reader answers "unknown" (null / keep) for a shape it does
// not recognise: an unread field must never drop a model or invent a number.

// Context window in tokens, or null.
//   OpenRouter: context_length          vLLM: max_model_len
//   DeepInfra:  metadata.context_length OpenCode: limit.context
function contextOf(m) {
  if (!m || typeof m !== 'object') return null;
  const ctx = Number(m.context_length ?? m.max_context_length ?? m.max_model_len ?? m.context_window
    ?? m.metadata?.context_length ?? m.limit?.context);
  return Number.isFinite(ctx) && ctx > 0 ? ctx : null;
}

// List price in USD per 1M tokens as {in, out}, or null when the entry does not
// state both. Only shapes verified against the live lists are read:
//   DeepInfra: metadata.pricing.{input_tokens, output_tokens}
//   OpenCode:  cost.text.{input, output}.price
// A free model is {in: 0, out: 0} - a real answer, not a missing one.
function priceOf(m) {
  if (!m || typeof m !== 'object') return null;
  const pair = (i, o) => {
    if (i === undefined || i === null || o === undefined || o === null) return null;
    const a = Number(i), b = Number(o);
    return Number.isFinite(a) && Number.isFinite(b) && a >= 0 && b >= 0 ? { in: a, out: b } : null;
  };
  const di = m.metadata?.pricing;
  if (di && typeof di === 'object') return pair(di.input_tokens, di.output_tokens);
  const oc = m.cost?.text;
  if (oc && typeof oc === 'object') return pair(oc.input?.price, oc.output?.price);
  return null;
}

// Whether `provider`'s list entry is a model Navy can hold a turn with.
//   deepinfra: its list is everything it hosts - image, video and speech
//     generators, transcribers, embedders - each tagged; only `chat` ones talk.
//   opencode (Zen): its free-tier models answer the OpenCode client only
//     ("Free-tier chat models require OpenCode; use paid models or Go from
//     other clients"), so listing them would offer models that refuse Navy.
//     Go's free models are part of the subscription and stay.
function usableModel(provider, m) {
  if (!m || typeof m !== 'object') return true;
  if (provider === 'deepinfra') {
    const tags = m.metadata?.tags;
    return Array.isArray(tags) ? tags.includes('chat') : true;
  }
  if (provider === 'opencode') {
    const price = priceOf(m);
    const free = /-free$/i.test(String(m.id || '')) || Boolean(price && price.in === 0 && price.out === 0);
    return !free;
  }
  return true;
}

// `ids` without the models `provider` lists but Navy cannot use. `raw` maps an
// id to its list entry. Never filters down to nothing: a provider that changes
// its tagging should cost a long dropdown, not an empty one.
function usableModels(provider, ids, raw) {
  if (!Array.isArray(ids) || !raw || typeof raw.get !== 'function') return ids;
  const kept = ids.filter(id => usableModel(provider, raw.get(id)));
  return kept.length ? kept : ids;
}

module.exports = { contextOf, priceOf, usableModel, usableModels };
