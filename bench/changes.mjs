// A/B test on code changes that span two repos: the same change, made by the
// same model, with file tools only and with GraphCode added.
//   node bench/changes.mjs <folder holding django/ and wagtail/> <store dir> <python> [trials] [task] [model]
// Each run edits its own fresh copy. check_change.py then scores the copy, without
// using the graph, so <python> needs Wagtail's dependencies installed.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const [checkout, store, python, trials = '3', only = "", model = 'claude-sonnet-5-6'] = process.argv.slice(2);
if (!python) throw new Error('Usage: node bench/changes.mjs <folder> <store dir> <python> [trials] [task] [model]');
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const checker = fileURLToPath(new URL('./check_change.py', import.meta.url));
const exec = promisify(execFile);

const TASKS = {
  keyword: 'In django/, make require_https a required keyword-only argument of url_has_allowed_host_and_scheme (no default). Then fix every call in django/ and wagtail/ that this breaks. Calls that relied on the default must keep their current behaviour.',
  rename: 'In django/, rename the method Paginator.get_page to get_page_or_last, with no alias left behind. Update everything in django/ and wagtail/ that calls it. Leave unrelated methods that happen to be called get_page alone.',
  override: 'In django/, Widget.get_context() on form widgets must accept a new optional last argument, renderer=None, and Widget.render() must pass its renderer to it. Update every override of that method in django/ and wagtail/, including on mixins meant for widgets, so that each accepts renderer=None and passes it on wherever it calls super().get_context().',
  listviews: 'In django/, MultipleObjectMixin.get_queryset() in the generic list views must accept a new optional argument, for_export=False. Update every get_queryset() in django/ and wagtail/ that a list view (any subclass of MultipleObjectMixin) uses or inherits, including mixins, so that each accepts for_export=False and passes it on wherever it calls super().get_queryset(). Leave every other get_queryset() alone, such as those on managers, admin classes, API viewsets, and views that are not list views.',
};
const mcp = JSON.stringify({
  mcpServers: { graphcode: { command: process.execPath, args: [cli, 'mcp'], env: { GRAPHCODE_STORE: path.resolve(store) } } },
});
const ARMS = {
  files: [],
  graph: ['--mcp-config', mcp, '--allowedTools', 'mcp__graphcode'],
};
const SKIP = new Set(['static', 'static_src', '__pycache__', 'node_modules']);
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'graphcode-changes-'));

async function run({ trial, task, arm }) {
  const dir = path.join(work, `${task}-${arm}-${trial}`);
  for (const p of ['django/django', 'wagtail/wagtail']) {
    fs.cpSync(path.join(checkout, p), path.join(dir, p), { recursive: true, filter: (f) => !SKIP.has(path.basename(f)) && !/\.(po|mo)$/.test(f) });
  }
  const started = Date.now();
  const pending = exec('claude', ['-p', `${TASKS[task]} Skip tests and docs. You cannot run code. Finish with a one-line summary.`, '--model', model,
    '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence',
    '--permission-mode', 'acceptEdits', '--tools', 'Read,Grep,Glob,Edit', ...ARMS[arm]], { cwd: dir, maxBuffer: 1 << 28, timeout: 1_200_000 });
  pending.child.stdin.end();
  const { stdout } = await pending;
  const seconds = (Date.now() - started) / 1000;
  const events = stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const result = events.find((e) => e.type === 'result');
  if (!result || result.is_error) throw new Error(`${arm}/${task} failed: ${result?.result}`);
  const tools = {};
  for (const e of events) {
    if (e.type !== 'assistant') continue;
    for (const c of e.message.content) if (c.type === 'tool_use') tools[c.name] = (tools[c.name] ?? 0) + 1;
  }
  const check = JSON.parse((await exec(python, [checker, task, dir])).stdout);
  const u = result.usage;
  return {
    trial, model, task, arm,
    tokens: u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens + u.output_tokens,
    output: u.output_tokens, cost: result.total_cost_usd, seconds,
    calls: Object.values(tools).reduce((a, b) => a + b, 0), tools,
    score: check.score, complete: check.missed.length + check.broken.length ? 0 : 1,
    missed: check.missed, broken: check.broken, answer: result.result,
  };
}

const out = new URL('./results-changes.jsonl', import.meta.url);
fs.writeFileSync(out, '');
const names = only ? [only] : Object.keys(TASKS);
const rows = [];
const jobs = [];
for (let trial = 0; trial < Number(trials); trial++) {
  for (const task of names) for (const arm of Object.keys(ARMS)) jobs.push({ trial, task, arm });
}
await Promise.all(Array.from({ length: 6 }, async () => {
  for (let job; (job = jobs.shift());) {
    const row = await run(job);
    rows.push(row);
    fs.appendFileSync(out, JSON.stringify(row) + '\n');
    console.error(`${row.task} ${row.arm}: ${row.tokens} tokens, $${row.cost.toFixed(3)}, ${row.calls} calls, score ${row.score}, missed [${row.missed}], broken [${row.broken}]`);
  }
}));

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const arms = Object.keys(ARMS);
const cell = (arm, task, key) => mean(rows.filter((r) => r.arm === arm && (!task || r.task === task)).map((r) => r[key]));
for (const [title, key, digits] of [['Tokens', 'tokens', 0], ['Cost ($)', 'cost', 3], ['Tool calls', 'calls', 1], ['Seconds', 'seconds', 0],
  ['Share of places changed', 'score', 2], ['Complete and working', 'complete', 2]]) {
  console.log(`\n| ${title} | ${arms.join(' | ')} |\n|---|${arms.map(() => '---|').join('')}`);
  for (const t of [...names, null]) {
    console.log(`| ${t ?? '**Mean**'} | ${arms.map((arm) => cell(arm, t, key).toFixed(digits)).join(' | ')} |`);
  }
}
