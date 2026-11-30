#!/usr/bin/env node
/**
 * Run questions/cricket_ai_top_500_user_questions.txt against POST /api/v1/ai/ask
 * and write quality records + analysis for AI improvement.
 *
 *   MATCH_ID=15142 node scripts/ai-top-500-quality-test.mjs
 *   FROM=1 TO=50 DELAY_MS=200 node scripts/ai-top-500-quality-test.mjs
 *
 * Env: AI_BASE, BANK, MATCH_ID, FROM, TO, CONCURRENCY, DELAY_MS, RETRIES,
 *      BUSY_WAIT_MS, TIMEOUT_MS, OUT
 */
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const base = (process.env.AI_BASE || 'https://backend.cricketmasterlineai.com').replace(/\/+$/, '');
const bankPath = resolve(
  process.env.BANK || resolve(__dirname, '../../questions/cricket_ai_top_500_user_questions.txt'),
);
const matchId = process.env.MATCH_ID?.trim() || '';
const concurrency = Math.max(1, Number(process.env.CONCURRENCY || 2) || 2);
const delayMs = Math.max(0, Number(process.env.DELAY_MS || 250) || 250);
const retries = Math.max(0, Number(process.env.RETRIES || 3) || 3);
const busyWaitMs = Math.max(1000, Number(process.env.BUSY_WAIT_MS || 8000) || 8000);
const timeoutMs = Math.max(5000, Number(process.env.TIMEOUT_MS || 45000) || 45000);
const outPath = resolve(
  process.env.OUT || resolve(__dirname, '../tmp/live-ai-top-500-results.jsonl'),
);
const from = Math.max(1, Number(process.env.FROM || 1) || 1);
const to = Math.max(from, Number(process.env.TO || 500) || 500);

