import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createBundle } from '../src/bundle.js';
import { assertRepoId } from '../src/repo.js';
import { serveHttp } from '../src/server.js';
import { Store } from '../src/store.js';
import { adaptOutput, callTool } from '../src/tools.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const run = promisify(execFile);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'graphcode-test-'));
const storeDir = path.join(tmp, 'store');
const billing = path.join(tmp, 'billing');
const shop = path.join(tmp, 'shop');
const store = new Store(storeDir);

function write(root, files) {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
}

function cli(args, env = {}, cwd = tmp) {
  const clean = { ...process.env, GRAPHCODE_STORE: storeDir, ...env };
  return run(process.execPath, [CLI, ...args], { cwd, env: clean });
}

before(async () => {
  write(billing, {
    'package.json': '{"name":"@acme/billing"}',
    'src/index.ts': 'export function charge(n: number) { return audit(n); }\nexport function audit(n: number) { return n; }\n',
    'src/index.test.ts': "import { charge } from './index';\nexport function checkCharge() { return charge(1); }\n",
  });
  write(shop, {
    'package.json': '{"name":"shop"}',
    'src/cart.ts': "import { charge as pay } from '@acme/billing';\nexport function checkout() { return pay(3); }\n",
    'src/other.ts': 'export function charge() { return 0; }\nexport function free() { return charge(); }\n',
  });
  await cli(['index', billing, '--repo', 'acme/billing']);
  await cli(['index', shop, '--repo', 'acme/shop']);
});

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('index records the repo id and prints no sqlite warning', async () => {
  assert.equal(JSON.parse(fs.readFileSync(path.join(shop, 'graphcode.json'), 'utf8')).repoId, 'acme/shop');
  const { stdout, stderr } = await cli(['repos']);
  assert.match(stdout, /acme\/billing.*provides @acme\/billing/);
  assert.equal(stderr, '');
});

test('answers still work once the checkout is gone', async () => {
  const moved = `${billing}-moved`;
  fs.renameSync(billing, moved);
  try {
    assert.match(await callTool({ store }, 'explore', { query: 'charge', repo: 'acme/billing', source: true }), /return audit\(n\)/);
    assert.match(await callTool({ store }, 'read_file', { path: 'src/index.ts', repo: 'acme/billing' }), /export function audit/);
  } finally {
    fs.renameSync(moved, billing);
  }
});

test('explore maps the code without source, and symbol returns it', async () => {
  const map = await callTool({ store }, 'explore', { query: 'how does charging work?', repo: 'acme/billing' });
  assert.match(map, /src\/index\.ts\n\s+1-1 function charge.* -> audit/);
  assert.doesNotMatch(map, /return audit/);
  const source = await callTool({ store }, 'symbol', { symbols: ['charge', 'audit', 'nope'], repo: 'acme/billing' });
  assert.match(source, /return audit\(n\)[\s\S]*function audit[\s\S]*nope/);
});

test('trace follows callers, callees and impact', async () => {
  const ask = (direction, symbol) => callTool({ store }, 'trace', { symbol, direction, repo: 'acme/billing' });
  assert.match(await ask('callers', 'audit'), /charge/);
  assert.match(await ask('callees', 'charge'), /audit/);
  assert.match(await ask('impact', 'audit'), /checkCharge/);
  assert.match(await callTool({ store }, 'affected_tests', { files: ['src/index.ts'], repo: 'acme/billing' }), /index\.test\.ts/);
});

test('cross-repo usages follow import aliases and ignore same-named functions', async () => {
  const out = await callTool({ store }, 'cross_repo_usages', { symbol: 'charge', repo: 'acme/billing' });
  assert.match(out, /acme\/shop src\/cart\.ts:2 calls in checkout/);
  assert.doesNotMatch(out, /other\.ts/);
  assert.match(await callTool({ store }, 'cross_repo_usages', { repo: 'acme/billing' }), /Files importing it: acme\/shop 1\.\ncharge \(1\): acme\/shop src\/cart\.ts:2 calls in checkout/);
  assert.match(await callTool({ store }, 'cross_repo_usages', { repo: 'acme/billing', symbol: 'nope' }), /does not define/);
});

test('search covers every repo, and an unclear repo is an error', async () => {
  const out = await callTool({ store }, 'search', { query: 'charge' });
  assert.match(out, /acme\/billing src\/index\.ts:1/);
  assert.match(out, /acme\/shop src\/other\.ts:1/);
  await assert.rejects(callTool({ store }, 'explore', { query: 'x' }), /Say which repo/);
  await assert.rejects(callTool({ store }, 'explore', { query: 'x', repo: 'no/such' }), /not in this store/);
});

test('user text cannot become an engine flag, and reads stay in the index', async () => {
  assert.match(await callTool({ store }, 'search', { query: '--help' }), /No symbol matches/);
  await assert.rejects(callTool({ store }, 'read_file', { path: '../../../../../../../../etc/passwd', repo: 'acme/shop' }).then((t) => {
    assert.doesNotMatch(t, /root:/);
    throw new Error('no content');
  }));
});

