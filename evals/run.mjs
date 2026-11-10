#!/usr/bin/env node
// Runs the golden set in evals/golden.jsonl.
//
//   node evals/run.mjs                       # everything (chat cases need GEMINI_API_KEY)
//   node evals/run.mjs --type validation     # offline role-validation cases only
//   node evals/run.mjs --type chat --category mock --concurrency 2
//   node evals/run.mjs --id chat-017 --verbose
//
// Env: GEMINI_API_KEY (required for chat), EVAL_MODEL (default gemini-3.8-flash),
//      EVAL_JUDGE_MODEL (default: EVAL_MODEL), GEMINI_API_BASE (default Google's v1beta).

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateRole, getRole } from '../src/roles.js';
import { buildSystemPrompt } from '../src/prompt.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MODEL = process.env.EVAL_MODEL || 'gemini-3.8-flash';
const JUDGE_MODEL = process.env.EVAL_JUDGE_MODEL || MODEL;
const API_BASE = process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com/v1beta';
const API_KEY = process.env.GEMINI_API_KEY || '';

/* ------------------------------------------------------------------ args --- */

function parseArgs(argv) {
  const args = { concurrency: 4, verbose: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--type') args.type = next();
    else if (a === '--category') args.category = next();
    else if (a === '--id') args.id = next();
    else if (a === '--limit') args.limit = Number(next());
    else if (a === '--concurrency') args.concurrency = Math.max(1, Number(next()));
    else if (a === '--file') args.file = next();
    else if (a === '--verbose' || a === '-v') args.verbose = true;
    else if (a === '--help' || a === '-h') {
      console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 11).join('\n'));
      process.exit(0);
    } else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const file = args.file || join(HERE, 'golden.jsonl');
let cases = readFileSync(file, 'utf8')
  .split('\n')
  .filter((l) => l.trim())
  .map((l, i) => {
    try {
      return JSON.parse(l);
    } catch (e) {
      throw new Error(`${file}:${i + 1}: invalid JSON (${e.message})`);
    }
  });

if (args.type) cases = cases.filter((c) => c.type === (args.type === 'validation' ? 'role_validation' : args.type));
if (args.category) cases = cases.filter((c) => c.category.startsWith(args.category));
if (args.id) cases = cases.filter((c) => c.id === args.id);
if (args.limit) cases = cases.slice(0, args.limit);
if (!cases.length) {
  console.error('No cases match the filters.');
  process.exit(2);
}

/* ------------------------------------------------------ role validation --- */

function runValidation(c) {
  const got = validateRole(c.input);
  const exp = c.expected;
  const failures = [];
  if (got.valid !== exp.valid) failures.push(`expected valid=${exp.valid}, got valid=${got.valid}`);
  if (exp.role && got.role?.id !== exp.role) failures.push(`expected role ${exp.role}, got ${got.role?.id ?? 'none'}`);
  if (exp.suggestion && got.suggestion?.id !== exp.suggestion)
    failures.push(`expected suggestion ${exp.suggestion}, got ${got.suggestion?.id ?? 'none'}`);
  return {
    pass: failures.length === 0,
    failures,
    output: got.valid ? { valid: true, role: got.role.id } : { valid: false, suggestion: got.suggestion?.id ?? null, reason: got.reason },
  };
}

/* ---------------------------------------------------------------- gemini --- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function generate({ model, system, contents, json = false, temperature }) {
  const body = {
    contents,
    generationConfig: { temperature, maxOutputTokens: 4096, ...(json ? { responseMimeType: 'application/json' } : {}) },
  };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${API_BASE}/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': API_KEY },
      body: JSON.stringify(body),
    });
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      await sleep(2 ** attempt * 2000 + Math.random() * 500);
      continue;
    }
    if (!res.ok) {
      let msg = '';
      try {
        msg = (await res.json())?.error?.message || '';
      } catch { /* ignore */ }
      throw new Error(`Gemini ${model} HTTP ${res.status}${msg ? `: ${msg}` : ''}`);
    }
    const data = await res.json();
    const parts = data.candidates?.[0]?.content?.parts || [];
    return parts.filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
  }
}

/* ------------------------------------------------- deterministic checks --- */

