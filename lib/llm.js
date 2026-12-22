/**
 * lib/llm.js — shared LLM configuration and call wrapper.
 * Reads env vars, provides callLLM() and callLLMWithTools().
 */

// ---------- env (minimal loader, shared) ----------
(function loadEnv() {
  try {
    const fs = require('fs');
    const envPath = require('path').join(__dirname, '..', '.env');
    if (!fs.existsSync(envPath)) return;
    for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && process.env[m[1]] === undefined) {
        process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
      }
    }
  } catch {}
})();

const LLM_ENDPOINT = process.env.LLM_ENDPOINT || '';
const LLM_API_KEY = process.env.LLM_API_KEY || '';
const LLM_MODEL = process.env.LLM_MODEL || '';

// ---------- bring-your-own-key (BYOK) ----------
// A visitor can send their own key per request. Only these providers are accepted,
// so a visitor can never point the server at an arbitrary URL. The key lives only
// for the request (AsyncLocalStorage) and is never stored or logged.
const BYOK_PROVIDERS = {
  gemini: {
    endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    defaultModel: 'gemini-2.5-flash',
  },
  groq: {
    endpoint: 'https://api.groq.com/openai/v1/chat/completions',
    defaultModel: 'llama-3.3-70b-versatile',
  },
};
const { AsyncLocalStorage } = require('async_hooks');
const requestLLM = new AsyncLocalStorage();

/** Build a per-request config from BYOK headers, or null if absent/invalid. */
function byokFromHeaders(headers = {}) {
  const provider = String(headers['x-llm-provider'] || '').toLowerCase();
  const key = String(headers['x-llm-key'] || '').trim();
  const p = BYOK_PROVIDERS[provider];
  if (!p || !key || key.length > 256 || /\s/.test(key)) return null;
  const model = String(headers['x-llm-model'] || '').trim();
  return {
    endpoint: p.endpoint,
    key,
    model: /^[\w.\-\/:]{1,80}$/.test(model) ? model : p.defaultModel,
    provider,
  };
}

/** Run fn with a per-request LLM config (null = use the server's env config). */
function withLLM(cfg, fn) { return requestLLM.run(cfg || null, fn); }

/** The LLM config in effect: the visitor's key if they sent one, else the server's. */
function llmConfig() {
  const byok = requestLLM.getStore();
  if (byok) return byok;
  return { endpoint: LLM_ENDPOINT, key: LLM_API_KEY, model: LLM_MODEL, provider: LLM_API_KEY ? 'server' : null };
}
const hasLLM = () => { const c = llmConfig(); return !!(c.endpoint && c.key); };

const safeParseJSON = (s) => {
  if (!s) return null;
  try { return JSON.parse(s); } catch {}
  const m = s.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch {} }
  return null;
};

/**
 * Call the LLM (OpenAI-compatible chat completions).
 * @param {Array} messages - [{role, content}, ...]
 * @param {Object} opts - { json: bool, timeoutMs: number }
 * @returns {{content: string, usage: {prompt_tokens,completion_tokens,total_tokens}|null}}
 *   - content is '' if not configured/failed (never null, so `if (content)` checks still work).
 *   - usage is null if the provider omitted it (never throws on a missing field).
 */
