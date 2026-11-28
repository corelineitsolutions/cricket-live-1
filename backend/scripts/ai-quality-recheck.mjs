#!/usr/bin/env node
/** Focused recheck of quality fixes against live AI. */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const base = (process.env.AI_BASE || 'https://backend.cricketmasterlineai.com').replace(/\/+$/, '');
const matchId = process.env.MATCH_ID || '14835';
const delayMs = Number(process.env.DELAY_MS || 4000);
const retries = Number(process.env.RETRIES || 4);
const busyWaitMs = Number(process.env.BUSY_WAIT_MS || 18000);
const timeoutMs = Number(process.env.TIMEOUT_MS || 90000);
const outPath = resolve(process.env.OUT || resolve(__dirname, '../tmp/live-ai-quality-recheck.jsonl'));

const QUESTIONS = [
  { id: 'ipl-2024', q: 'Who won IPL 2024?', live: false, expect: /Kolkata Knight Riders|KKR/i },
  { id: 'titles', q: 'Which team has won the most IPL titles?', live: false, expect: /Chennai Super Kings|CSK|titles?/i },
  { id: 'mi-times', q: 'How many times have Mumbai Indians won the IPL?', live: false, expect: /Mumbai Indians|title|5|4|3/i },
  { id: 'most-finals', q: 'Which team has reached the most IPL finals?', live: false, expect: /final|title|Chennai|Mumbai|archive/i },
  { id: 'rohit-hinglish', q: 'Rohit sharma ne ipl me kitne centry mare', live: false, expect: /Rohit|Sharma|RG Sharma|hundred|centur|शतक|\d+/i },
  { id: 'bumrah-hinglish', q: 'bumrah ne ipl me kitne wkt liye', live: false, expect: /Bumrah|wicket|विकेट|\d+/i },
  { id: 'wc-2023', q: 'Who won the 2023 Cricket World Cup?', live: false, expect: /Australia/i },
  { id: 'lang-switch', q: 'same answer English me bata', live: true, expect: /previous answer|Ask your cricket|Boland|Knights|score|Target|overs|do not keep/i },
  { id: 'meta-ask', q: 'Ask for a tournament winner without specifying the year.', live: false, expect: /directly|which year|tournament|IPL|winner/i },
  { id: 'target-rr', q: 'target kitna mila aur run rate kya chahiye', live: true, expect: /target|run rate|RR|need|chahiye|overs|balls|score|\d+/i },
  { id: 'wickets-hypo', q: 'अगर दो विकेट गिर जाएं तो जीतने की संभावना कितनी बदलेगी?', live: true, expect: /hypothetical|remodel|उपलब्ध|estimate|संभावना|win%/i },
  { id: 'rohit-hi', q: 'रोहित शर्मा ने आईपीएल में कितने शतक लगाए हैं?', live: false, expect: /Rohit|Sharma|शतक|hundred|centur|\d+/i },
];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function askOnce(item, attempt) {
  const body = {
    question: item.q.slice(0, 500),
    language: /[\u0900-\u097F]/.test(item.q) ? 'hi' : 'en',
    deviceId: `qual-${item.id}-a${attempt}-${Date.now().toString(36)}`,
    ...(item.live ? { matchId } : {}),
  };
  const started = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(`${base}/api/v1/ai/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
    const json = await res.json().catch(() => null);
    const ok = res.ok && json?.success === true;
    const answer = ok ? String(json?.data?.answer ?? '') : '';
    return {
      id: item.id,
      question: item.q,
      ok,
      status: res.status,
      code: json?.code ?? null,
      latencyMs: Date.now() - started,
      answer,
      preview: answer.slice(0, 220).replace(/\s+/g, ' '),
      mocked: json?.data?.mocked ?? null,
      sources: json?.data?.sources ?? [],
      passExpect: ok && item.expect.test(answer),
      error: ok ? null : json?.message || `HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      id: item.id,
      question: item.q,
      ok: false,
      status: 0,
      code: err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK',
      latencyMs: Date.now() - started,
      answer: '',
      preview: '',
      mocked: null,
      sources: [],
      passExpect: false,
      error: String(err?.message || err),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function ask(item) {
  let last = await askOnce(item, 1);
  for (let attempt = 2; attempt <= retries + 1 && (last.code === 'AI_BUSY' || last.status === 429 || last.status === 503); attempt++) {
    const wait = busyWaitMs * (attempt - 1);
    console.log(`  retry ${item.id} after ${wait}ms`);
    await sleep(wait);
    last = await askOnce(item, attempt);
  }
  return last;
}

console.log(`Quality recheck → ${base} MATCH_ID=${matchId}`);
await mkdir(dirname(outPath), { recursive: true });
const rows = [];
for (let i = 0; i < QUESTIONS.length; i++) {
  if (delayMs) await sleep(delayMs);
  const row = await ask(QUESTIONS[i]);
  rows.push(row);
  const tag = !row.ok ? 'FAIL' : row.passExpect ? 'PASS' : 'WEAK';
  console.log(`[${i + 1}/${QUESTIONS.length}] ${tag} ${row.id} ${row.latencyMs}ms`);
  console.log(`  Q: ${row.question}`);
  console.log(`  A: ${row.preview || row.error}`);
}
await writeFile(outPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
const pass = rows.filter((r) => r.passExpect).length;
const weak = rows.filter((r) => r.ok && !r.passExpect).length;
const fail = rows.filter((r) => !r.ok).length;
console.log('\n=== SUMMARY ===');
console.log(`pass=${pass} weak=${weak} fail=${fail} / ${rows.length}`);
console.log('out', outPath);
