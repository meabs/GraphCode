import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createBundle, DB_PATH } from './bundle.js';
import { dropRemote, publishRemote, queryRemote } from './client.js';
import { runEngine } from './engine.js';
import { assertRepoId, CONFIG_FILE, defaultRepoId, readConfig, writeConfig } from './repo.js';
import { serveHttp, serveStdio } from './server.js';
import { Store } from './store.js';
import { callTool } from './tools.js';
import { VERSION } from './version.js';

const HELP = `graphcode ${VERSION}: a shared code graph for AI agents, on plain SQLite

Build the graph
  graphcode index [path]              index a repo, or update it, and publish it
  graphcode repos                     list published repos
      --scip <file>                   use a compiler index for exact links (repeatable)
  graphcode drop <repo>               remove a repo from the store

Ask it something
  graphcode explore <question>        the symbols that matter and what they call
  graphcode search <name>             find symbols, across every repo
  graphcode symbol <name...>          source, with direct callers and callees
  graphcode callers|callees|impact <name>
  graphcode read <file>               a file from a published repo
  graphcode tests <file...>           tests affected by changing these files
  graphcode usages [name]             where other repos use this symbol, or anything here
      --kind extends|calls|...        only this kind of use
      --tests                         include tests, examples and docs

Serve it to agents (MCP)
  graphcode mcp                       over stdio, for this machine
  graphcode serve                     over HTTP, for a team

Options
  --repo <id>       repo to use (default: repoId in ${CONFIG_FILE}, then the git remote)
  --store <dir>     local store (default: GRAPHCODE_STORE or ~/.graphcode)
  --server <url>    use a GraphCode server instead (default: GRAPHCODE_SERVER)
  --source          make explore return source as well
  --file <path>     pick between symbols of the same name
  --depth <n>       how far impact follows calls (default 2)
  --host, --port    where serve listens (default 127.0.0.1:7420)

Tokens come from the environment: GRAPHCODE_READ_TOKEN, GRAPHCODE_PUBLISH_TOKEN.
`;

async function index(root, opts) {
  root = path.resolve(root);
  for (const file of opts.scip) if (!fs.existsSync(file)) throw new Error(`No SCIP index at ${file}`);
  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${root} is not a folder`);
  const config = readConfig(root);
  const repoId = assertRepoId(opts.repo ?? config.repoId ?? defaultRepoId(root));
  const long = { cwd: root, timeoutMs: 60 * 60 * 1000 };
  if (fs.existsSync(path.join(root, DB_PATH))) await runEngine(['sync', '--', root], long);
  else await runEngine(['init', '--yes', '--local-only', '--', root], long);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'graphcode-'));
  let meta;
  try {
    const bundle = path.join(tmp, 'bundle.gz');
    const built = await createBundle(root, repoId, bundle, { scip: opts.scip });
    if (built.exact && !built.exact.files) {
      throw new Error('Nothing published: the SCIP index matches no indexed file. Rebuild it from this version of the repo.');
    }
    meta = opts.server ? await publishRemote(opts.server, repoId, bundle) : await opts.store.publish(repoId, bundle);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  if (!config.repoId) {
    writeConfig(root, { ...config, repoId });
    console.log(`Wrote ${CONFIG_FILE}. Commit it so agents know which repo this is.`);
  }
  console.log(`Published ${repoId} to ${opts.server ?? opts.store.dir}: ${meta.files} files, ${meta.symbols} symbols, ${meta.edges} relationships.`);
  if (meta.exact) {
    const { files, added, removed, stale } = meta.exact;
    console.log(`Exact links in ${files} of ${meta.files} files: ${added} links added, ${removed} wrong links removed.`);
    if (stale) console.log(`${stale} file(s) changed since the SCIP index was built, so their links are still name-based. Rebuild it to include them.`);
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      kind: { type: 'string' }, tests: { type: 'boolean' },
      scip: { type: 'string', multiple: true }, repo: { type: 'string' }, store: { type: 'string' }, server: { type: 'string' },
      source: { type: 'boolean' }, file: { type: 'string' }, depth: { type: 'string' }, host: { type: 'string' }, port: { type: 'string' },
      help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
    },
  });
  const [command, ...rest] = positionals;
  if (values.version) return console.log(VERSION);
  if (values.help || !command) return console.log(HELP);

  const store = new Store(values.store);
  // An explicit --store wins over a server set in the environment.
  const server = values.server ?? (values.store ? undefined : process.env.GRAPHCODE_SERVER);
  const here = () => values.repo ?? readConfig(process.cwd()).repoId;
  const need = (what) => { if (!rest.length) throw new Error(`Usage: graphcode ${command} <${what}>`); return rest.join(' '); };
  const ask = async (tool, args) => {
    const clean = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
    console.log(server ? await queryRemote(server, tool, clean) : await callTool({ store }, tool, clean));
  };

  switch (command) {
    case 'index': return index(rest[0] ?? '.', { repo: values.repo, store, server, scip: (values.scip ?? []).map((f) => path.resolve(f)) });
    case 'repos': return ask('list_repos', {});
    case 'drop': {
      const id = assertRepoId(need('repo'));
      const dropped = server ? await dropRemote(server, id) : store.drop(id);
      if (!dropped) throw new Error(`No repo "${id}" in the store`);
      return console.log(`Removed ${id}`);
    }
    case 'explore': return ask('explore', { query: need('question'), repo: here(), source: values.source });
    case 'search': return ask('search', { query: need('name'), repo: values.repo });
    case 'symbol': return ask('symbol', { symbols: (need('name'), rest), file: values.file, repo: here() });
    case 'read': return ask('read_file', { path: need('file'), repo: here() });
    case 'callers': case 'callees': case 'impact':
      return ask('trace', { symbol: need('name'), direction: command, repo: here(), file: values.file, depth: values.depth && Number(values.depth) });
    case 'tests': need('file'); return ask('affected_tests', { files: rest, repo: here() });
    case 'usages': return ask('cross_repo_usages', { symbol: rest[0], repo: here(), kind: values.kind, include_tests: values.tests });
    case 'mcp': return serveStdio({ store, defaultRepo: here() });
    case 'serve': {
      const host = values.host ?? '127.0.0.1';
      const http = await serveHttp({ store }, {
        host, port: values.port === undefined ? undefined : Number(values.port),
        readToken: process.env.GRAPHCODE_READ_TOKEN, publishToken: process.env.GRAPHCODE_PUBLISH_TOKEN,
      });
      return console.log(`GraphCode is serving ${store.dir} at http://${host}:${http.address().port}/mcp`);
    }
    default: throw new Error(`Unknown command "${command}". Run graphcode --help.`);
  }
}

main().catch((e) => {
  console.error(`graphcode: ${e.message}`);
  process.exitCode = 1;
});
