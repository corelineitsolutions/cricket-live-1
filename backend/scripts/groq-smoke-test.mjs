/**
 * Direct Groq (OpenAI-compatible) smoke test — bypasses Nest/Ask planner.
 *
 * On the server (from backend/ with .env loaded):
 *   node --env-file=.env scripts/groq-smoke-test.mjs
 *
 * Or:
 *   LLM_BASE_URL=https://api.groq.com/openai/v1 \
 *   LLM_API_KEY=gsk_... \
 *   LLM_MODEL=llama-3.3-70b-versatile \
 *   node scripts/groq-smoke-test.mjs
 *
 * Prints latency + status for a tiny chat call (no tools) and one with a fake tool.
 * Exit 0 = OK, 1 = HTTP/config error, 2 = rate limited (429).
 */
const base = (process.env.LLM_BASE_URL || '').replace(/\/+$/, '');
const key = process.env.LLM_API_KEY || '';
const model = (process.env.LLM_MODEL || '').trim();
const timeoutMs = Number(process.env.LLM_TIMEOUT_MS || 20000);

function redact(s) {
  if (!s) return '(empty)';
  if (s.length <= 8) return '***';
  return `${s.slice(0, 4)}…${s.slice(-4)} (${s.length} chars)`;
}

async function once(label, body) {
  const url = `${base}/chat/completions`;
  const t0 = Date.now();
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    console.log(JSON.stringify({ label, ok: false, error: String(err), ms: Date.now() - t0 }));
    return { status: 0, retryAfter: null };
  }
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* ignore */
  }
  const retryAfter = res.headers.get('retry-after');
  const content = json?.choices?.[0]?.message?.content ?? null;
  const toolCalls = json?.choices?.[0]?.message?.tool_calls ?? null;
  console.log(
    JSON.stringify(
      {
        label,
        ok: res.ok,
        status: res.status,
        retryAfter,
        ms: Date.now() - t0,
        model: json?.model ?? model,
        usage: json?.usage ?? null,
        contentPreview: typeof content === 'string' ? content.slice(0, 120) : content,
        toolCallNames: Array.isArray(toolCalls) ? toolCalls.map((c) => c?.function?.name).filter(Boolean) : null,
        error: json?.error ?? (res.ok ? null : text.slice(0, 240)),
      },
      null,
      0,
    ),
  );
  return { status: res.status, retryAfter };
}

console.log('=== Groq / OpenAI-compatible smoke ===');
console.log(
  JSON.stringify({
    baseUrl: base || '(missing LLM_BASE_URL)',
    model: model || '(missing LLM_MODEL)',
    apiKey: redact(key),
    timeoutMs,
  }),
);

if (!base || !model) {
  console.error('Set LLM_BASE_URL and LLM_MODEL (and LLM_API_KEY for Groq).');
  process.exit(1);
}

const plain = await once('plain-chat', {
  model,
  temperature: 0.2,
  max_tokens: 64,
  messages: [
    { role: 'system', content: 'Reply in one short sentence.' },
    { role: 'user', content: 'Say only: groq-ok' },
  ],
});

const withTool = await once('tool-call', {
  model,
  temperature: 0.2,
  max_tokens: 128,
  messages: [
    { role: 'system', content: 'You must call get_match for live score questions.' },
    { role: 'user', content: 'What is the score in this match?' },
  ],
  tools: [
    {
      type: 'function',
      function: {
        name: 'get_match',
        description: 'Get live match summary',
        parameters: {
          type: 'object',
          properties: { matchId: { type: 'string' } },
          required: ['matchId'],
        },
      },
    },
  ],
  tool_choice: 'auto',
});

if (plain.status === 429 || withTool.status === 429) {
  console.error('RESULT: RATE LIMITED (429). Groq free tier / RPM exceeded — wait Retry-After, or use LLM_PROVIDER=mock / raise limits.');
  process.exit(2);
}
if (plain.status < 200 || plain.status >= 300 || withTool.status < 200 || withTool.status >= 300) {
  console.error('RESULT: FAILED (non-429 HTTP error). Check model id + API key.');
  process.exit(1);
}
console.log('RESULT: OK — model responds. If Ask still returns AI_BUSY, the planner is sending too many Groq calls or shared quota is exhausted.');
process.exit(0);