async function callLLM(messages, { json = false, timeoutMs = 25000 } = {}) {
  const cfg = llmConfig();
  if (!cfg.endpoint || !cfg.key) return { content: '', usage: null };
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const body = {
      model: cfg.model,
      messages,
      temperature: 0.2,
      max_tokens: json ? 1600 : 1200
    };
    if (json) body.response_format = { type: 'json_object' };
    const res = await fetch(cfg.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${cfg.key}`
      },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`LLM HTTP ${res.status}: ${txt.slice(0, 200)}`);
    }
    const data = await res.json();
    return { content: data?.choices?.[0]?.message?.content || '', usage: data?.usage || null };
  } finally {
    clearTimeout(t);
  }
}

/**
 * Call the LLM with tools (function calling). Runs the full agent loop:
 * LLM → tool_call → execute tool → feed result back → LLM → ... until no more tool_calls.
 *
 * @param {Array} messages - initial conversation messages
 * @param {Array} tools - OpenAI-format tool definitions [{type:'function', function:{name, description, parameters}}]
 * @param {Object} toolHandlers - { toolName: async (args) => string }
 * @param {Object} opts - { maxSteps: number, timeoutMs: number, onStep: (msg) => void }
 * @returns {Object} - { messages: fullConversation, finalContent: string, toolCallsMade: number,
 *   usage: {prompt_tokens,completion_tokens,total_tokens}|null } — usage is the SUM across every
 *   LLM call this loop made (one per step), or null if the provider never sent usage at all.
 */
async function callLLMWithTools(messages, tools, toolHandlers, opts = {}) {
  const { maxSteps = 6, timeoutMs = 30000, onStep = null } = opts;
  const cfg = llmConfig();
  const conversation = [...messages];
  let toolCallsMade = 0;
  let usage = null;
  const addUsage = (u) => {
    if (!u) return;
    usage = usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    usage.prompt_tokens += u.prompt_tokens || 0;
    usage.completion_tokens += u.completion_tokens || 0;
    usage.total_tokens += u.total_tokens || 0;
  };

  for (let step = 0; step < maxSteps; step++) {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), timeoutMs);
    let data;
    try {
      const res = await fetch(cfg.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${cfg.key}` },
        body: JSON.stringify({
          model: cfg.model,
          messages: conversation,
          tools,
          tool_choice: 'auto',
          temperature: 0.2,
          max_tokens: 2000
        }),
        signal: controller.signal
      });
      clearTimeout(t);
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        throw new Error(`LLM HTTP ${res.status}: ${txt.slice(0, 200)}`);
      }
      data = await res.json();
    } catch (e) {
      clearTimeout(t);
      throw e;
    }
    addUsage(data?.usage);

    const msg = data?.choices?.[0]?.message;
    if (!msg) break;

    // Add assistant message (may have content and/or tool_calls)
    conversation.push({
      role: 'assistant',
      content: msg.content || '',
      ...(msg.tool_calls ? { tool_calls: msg.tool_calls } : {})
    });

    // If no tool calls, we're done — return final content
    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      return { messages: conversation, finalContent: msg.content || '', toolCallsMade, usage };
    }

    // Execute each tool call and feed results back
    for (const tc of msg.tool_calls) {
      const fnName = tc.function.name;
      const fnArgs = safeParseJSON(tc.function.arguments) || {};
      if (onStep) onStep(`🔧 ${fnName}(${JSON.stringify(fnArgs).slice(0, 100)})`);

      let result;
      try {
        const handler = toolHandlers[fnName];
        if (handler) {
          result = await handler(fnArgs);
        } else {
          result = `Error: unknown tool "${fnName}"`;
        }
      } catch (e) {
        result = `Error executing ${fnName}: ${e.message}`;
      }

      toolCallsMade++;
      conversation.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: typeof result === 'string' ? result : JSON.stringify(result)
      });
    }
  }

  // Exhausted maxSteps — return whatever we have
  const lastAssistant = [...conversation].reverse().find(m => m.role === 'assistant');
  return {
    messages: conversation,
    finalContent: lastAssistant?.content || '',
    toolCallsMade,
    truncated: true,
    usage
  };
}

/**
 * Tracks LLM token usage across a whole search (parse → gather → extract → match).
 * `add(callType, usage)` is a no-op if usage is null/undefined (provider omitted it,
 * or the LLM wasn't configured) — totals/calls just stay at their prior values.
 */
function createUsageTracker() {
  const totals = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const calls = [];
  return {
    add(callType, usage) {
      if (!usage) return;
      const promptTokens = usage.prompt_tokens || 0;
      const completionTokens = usage.completion_tokens || 0;
      const totalTokens = usage.total_tokens || (promptTokens + completionTokens);
      totals.promptTokens += promptTokens;
      totals.completionTokens += completionTokens;
      totals.totalTokens += totalTokens;
      calls.push({ callType, promptTokens, completionTokens, totalTokens });
    },
    totals,
    calls,
  };
}

module.exports = {
  LLM_ENDPOINT,
  LLM_API_KEY,
  LLM_MODEL,
  callLLM,
  callLLMWithTools,
  safeParseJSON,
  createUsageTracker,
  isConfigured: !!LLM_API_KEY,
  BYOK_PROVIDERS,
  byokFromHeaders,
  withLLM,
  llmConfig,
  hasLLM,
};