const LIVE_RE =
  /\b(live|current|right now|batting|bowling|on strike|run rate|required|overs?\s+(are\s+)?left|last\s+\d*\s*overs?|last over|partnership|winning this|strong position|likely to win|dew|rain delay|powerplay|wickets? (has|are|left)|runs?.{0,40}need(?:s)?(?:\s+to\s+win)?|need(?:s)?\s+to\s+win|runs? (needed|required|were scored)|match (still|update)|today'?s?\s+(cricket\s+)?match)\b/i;

function guessLanguage(text) {
  return /[\u0900-\u097F]/.test(text) ? 'hi' : 'en';
}

function needsMatch(text) {
  return LIVE_RE.test(text);
}

function categoryOf(text, live) {
  const t = text.toLowerCase();
  if (live) return 'live';
  if (/\bipl\b|orange cap|purple cap|most sixes|auction|tata ipl/i.test(t)) return 'ipl';
  if (/world cup|t20 world|odi world|icc|champions trophy|asia cup/i.test(t)) return 'icc';
  if (/hundred|century|centuries|career|stats|average|strike rate|wickets? (has|taken)|how many (runs|wickets|matches)/i.test(t))
    return 'player_stats';
  if (/who (won|is the|invented)|what (is|are|does)|difference between|explain|golden duck|fielding|pads|pitch|swing|spin/i.test(t))
    return 'knowledge';
  if (/predict|chance|will .* win|who will/i.test(t)) return 'prediction';
  return 'general';
}

function parseBank(text) {
  const items = [];
  let id = 0;
  for (const line of text.split(/\r?\n/)) {
    const q = line.trim().replace(/\s+/g, ' ');
    if (q.length < 3) continue;
    id += 1;
    const live = needsMatch(q);
    items.push({
      id,
      question: q.slice(0, 500),
      language: guessLanguage(q),
      live,
      category: categoryOf(q, live),
    });
  }
  return items;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isBusy(row) {
  return row.code === 'AI_BUSY' || row.status === 429 || row.status === 503;
}

/** Heuristic quality label for training / improvement records. Clean answers can score 9.5–10. */
function scoreAnswer(row) {
  const a = (row.answer || '').trim();
  const q = row.question || '';
  const issues = [];
  let grade = 'pass';

  if (!row.ok) {
    return { grade: 'fail', score: 0, issues: [row.error || row.code || 'request_failed'] };
  }
  if (!a) {
    return { grade: 'fail', score: 0, issues: ['empty_answer'] };
  }
  if (/demo answer|mock note|archive_note|source:\s*cricsheet/i.test(a)) {
    issues.push('demo_or_source_footer');
  }
  if (/i (don'?t|do not) (have|know)|unable to|cannot (answer|find)|no (data|information|live)/i.test(a) && a.length < 180) {
    issues.push('thin_refusal');
  }
  if (a.length < 25) issues.push('too_short');
  if (a.length > 1200) issues.push('too_long');
  if (row.live && matchId && /no match|match id|select a match|open a match/i.test(a)) {
    issues.push('missed_live_context');
  }
  if (/\b(undefined|null|NaN|\[object Object\])\b/.test(a)) issues.push('garbage_token');
  if (/as an ai|language model|i'?m (just )?a (large )?language/i.test(a)) issues.push('llm_self_ref');

  // Weak factual smell: asked "how many" but answer has no digit
  if (/\b(how many|kitne|kitna)\b/i.test(q) && !/\d/.test(a) && a.length < 400) {
    issues.push('missing_number');
  }

  // Base 9.0; bonuses push strong answers toward 9.5–10 (old scorer capped every pass at 9).
  let score = 9;
  if (/\d/.test(a)) score += 0.25;
  if (a.length >= 70 && a.length <= 900) score += 0.25;
  if (Array.isArray(row.toolsUsed) && row.toolsUsed.length > 0) score += 0.2;
  if (
    /\b(how many|kitne|kitna|runs?|wickets?|overs?|need|score|average|hundred)\b/i.test(q) &&
    /\d/.test(a) &&
    a.length >= 40
  ) {
    score += 0.3;
  }
  if ((a.match(/\d+/g) || []).length >= 2 && a.length >= 80) score += 0.2;

  if (issues.includes('demo_or_source_footer')) score -= 2;
  if (issues.includes('thin_refusal')) score -= 3;
  if (issues.includes('too_short')) score -= 2;
  if (issues.includes('too_long')) score -= 1;
  if (issues.includes('missed_live_context')) score -= 3;
  if (issues.includes('garbage_token')) score -= 4;
  if (issues.includes('llm_self_ref')) score -= 2;
  if (issues.includes('missing_number')) score -= 2;
  score = Math.round(Math.max(1, Math.min(10, score)) * 10) / 10;

  if (score <= 3 || issues.includes('garbage_token')) grade = 'fail';
  else if (score <= 6.5 || issues.length) grade = 'partial';
  else grade = 'pass';

  return { grade, score, issues };
}

async function askOnce(item, index, attempt) {
  const deviceId = `top500-${item.id}-a${attempt}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const useMatch = Boolean(matchId) && item.live;
  const body = {
    question: item.question,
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
    const latencyMs = Date.now() - started;
    const ok = res.ok && json?.success === true;
    const answer = ok ? String(json?.data?.answer ?? '') : '';
    const row = {
      id: item.id,
      index,
      ok,
      status: res.status,
      code: json?.code ?? null,
      latencyMs,
      attempts: attempt,
      language: item.language,
      category: item.category,
      live: item.live,
      matchId: useMatch ? matchId : null,
      question: item.question,
      answer,
      answerPreview: answer.slice(0, 280).replace(/\s+/g, ' '),
      toolsUsed: json?.data?.toolsUsed ?? json?.data?.sources ?? [],
      mocked: json?.data?.mocked ?? null,
      error: ok ? null : json?.message || `HTTP ${res.status}`,
      ts: new Date().toISOString(),
    };
    const quality = scoreAnswer(row);
    return { ...row, ...quality };
  } catch (err) {
    const row = {
      id: item.id,
      index,
      ok: false,
      status: 0,
      code: err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK',
      latencyMs: Date.now() - started,
      attempts: attempt,
      language: item.language,
      category: item.category,
      live: item.live,
      matchId: useMatch ? matchId : null,
      question: item.question,
      answer: '',
      answerPreview: '',
      toolsUsed: [],
      mocked: null,
      error: String(err?.message || err),
      ts: new Date().toISOString(),
    };
    return { ...row, grade: 'fail', score: 0, issues: [row.code] };
  } finally {
    clearTimeout(timer);
  }
}

async function ask(item, index) {
  let last = await askOnce(item, index, 1);
  for (let attempt = 2; attempt <= retries + 1 && isBusy(last); attempt++) {
    const wait = busyWaitMs * (attempt - 1);
    process.stdout.write(`  retry #${item.id} attempt ${attempt} after ${wait}ms (${last.code})\n`);
    await sleep(wait);
    last = await askOnce(item, index, attempt);
  }
  return last;
}

async function runPool(items, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      if (delayMs > 0) await sleep(delayMs);
      results[i] = await worker(items[i], i);
      const done = results.filter(Boolean).length;
      if (done % 25 === 0 || done === items.length) {
        const last = results[i];
        process.stdout.write(
          `  [${done}/${items.length}] #${last.id} ${last.grade}/${last.score} ${last.latencyMs}ms  ${last.question.slice(0, 48)}\n`,
        );
      }
    }
  });
  await Promise.all(runners);
  return results;
}

