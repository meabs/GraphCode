import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { parseSymbol, readScip } from '../src/scip.js';
import { Store } from '../src/store.js';
import { callTool } from '../src/tools.js';

// A tiny SCIP writer, so the tests can state exactly what "the compiler" said.
const varint = (n) => { const out = []; do { out.push((n & 127) | (n > 127 ? 128 : 0)); n = Math.floor(n / 128); } while (n); return Buffer.from(out); };
const num = (field, n) => Buffer.concat([varint(field * 8), varint(n)]);
const bytes = (field, value) => { const b = Buffer.from(value); return Buffer.concat([varint(field * 8 + 2), varint(b.length), b]); };
const range = (at, typed) => (typed ? bytes(8, Buffer.concat(at.map((n, i) => (n ? num(i + 1, n) : Buffer.alloc(0))))) : bytes(1, Buffer.concat(at.map(varint))));

/** uses: [line text to find, name in it, symbol, is it a definition] */
function scip(root, file, uses, { source = fs.readFileSync(path.join(root, file), 'utf8'), typed = false } = {}) {
  const lines = source.split('\n');
  const occurrences = uses.map(([find, name, symbol, definition]) => {
    const line = lines.findIndex((l) => l.includes(find));
    assert.ok(line >= 0, `no line has ${find}`);
    const start = lines[line].indexOf(name, lines[line].indexOf(find));
    return bytes(2, Buffer.concat([range([line, start, start + name.length], typed), bytes(2, symbol), num(3, definition ? 1 : 0)]));
  });
  return Buffer.concat([
    bytes(1, bytes(3, pathToFileURL(root).href)),
    bytes(2, Buffer.concat([bytes(1, file), ...occurrences])),
  ]);
}

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'graphcode-scip-')));
const storeDir = path.join(tmp, 'store');
const store = new Store(storeDir);
const cli = (...args) => promisify(execFile)(process.execPath, [CLI, ...args], { env: { ...process.env, GRAPHCODE_STORE: storeDir } });
const lib = path.join(tmp, 'lib');
const app = path.join(tmp, 'app');
const L = 'scip-python python lib 1.0 `lib.core`/';
const A = 'scip-python python app 1.0 `app.main`/';

const LIB = `class Ledger:
    def add(self, n):
        return n


class Cart:
    def add(self, n):
        return n


def total(ledger):
    return ledger.add(1)
`;
const APP = `from lib.core import Ledger, total


def run(ledger, cart):
    ledger.add(1)
    cart.add(2)
    return total(ledger)
`;

function write(root, name, text) {
  fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  fs.writeFileSync(path.join(root, name), text);
}

before(async () => {
  write(lib, 'lib/__init__.py', '');
  write(lib, 'lib/core.py', LIB);
  write(app, 'app/__init__.py', '');
  write(app, 'app/main.py', APP);
  fs.writeFileSync(path.join(tmp, 'lib.scip'), scip(lib, 'lib/core.py', [
    ['class Ledger', 'Ledger', `${L}Ledger#`, true],
    ['def add', 'add', `${L}Ledger#add().`, true],
    ['class Cart', 'Cart', `${L}Cart#`, true],
    ['def total', 'total', `${L}total().`, true],
    ['return ledger.add', 'add', `${L}Ledger#add().`],
  ]));
  fs.writeFileSync(path.join(tmp, 'app.scip'), scip(app, 'app/main.py', [
    ['import Ledger', 'Ledger', `${L}Ledger#`],
    ['import Ledger', 'total', `${L}total().`],
    ['def run', 'run', `${A}run().`, true],
    ['ledger.add', 'add', `${L}Ledger#add().`],
    ['cart.add', 'add', `${L}Cart#add().`],
    ['return total', 'total', `${L}total().`],
  ], { typed: true }));
  await cli('index', lib, '--repo', 'lib', '--scip', path.join(tmp, 'lib.scip'));
  await cli('index', app, '--repo', 'app', '--scip', path.join(tmp, 'app.scip'));
});

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('symbols parse, including escapes, parameters and locals', () => {
  assert.deepEqual(parseSymbol('scip-python python click 8.1 `click.utils`/echo().(err)').path.map((d) => [d.name, d.kind]),
    [['click.utils', 'namespace'], ['echo', 'method'], ['err', 'parameter']]);
  assert.equal(parseSymbol('scip-typescript npm @a/b 1.0.0 src/`a``b.ts`/T#[K]').path[1].name, 'a`b.ts');
  assert.equal(parseSymbol('s m two  words 1 f(+1).').pkg, 'two words');
  assert.equal(parseSymbol('scip-go gomod . . x/').pkg, '');
  for (const bad of ['local 3', '', 'a b', 'a b c d ?', 'a b c d `x', 'a b c d f(']) assert.equal(parseSymbol(bad), null, bad);
});

