#!/usr/bin/env node
/**
 * 1) ~100 normal-user asks from the question bank (skips tester/meta lines)
 * 2) Capacity: wave CCU + timed RPM probe → reports asks/min the AI handled
 *
 *   AI_BASE=https://backend.cricketmasterlineai.com MATCH_ID=14835 node scripts/ai-user-100-and-rpm.mjs
 */
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const base = (process.env.AI_BASE || 'https://backend.cricketmasterlineai.com').replace(/\/+$/, '');
const delayMs = Math.max(0, Number(process.env.DELAY_MS || 1500) || 1500);
const retries = Math.max(0, Number(process.env.RETRIES || 3) || 3);
const busyWaitMs = Math.max(1000, Number(process.env.BUSY_WAIT_MS || 15000) || 15000);
const timeoutMs = Math.max(5000, Number(process.env.TIMEOUT_MS || 90000) || 90000);
const sample = Math.max(1, Number(process.env.SAMPLE || 100) || 100);
const outPath = resolve(process.env.OUT || resolve(__dirname, '../tmp/live-ai-user-100-results.jsonl'));
const bankPath = resolve(process.env.BANK || resolve(__dirname, '../../questions/cricket_ai_test_question_bank.txt'));
const loadCcu = Math.max(8, Number(process.env.LOAD_CCU || 32) || 32);
const loadWaves = Math.max(1, Number(process.env.LOAD_WAVES || 3) || 3);
const targetRpm = Math.max(30, Number(process.env.TARGET_RPM || 120) || 120);
const durationS = Math.max(30, Number(process.env.DURATION_S || 60) || 60);

const TESTER_META =
  /^ask\s+(?:for|the|a|about)\b|^ask\s+the\s+same|^give\s+a\s+player'?s\s+best|^compare\s+a\s+player'?s|^Ambiguous questions|^Hindi and Hinglish versions|^Ask for a source/i;

function needsMatch(id, text) {
  if (id >= 1 && id <= 55) return true;
  if (id >= 176 && id <= 190) return true;
  if (id >= 191 && id <= 240) {
    return /score|run|over|target|chase|wicket|match|kitne|kitna|abhi|next|chahiye|मैच|रन|ओवर|जीत|स्कोर|विकेट/i.test(text);
  }
  return /current score|this match|winning chance|required run|projected|next \d+ over|chase|target/i.test(text);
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
    if (question.length < 3) continue;
    if (TESTER_META.test(question)) continue;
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

async function resolveMatchId() {
  if (process.env.MATCH_ID?.trim()) return process.env.MATCH_ID.trim();
  try {
    const res = await fetch(`${base}/api/v1/matches/live`);
    const json = await res.json();
    const m = json?.data?.matches?.[0];
    return m?.matchId != null ? String(m.matchId) : '';
  } catch {
    return '';
  }
}

async function askOnce(item, matchId, attempt) {
  const useMatch = Boolean(matchId) && item.live;
  const body = {
    question: item.question.slice(0, 500),
    language: item.language,
    deviceId: `user100-${item.id}-a${attempt}-${Date.now().toString(36)}`,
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
      language: item.language,
      live: item.live,
      matchId: useMatch ? matchId : null,
      question: item.question,
      answer,
      answerPreview: answer.slice(0, 220).replace(/\s+/g, ' '),
      mocked: json?.data?.mocked ?? null,
      error: ok ? null : json?.message || `HTTP ${res.status}`,
      weak:
        ok &&
        /not available|no archive|could not|I don't have|unable|failed|timed out|AI_HISTORY|not in the Cricsheet|season may not be finished/i.test(
          answer,
        ),
    };
  } catch (err) {
    return {
      id: item.id,
      ok: false,
      status: 0,
      code: err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK',
      latencyMs: Date.now() - started,
      language: item.language,
      live: item.live,
      matchId: useMatch ? matchId : null,
      question: item.question,
      answer: '',
      answerPreview: '',
      mocked: null,
      error: String(err?.message || err),
      weak: false,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function ask(item, matchId) {
  let last = await askOnce(item, matchId, 1);
  for (
    let attempt = 2;
    attempt <= retries + 1 && (last.code === 'AI_BUSY' || last.status === 429 || last.status === 503);
    attempt++
  ) {
    const wait = busyWaitMs * (attempt - 1);
    process.stdout.write(`  retry #${item.id} after ${wait}ms\n`);
    await sleep(wait);
    last = await askOnce(item, matchId, attempt);
  }
  return last;
}

function runNode(script, env) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [script], {
      cwd: resolve(__dirname, '..'),
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (b) => {
      const s = b.toString();
      out += s;
      process.stdout.write(s);
    });
    child.stderr.on('data', (b) => {
      const s = b.toString();
      out += s;
      process.stderr.write(s);
    });
    child.on('exit', (code) => resolvePromise({ code: code ?? 1, out }));
    child.on('error', reject);
  });
}

function parseLoadRpm(text) {
  const m = /rpm_ok=([0-9.]+)/.exec(text);
  const ok = /ok=(\d+)\s+fail=(\d+)/.exec(text);
  const p50 = /latency_ms p50=(\d+)/.exec(text);
  const wave = [...text.matchAll(/wave\s+(\d+)\/(\d+)\s+done:\s+ok=(\d+)\/(\d+)/g)].map((x) => ({
    wave: Number(x[1]),
    ok: Number(x[3]),
    total: Number(x[4]),
  }));
  return {
    rpmOk: m ? Number(m[1]) : null,
    ok: ok ? Number(ok[1]) : null,
    fail: ok ? Number(ok[2]) : null,
    p50: p50 ? Number(p50[1]) : null,
    waves: wave,
  };
}

