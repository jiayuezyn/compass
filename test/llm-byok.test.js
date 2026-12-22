const test = require('node:test');
const assert = require('node:assert');
const { byokFromHeaders, withLLM, llmConfig, hasLLM, callLLM } = require('../lib/llm');

test('byok: accepts only allow-listed providers', () => {
  assert.strictEqual(byokFromHeaders({ 'x-llm-provider': 'evil', 'x-llm-key': 'k' }), null);
  assert.strictEqual(byokFromHeaders({ 'x-llm-provider': 'gemini' }), null);
  assert.strictEqual(byokFromHeaders({ 'x-llm-provider': 'groq', 'x-llm-key': 'a b' }), null);
  const g = byokFromHeaders({ 'x-llm-provider': 'Gemini', 'x-llm-key': 'abc' });
  assert.match(g.endpoint, /^https:\/\/generativelanguage\.googleapis\.com\//);
  assert.strictEqual(g.model, 'gemini-2.5-flash');
});

test('byok: bad model name falls back to provider default', () => {
  const c = byokFromHeaders({ 'x-llm-provider': 'groq', 'x-llm-key': 'k', 'x-llm-model': 'x"; DROP' });
  assert.strictEqual(c.model, 'llama-3.3-70b-versatile');
  const ok = byokFromHeaders({ 'x-llm-provider': 'groq', 'x-llm-key': 'k', 'x-llm-model': 'openai/gpt-oss-20b' });
  assert.strictEqual(ok.model, 'openai/gpt-oss-20b');
});

test('byok: key is scoped to the request and sent to the provider', async () => {
  const cfg = byokFromHeaders({ 'x-llm-provider': 'groq', 'x-llm-key': 'visitor-key' });
  const realFetch = global.fetch;
  let seen;
  global.fetch = async (url, init) => {
    seen = { url, auth: init.headers.Authorization, model: JSON.parse(init.body).model };
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'hi' } }] }) };
  };
  try {
    await withLLM(cfg, async () => {
      assert.ok(hasLLM());
      await new Promise((r) => setTimeout(r, 1)); // survives async hops
      const out = await callLLM([{ role: 'user', content: 'x' }]);
      assert.strictEqual(out.content, 'hi');
    });
  } finally {
    global.fetch = realFetch;
  }
  assert.strictEqual(seen.url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.strictEqual(seen.auth, 'Bearer visitor-key');
  assert.strictEqual(seen.model, 'llama-3.3-70b-versatile');
  assert.notStrictEqual(llmConfig().key, 'visitor-key'); // gone outside the request
});