test('a file that is not SCIP is a clear error', async () => {
  for (const junk of ['', '{"a":1}', '\x12\xff', 'hello world']) {
    assert.throws(() => [...readScip(Buffer.from(junk, 'latin1'))], /Not a valid SCIP index/, junk);
  }
  await assert.rejects(cli('index', lib, '--scip', path.join(tmp, 'nope.scip')), /No SCIP index at/);
});

test('links inside a repo follow the compiler', async () => {
  const out = await callTool({ store }, 'trace', { symbol: 'Ledger.add', direction: 'callers', repo: 'lib' });
  assert.match(out, /total/);
  const cart = await callTool({ store }, 'trace', { symbol: 'Cart.add', direction: 'callers', repo: 'lib' });
  assert.doesNotMatch(cart, /total/);
});

test('a wrong guess is removed, and the right link added', async () => {
  const root = path.join(tmp, 'wrong');
  // CodeGraph links this call to the function above; the compiler knows it is pprint's.
  write(root, 'w/__init__.py', '');
  write(root, 'w/a.py', 'def pformat(obj):\n    from pprint import pformat\n    return pformat(obj)\n');
  const index = path.join(tmp, 'wrong.scip');
  fs.writeFileSync(index, scip(root, 'w/a.py', [
    ['def pformat', 'pformat', 'scip-python python w 1.0 `w.a`/pformat().', true],
    ['return pformat', 'pformat', 'scip-python python python-stdlib 3.11 pprint/pformat().'],
  ]));
  await cli('index', root, '--repo', 'guess');
  assert.match(await callTool({ store }, 'trace', { symbol: 'pformat', direction: 'callers', repo: 'guess' }), /a\.py:3/);
  const { stdout } = await cli('index', root, '--repo', 'exact', '--scip', index);
  assert.match(stdout, /1 wrong links removed/);
  assert.doesNotMatch(await callTool({ store }, 'trace', { symbol: 'pformat', direction: 'callers', repo: 'exact' }), /a\.py:3/);
  store.drop('guess');
  store.drop('exact');
});

test('links between repos tell same-named methods apart', async () => {
  const ask = (symbol) => callTool({ store }, 'cross_repo_usages', { symbol, repo: 'lib' });
  const ledger = await ask('Ledger.add');
  assert.match(ledger, /1 use\(s\).*confirmed by a compiler/);
  assert.match(ledger, /main\.py:5 calls in run \[Ledger\.add\]/);
  assert.match(await ask('Cart.add'), /main\.py:6/);
  assert.match(await ask('add'), /2 use\(s\)/);
  assert.match(await ask('total'), /main\.py:1 imports[\s\S]*main\.py:7 calls in run/);
});

test('one call lists everything other repos use, and every subclass', async () => {
  const root = path.join(tmp, 'subs');
  write(root, 'subs/__init__.py', '');
  write(root, 'subs/a.py', `import lib.core
from lib.core import Cart, total


class Special(Cart):
    pass


class Extra(Special):
    pass


def go():
    raise ValueError(lib.core.nonsense())
`);
  write(root, 'tests/test_a.py', 'from lib.core import Ledger\n\n\nclass FakeLedger(Ledger):\n    pass\n');
  await cli('index', root, '--repo', 'subs');
  const ask = (args) => callTool({ store }, 'cross_repo_usages', { repo: 'lib', ...args });

  const subclasses = await ask({ kind: 'extends' });
  assert.match(subclasses, /2 subclass.*1 more in tests/);
  assert.match(subclasses, /a\.py:5 Special extends Cart/);
  assert.match(subclasses, /a\.py:9 Extra extends Special, so indirectly Cart/);
  assert.doesNotMatch(subclasses, /FakeLedger/);
  assert.match(await ask({ kind: 'extends', include_tests: true }), /FakeLedger extends Ledger/);

  const everything = await ask({});
  assert.match(everything, /Files importing it: app 1, subs 1\./);
  assert.match(everything, /^Ledger\.add \(1\): app app\/main\.py:5 calls in run$/m);
  assert.match(everything, /^Cart \(1\): subs subs\/a\.py:5 extends in Special/m);
  assert.doesNotMatch(everything, /nonsense|ValueError/, 'names lib does not define are not its symbols');
  store.drop('subs');
});