function toCsv(rows) {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const header = [
    'id',
    'ok',
    'grade',
    'score',
    'status',
    'code',
    'latencyMs',
    'category',
    'language',
    'live',
    'matchId',
    'mocked',
    'issues',
    'question',
    'answerPreview',
    'error',
  ];
  const lines = [header.join(',')];
  for (const r of rows) {
    lines.push(
      [
        r.id,
        r.ok,
        r.grade,
        r.score,
        r.status,
        r.code,
        r.latencyMs,
        r.category,
        r.language,
        r.live,
        r.matchId,
        r.mocked,
        esc((r.issues || []).join('|')),
        esc(r.question),
        esc(r.answerPreview),
        esc(r.error),
      ].join(','),
    );
  }
  return lines.join('\n') + '\n';
}

function buildAnalysis(results, wallMs) {
  const ok = results.filter((r) => r.ok);
  const fail = results.filter((r) => !r.ok);
  const byGrade = { pass: 0, partial: 0, fail: 0 };
  const byCategory = {};
  const issueCounts = {};
  const latencies = ok.map((r) => r.latencyMs).sort((a, b) => a - b);
  const scores = results.map((r) => r.score || 0);
  const avgScore = scores.reduce((a, b) => a + b, 0) / (scores.length || 1);

  for (const r of results) {
    byGrade[r.grade] = (byGrade[r.grade] || 0) + 1;
    const cat = r.category || 'general';
    if (!byCategory[cat]) byCategory[cat] = { n: 0, pass: 0, partial: 0, fail: 0, scoreSum: 0 };
    byCategory[cat].n += 1;
    byCategory[cat][r.grade] += 1;
    byCategory[cat].scoreSum += r.score || 0;
    for (const issue of r.issues || []) {
      issueCounts[issue] = (issueCounts[issue] || 0) + 1;
    }
  }

  const categorySummary = Object.fromEntries(
    Object.entries(byCategory).map(([k, v]) => [
      k,
      {
        n: v.n,
        pass: v.pass,
        partial: v.partial,
        fail: v.fail,
        avgScore: +(v.scoreSum / v.n).toFixed(2),
        passRate: +((v.pass / v.n) * 100).toFixed(1),
      },
    ]),
  );

  const pct = (p) =>
    latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))] : 0;

  const worst = [...results]
    .filter((r) => r.grade !== 'pass')
    .sort((a, b) => (a.score || 0) - (b.score || 0))
    .slice(0, 40)
    .map((r) => ({
      id: r.id,
      grade: r.grade,
      score: r.score,
      category: r.category,
      issues: r.issues,
      question: r.question,
      answerPreview: r.answerPreview,
      error: r.error,
    }));

  const improvementPriorities = Object.entries(issueCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([issue, count]) => ({ issue, count, pct: +((count / results.length) * 100).toFixed(1) }));

  const weakCategories = Object.entries(categorySummary)
    .sort((a, b) => a[1].avgScore - b[1].avgScore)
    .map(([name, s]) => ({ category: name, ...s }));

  // Overall quality = mean per-answer score (pass answers can now sit at 9.5–10).
  const qualityOutOf10 = +avgScore.toFixed(2);

  return {
    meta: {
      base,
      bank: bankPath,
      matchId: matchId || null,
      total: results.length,
      wallSeconds: +(wallMs / 1000).toFixed(1),
      concurrency,
      delayMs,
      generatedAt: new Date().toISOString(),
    },
    totals: {
      ok: ok.length,
      failHttp: fail.length,
      successRatePct: +((ok.length / results.length) * 100).toFixed(1),
      byGrade,
      avgHeuristicScore: +avgScore.toFixed(2),
      qualityOutOf10,
    },
    latencyMs: {
      p50: pct(50),
      p90: pct(90),
      p95: pct(95),
      max: latencies[latencies.length - 1] || 0,
    },
    byCategory: categorySummary,
    weakCategories,
    topIssues: improvementPriorities,
    worstSamples: worst,
    recommendations: [
      weakCategories[0]
        ? `Focus first on category "${weakCategories[0].category}" (avg ${weakCategories[0].avgScore}/10).`
        : 'No weak category identified.',
      improvementPriorities[0]
        ? `Most common quality issue: ${improvementPriorities[0].issue} (${improvementPriorities[0].count} cases).`
        : 'No recurring heuristic issues.',
      byGrade.fail > results.length * 0.1
        ? 'Fail rate >10% — prioritize empty/refuse/routing fixes before style polish.'
        : 'Fail rate is manageable; prioritize partial→pass conversions.',
      'Use worstSamples + JSONL answers as training/eval pairs for planner routing and mock templates.',
      'Re-run this script after each planner/history fix to track qualityOutOf10.',
    ],
  };
}