test('re-indexing picks up edits and removals', async () => {
  write(shop, { 'src/new.ts': 'export function brandNew() { return 1; }\n' });
  await cli(['index'], {}, shop);
  assert.match(await callTool({ store }, 'search', { query: 'brandNew', repo: 'acme/shop' }), /src\/new\.ts/);
  fs.rmSync(path.join(shop, 'src/new.ts'));
  await cli(['index'], {}, shop);
  assert.match(await callTool({ store }, 'search', { query: 'brandNew', repo: 'acme/shop' }), /No symbol matches/);
});

test('symlinks out of the repo are not published', async () => {
  const root = path.join(tmp, 'linky');
  write(tmp, { 'secret.ts': 'export const outsideSecret = 1;\n' });
  write(root, { 'a.ts': 'export function a() {}\n' });
  fs.symlinkSync(path.join(tmp, 'secret.ts'), path.join(root, 'leak.ts'));
  await cli(['index', root, '--repo', 'linky']);
  assert.ok(!fs.existsSync(path.join(store.get('linky').root, 'leak.ts')));
  assert.equal(store.drop('linky'), true);
  assert.equal(store.get('linky'), null);
});

test('bad repo ids and hostile bundles are refused', async () => {
  for (const id of ['..', 'a/../b', '', 'a//b', '/etc', 'a b']) assert.throws(() => assertRepoId(id), /Invalid repo id/);
  const file = path.join(tmp, 'good.gz');
  await createBundle(shop, 'acme/shop', file);
  await assert.rejects(store.publish('acme/else', file), /Bundle is for "acme\/shop"/);

  const raw = path.join(tmp, 'evil.db');
  for (const evil of ['../../escaped.txt', '/tmp/escaped.txt', '.codegraph/codegraph.db']) {
    fs.writeFileSync(raw, zlib.gunzipSync(fs.readFileSync(file)));
    const db = new DatabaseSync(raw);
    db.prepare('INSERT INTO graphcode_files VALUES (?, 0, ?)').run(evil, Buffer.from('x'));
    db.close();
    fs.writeFileSync(`${raw}.gz`, zlib.gzipSync(fs.readFileSync(raw)));
    await assert.rejects(store.publish('acme/shop', `${raw}.gz`), /Unsafe path/);
  }
  assert.ok(store.get('acme/shop'), 'the live snapshot survives a failed publish');
});

test('engine output is rewritten to match our tools', () => {
  assert.equal(adaptOutput('run another `codegraph_explore` or codegraph_node'), 'run another `explore` or symbol');
});

test('MCP over stdio uses the working folder as the default repo', async () => {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [CLI, 'mcp'], cwd: billing, env: { ...process.env, GRAPHCODE_STORE: storeDir },
  }));
  try {
    const { tools } = await client.listTools();
    assert.equal(tools.length, 8);
    const ok = await client.callTool({ name: 'trace', arguments: { symbol: 'audit', direction: 'callers' } });
    assert.match(ok.content[0].text, /acme\/billing[\s\S]*charge/);
    const bad = await client.callTool({ name: 'explore', arguments: { query: 'x', repo: 'no/such' } });
    assert.equal(bad.isError, true);
  } finally {
    await client.close();
  }
});

test('HTTP server: tokens, publishing and querying', async () => {
  const remote = new Store(path.join(tmp, 'remote'));
  const server = await serveHttp({ store: remote }, { port: 0, readToken: 'r', publishToken: 'p' });
  const url = `http://127.0.0.1:${server.address().port}`;
  const env = { GRAPHCODE_SERVER: url, GRAPHCODE_READ_TOKEN: 'r', GRAPHCODE_PUBLISH_TOKEN: 'p' };
  try {
    assert.equal((await fetch(`${url}/mcp`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${url}/api/repos/x`, { method: 'DELETE', headers: { authorization: 'Bearer r' } })).status, 403);
    await cli(['index', shop], env);
    assert.ok(remote.get('acme/shop'));
    assert.match((await cli(['callers', 'charge', '--repo', 'acme/shop'], env)).stdout, /free/);
    await assert.rejects(cli(['repos'], { ...env, GRAPHCODE_READ_TOKEN: 'wrong' }));
    await cli(['drop', 'acme/shop'], env);
    assert.equal(remote.get('acme/shop'), null);
  } finally {
    server.close();
  }
});

test('HTTP server without a token is local only', async () => {
  await assert.rejects(serveHttp({ store }, { host: '0.0.0.0', port: 0 }), /without a token/);
  const server = await serveHttp({ store }, { port: 0 });
  const { port } = server.address();
  const status = (headers, method = 'POST', p = '/mcp') => new Promise((resolve, reject) => {
    http.request({ port, host: '127.0.0.1', path: p, method, headers }, (r) => { r.resume(); resolve(r.statusCode); })
      .on('error', reject).end();
  });
  try {
    assert.equal(await status({ host: 'evil.example' }), 403);
    assert.equal(await status({ origin: 'https://evil.example' }), 403);
    assert.equal(await status({}, 'PUT', '/api/repos/x'), 403);
  } finally {
    server.close();
  }
});
