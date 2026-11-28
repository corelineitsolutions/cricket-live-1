#!/usr/bin/env node
/**
 * Ask 50 random bank questions against live AI.
 *
 *   AI_BASE=https://backend.cricketmasterlineai.com MATCH_ID=14835 node scripts/ai-random-50-live.mjs
 */
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const base = (process.env.AI_BASE || 'https://backend.cricketmasterlineai.com').replace(/\/+$/, '');
const matchId = process.env.MATCH_ID?.trim() || '';
const delayMs = Math.max(0, Number(process.env.DELAY_MS || 1200) || 1200);
const retries = Math.max(0, Number(process.env.RETRIES || 3) || 3);
const busyWaitMs = Math.max(1000, Number(process.env.BUSY_WAIT_MS || 12000) || 12000);
const timeoutMs = Math.max(5000, Number(process.env.TIMEOUT_MS || 90000) || 90000);
const sample = Math.max(1, Number(process.env.SAMPLE || 50) || 50);
const outPath = resolve(process.env.OUT || resolve(__dirname, '../tmp/live-ai-50-random-results.jsonl'));
const bankPath = resolve(process.env.BANK || resolve(__dirname, '../../questions/cricket_ai_test_question_bank.txt'));

function needsMatch(id, text) {
  if (id >= 1 && id <= 55) return true;
  if (id >= 176 && id <= 190) return true;
  return /current score|this match|this venue|winning chance|required run|projected|next \d+ over|chase/i.test(text);
}

function cleanQuestion(raw) {
  return raw
    .trim()
    .replace(/\s*\((?:Check|Ask|Use|Clarify|The AI|Give|Provide|Define|If no|If the|Otherwise).*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseBank(text) {
  const items = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\d{1,3})\.\s+(.+)\s*$/.exec(line.trim());
    if (!m) continue;
    const id = Number(m[1]);
    const question = cleanQuestion(m[2]);
    if (question.length < 2) continue;
    items.push({
      id,
      question,
      language: /[\u0900-\u097F]/.test(question) ? 'hi' : 'en',
      live: needsMatch(id, question),
    });
  }
  return items;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

async function askOnce(item, attempt) {
  const deviceId = `rand50-${item.id}-a${attempt}-${Date.now().toString(36)}`;
  const useMatch = Boolean(matchId) && item.live;
  const body = {
    question: item.question.slice(0, 500),
    language: item.language,
    deviceId,
    ...(useMatch ? { matchId } : {}),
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
      ok,
      status: res.status,
      code: json?.code ?? null,
      latencyMs: Date.now() - started,
      attempts: attempt,
      language: item.language,
      live: item.live,
      matchId: useMatch ? matchId : null,
      question: item.question,
      answer,
      answerPreview: answer.slice(0, 280).replace(/\s+/g, ' '),
      sources: json?.data?.sources ?? [],
      mocked: json?.data?.mocked ?? null,
      error: ok ? null : json?.message || `HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      id: item.id,
      ok: false,
      status: 0,
      code: err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK',
      latencyMs: Date.now() - started,
      attempts: attempt,
      language: item.language,
      live: item.live,
      matchId: useMatch ? matchId : null,
      question: item.question,
      answer: '',
      answerPreview: '',
      sources: [],
      mocked: null,
      error: String(err?.message || err),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function ask(item) {
  let last = await askOnce(item, 1);
  for (
    let attempt = 2;
    attempt <= retries + 1 && (last.code === 'AI_BUSY' || last.status === 429 || last.status === 503);
    attempt++
  ) {
    const wait = busyWaitMs * (attempt - 1);
    process.stdout.write(`  retry #${item.id} after ${wait}ms\n`);
    await sleep(wait);
    last = await askOnce(item, attempt);
  }
  return last;
}

function toCsv(rows) {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const header = 'id,ok,status,latencyMs,language,live,mocked,question,answerPreview,error';
  const lines = [header];
  for (const r of rows) {
    lines.push(
      [r.id, r.ok, r.status, r.latencyMs, r.language, r.live, r.mocked, esc(r.question), esc(r.answerPreview), esc(r.error)].join(
        ',',
      ),
    );
  }
  return `${lines.join('\n')}\n`;
}

const raw = await readFile(bankPath, 'utf8');
const all = parseBank(raw);
const items = shuffle([...all]).slice(0, sample).sort((a, b) => a.id - b.id);
console.log(`Random ${items.length} asks → ${base} MATCH_ID=${matchId || '(none)'}`);
console.log('ids:', items.map((i) => i.id).join(','));

await mkdir(dirname(outPath), { recursive: true });
const stream = createWriteStream(outPath, { flags: 'w' });
const results = [];
const wall = Date.now();
for (let i = 0; i < items.length; i++) {
  if (delayMs) await sleep(delayMs);
  const row = await ask(items[i]);
  results.push(row);
  stream.write(`${JSON.stringify(row)}\n`);
  console.log(`[${i + 1}/${items.length}] #${row.id} ${row.ok ? 'OK' : 'FAIL'} ${row.latencyMs}ms ${row.question.slice(0, 56)}`);
}
stream.end();

const ok = results.filter((r) => r.ok);
const fail = results.filter((r) => !r.ok);
const weak = ok.filter((r) =>
  /not available|no archive|could not|I don't have|unable|failed|AI_HISTORY|not in the Cricsheet|season may not be finished/i.test(
    r.answer,
  ),
);
const csvPath = outPath.replace(/\.jsonl$/i, '.csv');
await writeFile(csvPath, toCsv(results), 'utf8');

console.log('\n=== SUMMARY ===');
console.log(`ok=${ok.length} fail=${fail.length} weakish=${weak.length} wallMs=${Date.now() - wall}`);
if (fail.length) console.log('FAIL ids:', fail.map((r) => `#${r.id}:${r.code || r.error}`).join(' | '));
if (weak.length) {
  console.log('WEAK samples:');
  for (const r of weak.slice(0, 12)) {
    console.log(`  #${r.id} ${r.question.slice(0, 50)} → ${r.answerPreview.slice(0, 100)}`);
  }
}
console.log('out', outPath);
console.log('csv', csvPath);
