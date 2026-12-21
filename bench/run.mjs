// A/B test: the same questions to the same model, with plain file tools only,
// and with GraphCode added. Uses your Claude Code login, so it spends real usage.
//   node bench/run.mjs <django|spannercg> <checkout> <store dir> [trials] [model]
// Index the checkout into its own store first. The model has seen Django in
// training, so it can guess names; SpannerCG is newer than its training data.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const [set, checkout, store, trials = '2', model = 'claude-sonnet-5-6'] = process.argv.slice(2);
if (!checkout || !store || !['django', 'spannercg'].includes(set)) throw new Error('Usage: node bench/run.mjs <django|spannercg> <checkout> <store dir> [trials] [model]');
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

// `expect` holds facts a right answer must name; the score is the share found.
const QUESTIONS = { django: [
  { id: 'request-flow', ask: 'How does an incoming request reach its view function? Name the methods involved, from the WSGI entry point on.',
    expect: [/WSGIHandler/, /get_response/, /load_middleware/, /resolve_request/, /_get_response/] },
  { id: 'delete-cascade', ask: 'How does QuerySet.delete() find and delete related objects? Name the classes and methods that do the work.',
    expect: [/Collector/, /\bcollect\b/, /can_fast_delete/, /DeleteQuery/, /delete_batch/] },
  { id: 'autoreload', ask: 'How does the development server choose and run its file watcher for autoreload? Name the classes and functions.',
    expect: [/get_reloader/, /WatchmanReloader/, /StatReloader/, /run_with_reloader/, /snapshot_files/] },
  { id: 'hmac-callers', ask: 'I want to change the signature of salted_hmac. List every non-test function or method that calls it directly.',
    expect: [/base64_hmac/, /_make_token_with_timestamp/, /_get_session_auth_hash/] },
  { id: 'migration-plan', ask: 'How does the migrate command decide which migrations to run, and apply them? Name the classes and methods.',
    expect: [/MigrationExecutor/, /migration_plan/, /MigrationLoader|MigrationGraph/, /forwards_plan/, /apply_migration/] },
], spannercg: [
  { id: 'push', ask: 'How does this code publish a repo graph to Spanner incrementally: how does it decide what changed, and write it? Name the functions.',
    expect: [/pushGraphToSpanner/, /computePushDiff/, /computeFingerprint/, /pushFileSlabs/, /restoreIncomingEdges/] },
  { id: 'job-ledger', ask: 'How does this code stop two concurrent index jobs for the same repo from overwriting each other? Name the methods.',
    expect: [/\bclaim\b/, /epoch/i, /heartbeat/, /commitPoint/, /assertLive|predicated/] },
  { id: 'repo-router', ask: 'When the MCP server gets a repo name in a tool call, how is it resolved to an open database, and when is that connection closed? Name the functions and methods.',
    expect: [/resolveRepoName/, /listRepos|fetchRepos/, /\bopen\b/, /evictIdle/, /dispose|closeAll/] },
  { id: 'fingerprint-callers', ask: 'I want to change the signature of computeFingerprint. List every function that calls it directly.',
    expect: [/computePushDiff/] },
  { id: 'drop-repo', ask: 'What happens, step by step, when a user drops a repo from the shared instance? Name the functions that plan and carry it out.',
    expect: [/planDropRepo/, /executeDropRepo/] },
] }[set];

const mcp = JSON.stringify({
  mcpServers: { graphcode: { command: process.execPath, args: [cli, 'mcp'], env: { GRAPHCODE_STORE: path.resolve(store) } } },
});
const ARMS = {
  files: [],
  graph: ['--mcp-config', mcp, '--allowedTools', 'mcp__graphcode'],
};

const exec = promisify(execFile);

async function run(arm, question) {
  const started = Date.now();
  const pending = exec('claude', ['-p', `${question.ask} Do not edit anything. Answer briefly.`, '--model', model,
    '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence',
    '--tools', 'Read,Grep,Glob', ...ARMS[arm]], { cwd: checkout, maxBuffer: 1 << 28, timeout: 600_000 });
  pending.child.stdin.end();
  const r = await pending;
  const events = r.stdout.split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
  const result = events.find((e) => e.type === 'result');
  if (!result || result.is_error) throw new Error(`${arm}/${question.id} failed: ${r.stderr || result?.result}`);
  const tools = {};
  for (const e of events) {
    if (e.type !== 'assistant') continue;
    for (const c of e.message.content) if (c.type === 'tool_use') tools[c.name] = (tools[c.name] ?? 0) + 1;
  }
  const u = result.usage;
  return {
    arm, question: question.id,
    tokens: u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens + u.output_tokens,
    output: u.output_tokens, cost: result.total_cost_usd, seconds: (Date.now() - started) / 1000,
    calls: Object.values(tools).reduce((a, b) => a + b, 0), tools,
    score: question.expect.filter((x) => x.test(result.result)).length / question.expect.length,
    answer: result.result,
  };
}

const out = new URL(`./results-${set}.jsonl`, import.meta.url);
fs.writeFileSync(out, '');
const rows = [];
const jobs = [];
for (let trial = 0; trial < Number(trials); trial++) {
  for (const q of QUESTIONS) for (const arm of Object.keys(ARMS)) jobs.push({ trial, q, arm });
}
// Four at a time: runs are independent, and token counts do not depend on load.
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let job; (job = jobs.shift());) {
    const row = { trial: job.trial, model, ...await run(job.arm, job.q) };
    rows.push(row);
    fs.appendFileSync(out, JSON.stringify(row) + '\n');
    console.error(`${row.question} ${row.arm}: ${row.tokens} tokens, ${row.calls} calls, score ${row.score.toFixed(2)}`);
  }
}));

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const cell = (arm, q, key) => mean(rows.filter((r) => r.arm === arm && (!q || r.question === q)).map((r) => r[key]));
console.log('| Question | Tokens, files | Tokens, graph | Calls, files | Calls, graph | Score, files | Score, graph |');
console.log('|---|---|---|---|---|---|---|');
for (const q of [...QUESTIONS.map((x) => x.id), null]) {
  const c = (arm, key, digits = 0) => cell(arm, q, key).toFixed(digits);
  console.log(`| ${q ?? '**Mean**'} | ${c('files', 'tokens')} | ${c('graph', 'tokens')} | ${c('files', 'calls', 1)} | ${c('graph', 'calls', 1)} | ${c('files', 'score', 2)} | ${c('graph', 'score', 2)} |`);
}
console.log(`\nMean cost per question: $${cell('files', null, 'cost').toFixed(3)} with files, $${cell('graph', null, 'cost').toFixed(3)} with the graph.`);
console.log(`Mean time per question: ${cell('files', null, 'seconds').toFixed(0)}s with files, ${cell('graph', null, 'seconds').toFixed(0)}s with the graph.`);