async function main() {
  console.log(`AI top-500 quality test → ${base}/api/v1/ai/ask`);
  console.log(`bank=${bankPath}`);
  console.log(`FROM=${from} TO=${to} MATCH_ID=${matchId || '(none)'} CONCURRENCY=${concurrency} DELAY_MS=${delayMs}`);

  const raw = await readFile(bankPath, 'utf8');
  const items = parseBank(raw).filter((q) => q.id >= from && q.id <= to);
  if (!items.length) {
    console.error('No questions found.');
    process.exit(2);
  }
  console.log(
    `questions=${items.length} live=${items.filter((i) => i.live).length} archive=${items.filter((i) => !i.live).length}`,
  );

  try {
    const statusRes = await fetch(`${base}/api/v1/ai/status`);
    const statusJson = await statusRes.json().catch(() => null);
    console.log('GET /ai/status:', statusRes.status, JSON.stringify(statusJson?.data ?? statusJson));
    if (statusJson?.data?.available === false) {
      console.error('AI unavailable. Aborting.');
      process.exit(2);
    }
  } catch (err) {
    console.error('Cannot reach API:', err.message || err);
    process.exit(1);
  }

  await mkdir(dirname(outPath), { recursive: true });
  const stream = createWriteStream(outPath, { flags: 'w' });
  const wallStart = Date.now();
  const results = await runPool(items, async (item, index) => {
    const row = await ask(item, index);
    stream.write(`${JSON.stringify(row)}\n`);
    return row;
  });
  stream.end();
  const wallMs = Date.now() - wallStart;

  const csvPath = outPath.replace(/\.jsonl$/i, '.csv');
  const summaryPath = outPath.replace(/\.jsonl$/i, '-summary.json');
  const analysis = buildAnalysis(results, wallMs);
  await writeFile(csvPath, toCsv(results), 'utf8');
  await writeFile(summaryPath, JSON.stringify(analysis, null, 2), 'utf8');

  console.log('\n=== Summary ===');
  console.log(
    `ok=${analysis.totals.ok} failHttp=${analysis.totals.failHttp} grades=${JSON.stringify(analysis.totals.byGrade)}`,
  );
  console.log(
    `avgScore=${analysis.totals.avgHeuristicScore} quality≈${analysis.totals.qualityOutOf10}/10 wall_s=${analysis.meta.wallSeconds}`,
  );
  console.log('topIssues:', analysis.topIssues.slice(0, 5));
  console.log('weakCategories:', analysis.weakCategories.slice(0, 4));
  console.log(`jsonl=${outPath}`);
  console.log(`csv=${csvPath}`);
  console.log(`summary=${summaryPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
