#!/usr/bin/env node
/** Focused recheck of quality fixes against live AI. */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const base = (process.env.AI_BASE || 'https://backend.cricketmasterlineai.com').replace(/\/+$/, '');
const matchId = process.env.MATCH_ID || '14835';
const delayMs = Number(process.env.DELAY_MS || 4500);
const retries = Number(process.env.RETRIES || 5);
const busyWaitMs = Number(process.env.BUSY_WAIT_MS || 20000);
const timeoutMs = Number(process.env.TIMEOUT_MS || 90000);
const outPath = resolve(process.env.OUT || resolve(__dirname, '../tmp/live-ai-quality-next.jsonl'));

const QUESTIONS = [
  { id: 'bumrah-wkt', q: 'bumrah ne ipl me kitne wkt liye', live: false, expect: /wicket|विकेट|\d+/i, reject: /75 runs/i },
  { id: 'rohit-centry', q: 'Rohit sharma ne ipl me kitne centry mare', live: false, expect: /hundred|शतक|2/i },
  { id: 'rohit-hi', q: 'रोहित शर्मा ने आईपीएल में कितने शतक लगाए हैं?', live: false, expect: /hundred|शतक|Rohit|Sharma|\d+/i },
  { id: 'mi-times', q: 'How many times have Mumbai Indians won the IPL?', live: false, expect: /Mumbai Indians|5/i },
  { id: 'most-finals', q: 'Which team has reached the most IPL finals?', live: false, expect: /title|final|Chennai|Mumbai|archive/i },
  { id: 'wickets-hypo', q: 'अगर दो विकेट गिर जाएं तो जीतने की संभावना कितनी बदलेगी?', live: true, expect: /काल्पनिक|hypothetical|remodel|संभावना|estimate|उपलब्ध/i },
  { id: 'lang-switch', q: 'same answer English me bata', live: true, expect: /Boland|Knights|score|previous answer|Ask your cricket|Target|need/i },
  { id: 'meta-ask', q: 'Ask for a tournament winner without specifying the year.', live: false, expect: /directly|which year|tournament/i },
  { id: 'target-rr', q: 'target kitna mila aur run rate kya chahiye', live: true, expect: /Target|RR|need|\d+/i },
  { id: 'ipl-2024', q: 'Who won IPL 2024?', live: false, expect: /Kolkata Knight Riders/i },
  { id: 'wc-2011', q: 'What was the result of the 2011 ODI World Cup final?', live: false, expect: /India/i },
  { id: 'orange-2024', q: 'Who scored the most runs in IPL 2024?', live: false, expect: /runs|Kohli|Gaikwad|head|archive|Cricsheet|\d+/i },
];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function askOnce(item, attempt) {
  const body = {
    question: item.q.slice(0, 500),
    language: /[\u0900-\u097F]/.test(item.q) ? 'hi' : 'en',
    deviceId: `qual2-${item.id}-a${attempt}-${Date.now().toString(36)}`,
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
    const passExpect = ok && item.expect.test(answer) && !(item.reject && item.reject.test(answer));
    return {
      id: item.id,
      question: item.q,
      ok,
      status: res.status,
      code: json?.code ?? null,
      latencyMs: Date.now() - started,
      answer,
      preview: answer.slice(0, 240).replace(/\s+/g, ' '),
      mocked: json?.data?.mocked ?? null,
      sources: json?.data?.sources ?? [],
      passExpect,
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

console.log(`Next quality recheck → ${base} MATCH_ID=${matchId}`);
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
await writeFile(outPath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
const pass = rows.filter((r) => r.passExpect).length;
const weak = rows.filter((r) => r.ok && !r.passExpect).length;
const fail = rows.filter((r) => !r.ok).length;
console.log('\n=== SUMMARY ===');
console.log(`pass=${pass} weak=${weak} fail=${fail} / ${rows.length}`);
console.log('out', outPath);
