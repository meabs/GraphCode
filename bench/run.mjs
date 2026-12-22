// A/B test: the same questions to the same model, with plain file tools only,
// and with GraphCode added. Uses your Claude Code login, so it spends real usage.
//   node bench/run.mjs <django|spannercg|multi|multi2|big> <checkout> <store dir> [trials] [model]
// Index the checkout into its own store first. The model has seen Django in
// training, so it can guess names; SpannerCG is newer than its training data.
// "multi", "multi2" and "big" ask questions that span repos. Their checkout is a folder holding all of
// them side by side, and they add a third arm that has the graph but no checkout.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const [set, checkout, store, trials = '2', model = 'claude-sonnet-5-6'] = process.argv.slice(2);
if (!checkout || !store || !['django', 'spannercg', 'multi', 'multi2', 'big'].includes(set)) throw new Error('Usage: node bench/run.mjs <django|spannercg|multi|multi2|big> <checkout> <store dir> [trials] [model]');
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

// Whole names, except that sync_do_join counts for do_join.
const names = (list) => list.split(' ').map((n) => new RegExp(`(?<![A-Za-z0-9])${n}(?![A-Za-z0-9_])`));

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
], multi: [
  { id: 'escape-callers', ask: 'I want to change what escape() in the markupsafe repo accepts. Outside markupsafe, which functions or methods in non-test, non-example code call it directly? Give repo, file and function.',
    expect: names('_output_child_to_const do_forceescape do_replace do_xmlattr do_join generate_lorem_ipsum urlize writelines runsource fallback_repr object_repr render_object_dump string_repr render_line render_debugger_html render_traceback_html get_body get_description test_app redirect') },
  { id: 'lookup-callers', ask: 'I want to change FlagSet.Lookup in the pflag repo. Which functions or methods in non-test code of the cobra repo call it directly? Give file and function.',
    expect: names('writeFlags DebugFlags Flag InheritedFlags InitDefaultHelpFlag InitDefaultVersionFlag LocalFlags LocalNonPersistentFlags hasNoOptDefVal persistentFlag getCompletions helpOrVersionFlagPresent MarkFlagsMutuallyExclusive MarkFlagsOneRequired MarkFlagsRequiredTogether enforceFlagGroupsForCompletion hasAllFlags') },
  { id: 'click-subclasses', ask: 'Which classes in the other repos subclass a class from the click repo, outside tests? Give repo, class and the click class.',
    expect: [/NoAppException/, /AppGroup/, /FlaskGroup/, /CertParamType/, /SeparatedPathType/] },
  { id: 'render-flow', ask: 'When a Flask view calls render_template, which functions run across the flask, jinja2 and markupsafe repos to load the template, render it and escape a variable? Name them.',
    expect: [/get_or_select_template/, /_render\b/, /root_render_func/, /\bescape\b/, /concat|Markup\b/] },
  { id: 'session-flow', ask: 'How does flask-login get the user id back from the session cookie, down to the signature check in itsdangerous? Name the functions and classes in each repo.',
    expect: [/_load_user/, /open_session/, /SecureCookieSessionInterface/, /get_signing_serializer/, /\bunsign\b/, /verify_signature/] },
], multi2: [
  { id: 'werkzeug-subclasses', ask: 'I am changing constructors in the werkzeug repo. Which classes in the other repos subclass a werkzeug class, outside tests and examples? Give repo, class and the werkzeug class.',
    expect: names('SecureCookieSession EnvironBuilder FlaskClient Request Response') },
  { id: 'itsdangerous-surface', ask: 'We are planning a breaking release of the itsdangerous repo. Which of its classes, methods and functions do the other repos use outside tests, and where?',
    expect: names('URLSafeTimedSerializer BadSignature dumps loads') },
  { id: 'click-surface', ask: 'Which functions and classes from the click repo does the flask repo use, outside tests and examples? List them all.',
    expect: names('BadParameter Choice CliRunner Command Context Group Option ParamType Parameter ParameterSource Path Result UsageError command echo make_pass_decorator option pass_context secho') },
  { id: 'soft-str-callers', ask: 'I want to change what soft_str() in the markupsafe repo returns. Which functions outside markupsafe call it, in non-test code? Give repo, file and function.',
    expect: names('do_capitalize do_center do_format do_lower do_replace do_title do_trim do_upper do_wordcount do_join') },
  { id: 'run-flow', ask: 'What happens between typing "flask run" and the development server accepting requests, across the flask, click and werkzeug repos? Name the functions and classes.',
    expect: names('FlaskGroup ScriptInfo run_command load_app run_simple make_server serve_forever') },
], big: [
  { id: 'get-page-callers', ask: 'I want to rename Paginator.get_page in the django repo. Which non-test code in the django and wagtail repos calls it? Give repo, file and method.',
    expect: [/history_view/, /paginate_queryset|generic\/base\.py/, /views\/chooser\.py/, /views\/workflows\.py/] },
  { id: 'widget-subclasses', ask: 'I am changing the form widgets in the django repo. Which classes in the wagtail repo directly subclass a django form widget, outside tests? Give file and class.',
    expect: names('AdminDateInput AdminDateTimeInput AdminTimeInput SlugInput DraftailRichTextArea TableInput SwitchInput BaseChooser AdminAutoHeightTextInput FilteredSelect SelectWithDisabledOptions CheckboxSelectMultiple BooleanRadioSelect BlockWidget APIBlockWidget CheckboxSelectMultipleWithDisabledOptions') },
  { id: 'list-querysets', ask: 'Which get_queryset() methods in the wagtail repo override, for some class, the one that MultipleObjectMixin defines in the django repo? Give file and class.',
    expect: names('Index BaseListingView UsageView SearchView AgingPagesView LockedPagesView PageTypesUsageReportView WorkflowTasksView WorkflowView TaskIndex ModelIndexView IndexView TokenManagementQuerysetMixin') },
  { id: 'page-request', ask: 'A visitor requests a Wagtail page. Which functions and classes run, across the django and wagtail repos, from the WSGI handler to the rendered template? Name them.',
    expect: [/WSGIHandler/, /_get_response/, /\bserve\b/, /route_for_request|find_for_request/, /\broute\b/, /TemplateResponse/, /get_template\b/, /get_context\b/] },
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
if (/^(multi|big)/.test(set)) ARMS.remote = ARMS.graph;
const nowhere = fs.mkdtempSync(path.join(os.tmpdir(), 'graphcode-bench-'));

const exec = promisify(execFile);

async function run(arm, question) {
  const started = Date.now();
  const pending = exec('claude', ['-p', `${question.ask} Do not edit anything. Answer briefly.`, '--model', model,
    '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence',
    '--tools', 'Read,Grep,Glob', ...ARMS[arm]], { cwd: arm === 'remote' ? nowhere : checkout, maxBuffer: 1 << 28, timeout: 600_000 });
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
// Six at a time: runs are independent, and token counts do not depend on load.
await Promise.all(Array.from({ length: 6 }, async () => {
  for (let job; (job = jobs.shift());) {
    const row = { trial: job.trial, model, ...await run(job.arm, job.q) };
    rows.push(row);
    fs.appendFileSync(out, JSON.stringify(row) + '\n');
    console.error(`${row.question} ${row.arm}: ${row.tokens} tokens, ${row.calls} calls, score ${row.score.toFixed(2)}`);
  }
}));

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const cell = (arm, q, key) => mean(rows.filter((r) => r.arm === arm && (!q || r.question === q)).map((r) => r[key]));
const arms = Object.keys(ARMS);
for (const [title, key, digits] of [['Tokens', 'tokens', 0], ['Cost ($)', 'cost', 3], ['Tool calls', 'calls', 1], ['Seconds', 'seconds', 0], ['Score', 'score', 2]]) {
  console.log(`\n| ${title} | ${arms.join(' | ')} |\n|---|${arms.map(() => '---|').join('')}`);
  for (const q of [...QUESTIONS.map((x) => x.id), null]) {
    console.log(`| ${q ?? '**Mean**'} | ${arms.map((arm) => cell(arm, q, key).toFixed(digits)).join(' | ')} |`);
  }
}