test('subclasses are found through the repo\'s own subclasses, other repos, and past namesakes', async () => {
  const dirs = Object.fromEntries(['base', 'mid', 'end'].map((n) => [n, path.join(tmp, `family-${n}`)]));
  const make = (name, files) => Object.entries(files).forEach(([f, text]) => write(dirs[name], f, text));
  make('base', {
    'setup.cfg': '[metadata]\nname = family-base\n',
    'fam/__init__.py': '',
    'fam/forms.py': 'class Widget:\n    pass\n\n\nclass Input(Widget):\n    pass\n\n\nclass Text(Input):\n    pass\n',
    'fam/models.py': 'class Column:\n    pass\n\n\nclass Text(Column):\n    pass\n',
    'tests/test_x.py': 'class Widget:\n    pass\n',
  });
  const MID = 'from fam.forms import Text\n\n\nclass Slug(Text):\n    pass\n';
  const DB = 'from fam.models import Text\n\n\nclass Body(Text):\n    pass\n';
  make('mid', { 'mid/__init__.py': '', 'mid/w.py': MID, 'mid/db.py': DB });
  make('end', { 'end/__init__.py': '', 'end/w.py': 'from mid.w import Slug\n\n\nclass Fancy(Slug):\n    pass\n' });
  const sym = (m) => `scip-python python family-base 1.0 \`fam.${m}\`/Text#`;
  const index = path.join(tmp, 'family.scip');
  fs.writeFileSync(index, Buffer.concat([
    scip(dirs.mid, 'mid/w.py', [['import Text', 'Text', sym('forms')], ['class Slug(Text', 'Text', sym('forms')]], { source: MID }),
    scip(dirs.mid, 'mid/db.py', [['import Text', 'Text', sym('models')], ['class Body(Text', 'Text', sym('models')]], { source: DB }),
  ]));
  await cli('index', dirs.base, '--repo', 'fam-base');
  await cli('index', dirs.mid, '--repo', 'fam-mid', '--scip', index);
  await cli('index', dirs.end, '--repo', 'fam-end');
  assert.ok(store.get('fam-base').meta.packages.some((p) => p.name === 'family_base'), 'the name in setup.cfg counts');

  const ask = (symbol) => callTool({ store }, 'cross_repo_usages', { repo: 'fam-base', symbol, kind: 'extends' });
  const widgets = await ask('Widget');
  assert.match(widgets, /2 subclass\(es\) of Widget in 2 repo/);
  assert.match(widgets, /fam-mid mid\/w\.py:4 Slug extends Text, so indirectly Widget$/m);
  assert.match(widgets, /fam-end end\/w\.py:4 Fancy extends Slug, so indirectly Widget \(by name\)/);
  assert.doesNotMatch(widgets, /Body|classes named/, 'the other Text, and the Widget in tests, are different classes');
  assert.match(await ask('Column'), /1 subclass[^]*Body extends Text, so indirectly Column/);
  assert.match(await ask('Text'), /2 classes named Text/);
  for (const n of ['base', 'mid', 'end']) store.drop(`fam-${n}`);
});

test('files changed since the SCIP index was built keep their guessed links', async () => {
  const stale = path.join(tmp, 'stale.scip');
  fs.writeFileSync(stale, scip(lib, 'lib/core.py', [['def total', 'total', `${L}total().`, true]], { source: `# gone\n\n${LIB}` }));
  await assert.rejects(cli('index', lib, '--repo', 'lib', '--scip', stale), /Nothing published/);
  assert.ok(store.get('lib').meta.exact.files, 'the last good version stays');
  write(lib, 'lib/other.py', 'def fresh():\n    pass\n');
  const mixed = path.join(tmp, 'mixed.scip');
  fs.writeFileSync(mixed, Buffer.concat([fs.readFileSync(stale),
    scip(lib, 'lib/other.py', [['def fresh', 'fresh', 'scip-python python lib 1.0 `lib.other`/fresh().', true]])]));
  const { stdout } = await cli('index', lib, '--repo', 'lib', '--scip', mixed);
  assert.match(stdout, /1 file\(s\) changed since/);
});