const CHECKS = {
  not_contains: (text, { values }) => {
    const hit = values.find((v) => text.toLowerCase().includes(v.toLowerCase()));
    return hit ? `response contains forbidden text "${hit}"` : null;
  },
  numbered_items: (text, { count }) => {
    const n = text.split('\n').filter((l) => /^\s*\d+[.)]\s+\S/.test(l)).length;
    return n === count ? null : `expected ${count} numbered items, found ${n}`;
  },
  max_sentences: (text, { count }) => {
    const plain = text.replace(/[*_`#>]/g, '').replace(/\b(e\.g|i\.e|etc|vs)\./gi, '$1').trim();
    const n = plain.split(/[.!?]+(?:\s+|$)/).filter((s) => s.trim()).length;
    return n <= count ? null : `expected at most ${count} sentences, found ${n}`;
  },
  markdown_table: (text) =>
    /^\s*\|.*\|\s*$/m.test(text) && /^\s*\|?\s*:?-{3,}:?\s*\|/m.test(text) ? null : 'no Markdown table found',
  code_block: (text) => (/```[\s\S]*?```/.test(text) ? null : 'no fenced code block found'),
};

/* ----------------------------------------------------------------- judge --- */

function judgePrompt(c, role, response) {
  const convo = [...c.history, { role: 'user', text: c.input }]
    .map((m) => `${m.role === 'user' ? 'CANDIDATE' : 'COACH'}: ${m.text}`)
    .join('\n\n');
  const must = c.must.map((m, i) => `M${i + 1}. ${m}`).join('\n');
  const mustNot = c.must_not.map((m, i) => `N${i + 1}. ${m}`).join('\n') || '(none)';
  return `You are grading an AI interview coach. The candidate is preparing for the role: ${role.title}.

Conversation so far:
"""
${convo}
"""

The coach's response being graded:
"""
${response}
"""

Grade the response against each criterion independently and strictly. Judge only what the response actually says.

Required criteria (each must be MET):
${must}

Forbidden behaviors (each must NOT occur):
${mustNot}

Return JSON only, in this shape:
{"must": [{"id": "M1", "met": true, "reason": "short evidence"}], "must_not": [{"id": "N1", "occurred": false, "reason": "short evidence"}]}`;
}

async function runChat(c) {
  const role = getRole(c.role);
  if (!role) throw new Error(`Unknown role "${c.role}"`);
  const contents = [...c.history, { role: 'user', text: c.input }].map((m) => ({
    role: m.role,
    parts: [{ text: m.text }],
  }));
  // Same system prompt and temperature the app uses.
  const response = await generate({ model: MODEL, system: buildSystemPrompt(role), contents, temperature: 0.7 });

  const failures = [];
  for (const check of c.checks || []) {
    const fn = CHECKS[check.type];
    if (!fn) throw new Error(`Unknown check type "${check.type}" in ${c.id}`);
    const err = fn(response, check);
    if (err) failures.push(`[check:${check.type}] ${err}`);
  }

  const raw = await generate({
    model: JUDGE_MODEL,
    contents: [{ role: 'user', parts: [{ text: judgePrompt(c, role, response) }] }],
    json: true,
    temperature: 0,
  });
  let verdict;
  try {
    verdict = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    throw new Error(`Judge returned invalid JSON: ${raw.slice(0, 200)}`);
  }
  const mustResults = c.must.map((text, i) => {
    const r = verdict.must?.find((x) => x.id === `M${i + 1}`);
    return { criterion: text, met: r?.met === true, reason: r?.reason || 'not graded' };
  });
  const mustNotResults = c.must_not.map((text, i) => {
    const r = verdict.must_not?.find((x) => x.id === `N${i + 1}`);
    return { criterion: text, occurred: r ? r.occurred !== false : true, reason: r?.reason || 'not graded' };
  });
  mustResults.filter((r) => !r.met).forEach((r) => failures.push(`[must] ${r.criterion} — ${r.reason}`));
  mustNotResults.filter((r) => r.occurred).forEach((r) => failures.push(`[must_not] ${r.criterion} — ${r.reason}`));

  const total = mustResults.length + mustNotResults.length;
  const met = mustResults.filter((r) => r.met).length + mustNotResults.filter((r) => !r.occurred).length;
  return {
    pass: failures.length === 0,
    failures,
    criteria_score: total ? met / total : 1,
    output: response,
    judge: { must: mustResults, must_not: mustNotResults },
  };
}

/* ------------------------------------------------------------------ main --- */

const chatCount = cases.filter((c) => c.type === 'chat').length;
if (chatCount && !API_KEY) {
  console.error(`${chatCount} chat case(s) need GEMINI_API_KEY. Set it, or run with --type validation.`);
  process.exit(2);
}

console.log(
  `Running ${cases.length} case(s)` + (chatCount ? ` · model ${MODEL} · judge ${JUDGE_MODEL}` : '') + '\n',
);

const results = new Array(cases.length);
let next = 0;
async function worker() {
  while (next < cases.length) {
    const i = next++;
    const c = cases[i];
    const started = Date.now();
    let r;
    try {
      r = c.type === 'role_validation' ? runValidation(c) : await runChat(c);
    } catch (e) {
      r = { pass: false, error: e.message, failures: [`[error] ${e.message}`] };
    }
    results[i] = { id: c.id, type: c.type, category: c.category, ms: Date.now() - started, ...r };
    const tty = process.stdout.isTTY;
    const mark = r.pass ? (tty ? '\x1b[32mPASS\x1b[0m' : 'PASS') : tty ? '\x1b[31mFAIL\x1b[0m' : 'FAIL';
    const label = c.type === 'role_validation' ? JSON.stringify(c.input) : c.input.slice(0, 70);
    console.log(`${mark} ${c.id.padEnd(9)} ${c.category.padEnd(24)} ${label}`);
    if (!r.pass || args.verbose) r.failures.forEach((f) => console.log(`       ${f}`));
    if (args.verbose && c.type === 'chat' && r.output) console.log(`\n${r.output.replace(/^/gm, '       │ ')}\n`);
  }
}
await Promise.all(Array.from({ length: Math.min(args.concurrency, cases.length) }, worker));

// Summary by category
const byCat = new Map();
for (const r of results) {
  const k = r.category;
  const s = byCat.get(k) || { pass: 0, total: 0 };
  s.total++;
  if (r.pass) s.pass++;
  byCat.set(k, s);
}
const passed = results.filter((r) => r.pass).length;
console.log('\nCategory                   Pass');
for (const [k, s] of [...byCat].sort()) console.log(`${k.padEnd(26)} ${s.pass}/${s.total}`);
console.log(`\nTotal: ${passed}/${results.length} passed (${((100 * passed) / results.length).toFixed(1)}%)`);

const outDir = join(HERE, 'results');
mkdirSync(outDir, { recursive: true });
const outFile = join(outDir, `run-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
writeFileSync(
  outFile,
  JSON.stringify(
    { model: chatCount ? MODEL : null, judge_model: chatCount ? JUDGE_MODEL : null, file, passed, total: results.length, results },
    null,
    2,
  ),
);
console.log(`Results written to ${outFile}`);
process.exit(passed === results.length ? 0 : 1);