const matchId = await resolveMatchId();
const raw = await readFile(bankPath, 'utf8');
const pool = parseBank(raw);
const items = shuffle([...pool]).slice(0, sample).sort((a, b) => a.id - b.id);

console.log(`\n======== PART 1: ${items.length} normal-user asks ========`);
console.log(`API=${base} MATCH_ID=${matchId || '(none)'} DELAY=${delayMs}ms`);
console.log('ids:', items.map((i) => i.id).join(','));

await mkdir(dirname(outPath), { recursive: true });
const stream = createWriteStream(outPath, { flags: 'w' });
const results = [];
const wall = Date.now();
for (let i = 0; i < items.length; i++) {
  if (delayMs) await sleep(delayMs);
  const row = await ask(items[i], matchId);
  results.push(row);
  stream.write(`${JSON.stringify(row)}\n`);
  console.log(
    `[${i + 1}/${items.length}] #${row.id} ${row.ok ? (row.weak ? 'WEAK' : 'OK') : 'FAIL'} ${row.latencyMs}ms ${row.question.slice(0, 52)}`,
  );
}
stream.end();

const ok = results.filter((r) => r.ok);
const fail = results.filter((r) => !r.ok);
const weak = results.filter((r) => r.weak);
const csvPath = outPath.replace(/\.jsonl$/i, '.csv');
const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
await writeFile(
  csvPath,
  [
    'id,ok,weak,status,latencyMs,language,live,question,answerPreview,error',
    ...results.map((r) =>
      [r.id, r.ok, r.weak, r.status, r.latencyMs, r.language, r.live, esc(r.question), esc(r.answerPreview), esc(r.error)].join(','),
    ),
  ].join('\n') + '\n',
  'utf8',
);

const qWall = Date.now() - wall;
const qRpm = qWall > 0 ? (ok.length / (qWall / 1000)) * 60 : 0;
console.log('\n=== USER-100 SUMMARY ===');
console.log(`ok=${ok.length} weak=${weak.length} fail=${fail.length} / ${results.length}`);
console.log(`wall_s=${(qWall / 1000).toFixed(1)} sequential_rpm_ok≈${qRpm.toFixed(1)}`);
if (fail.length) console.log('FAIL:', fail.map((r) => `#${r.id}:${r.code || r.error}`).join(' | '));
console.log('out', outPath);

console.log(`\n======== PART 2A: capacity wave CCU=${loadCcu} × ${loadWaves} ========`);
const wave = await runNode(resolve(__dirname, 'ai-load-test.mjs'), {
  AI_BASE: base,
  MATCH_ID: matchId,
  MODE: 'wave',
  CCU: String(loadCcu),
  WAVES: String(loadWaves),
  TIMEOUT_MS: '60000',
});
const waveStats = parseLoadRpm(wave.out);

console.log(`\n======== PART 2B: sustained TARGET_RPM=${targetRpm} for ${durationS}s CCU=${loadCcu} ========`);
const timed = await runNode(resolve(__dirname, 'ai-load-test.mjs'), {
  AI_BASE: base,
  MATCH_ID: matchId,
  MODE: 'timed',
  TARGET_RPM: String(targetRpm),
  DURATION_S: String(durationS),
  CCU: String(loadCcu),
  TIMEOUT_MS: '60000',
});
const timedStats = parseLoadRpm(timed.out);

const summaryPath = resolve(__dirname, '../tmp/live-ai-user-100-and-rpm-summary.json');
const summary = {
  at: new Date().toISOString(),
  base,
  matchId,
  user100: {
    total: results.length,
    ok: ok.length,
    weak: weak.length,
    fail: fail.length,
    sequentialRpmOk: Number(qRpm.toFixed(1)),
    wallSec: Number((qWall / 1000).toFixed(1)),
  },
  loadWave: waveStats,
  loadTimed: timedStats,
  handledPerMinuteEstimate: Math.max(waveStats.rpmOk || 0, timedStats.rpmOk || 0),
};
await writeFile(summaryPath, JSON.stringify(summary, null, 2), 'utf8');

console.log('\n======== FINAL ========');
console.log(`Normal-user 100: ok=${ok.length}/${results.length} weak=${weak.length} fail=${fail.length}`);
console.log(
  `Wave CCU=${loadCcu}: rpm_ok=${waveStats.rpmOk ?? '-'} ok=${waveStats.ok}/${(waveStats.ok ?? 0) + (waveStats.fail ?? 0)} p50=${waveStats.p50 ?? '-'}ms`,
);
console.log(
  `Timed ~${targetRpm}/min: rpm_ok=${timedStats.rpmOk ?? '-'} ok=${timedStats.ok} fail=${timedStats.fail} p50=${timedStats.p50 ?? '-'}ms`,
);
console.log(`→ This AI handled about ${summary.handledPerMinuteEstimate.toFixed(0)} successful asks/minute under load.`);
console.log('summary', summaryPath);
