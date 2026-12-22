// Works out who a repository is: its id, its commit, and the package names
// other repositories use to import it.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const CONFIG_FILE = 'graphcode.json';

export function assertRepoId(id) {
  const ok = typeof id === 'string' && id.length <= 200 &&
    id.split('/').every((s) => /^[A-Za-z0-9._-]+$/.test(s) && !/^\.+$/.test(s));
  if (!ok) throw new Error(`Invalid repo id "${id}". Use letters, digits, ".", "_", "-" and "/", e.g. acme/payments.`);
  return id;
}

export function readConfig(root) {
  const file = path.join(root, CONFIG_FILE);
  if (!fs.existsSync(file)) return {};
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${e.message}`);
  }
}

export function writeConfig(root, config) {
  fs.writeFileSync(path.join(root, CONFIG_FILE), JSON.stringify(config, null, 2) + '\n');
}

function git(root, ...args) {
  try {
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

export function gitInfo(root) {
  return {
    commit: git(root, 'rev-parse', 'HEAD') || null,
    dirty: git(root, 'status', '--porcelain', '--untracked-files=no') !== '',
  };
}

/** acme/payments from any git remote form; falls back to the folder name. */
export function defaultRepoId(root) {
  const remote = git(root, 'remote', 'get-url', 'origin').replace(/\.git$/, '').replace(/\/+$/, '');
  const m = remote.match(/([^/:]+\/[^/:]+)$/);
  const id = m ? m[1] : path.basename(path.resolve(root));
  return id.replace(/[^A-Za-z0-9._/-]/g, '-');
}

const NOT_PUBLISHED = /(^|\/)(tests?|__tests__|examples?|fixtures|docs|node_modules|vendor)(\/|$)/i;

function tomlName(text, sections) {
  let section = '';
  for (const line of text.split('\n')) {
    const header = line.match(/^\s*\[([^\]]+)\]/);
    if (header) { section = header[1].trim(); continue; }
    const name = line.match(/^\s*name\s*=\s*["']([^"']+)["']/);
    if (name && sections.includes(section)) return name[1];
  }
  return null;
}

/** Import names this repo provides, as [{ lang, name }]. */
export function detectPackages(root, files) {
  const dirs = new Set(['']);
  for (const f of files) {
    for (let d = path.posix.dirname(f); d !== '.' && !dirs.has(d); d = path.posix.dirname(d)) dirs.add(d);
  }
  const found = new Map();
  const add = (lang, name) => { if (name) found.set(`${lang}:${name}`, { lang, name }); };
  const read = (dir, name) => {
    try { return fs.readFileSync(path.join(root, dir, name), 'utf8'); } catch { return null; }
  };
  for (const dir of dirs) {
    if (NOT_PUBLISHED.test(dir)) continue;
    const pkg = read(dir, 'package.json');
    if (pkg) { try { const n = JSON.parse(pkg).name; if (typeof n === 'string') add('js', n); } catch { /* not a package */ } }
    const gomod = read(dir, 'go.mod');
    if (gomod) add('go', gomod.match(/^\s*module\s+"?([^\s"]+)/m)?.[1]);
    const cargo = read(dir, 'Cargo.toml');
    if (cargo) add('rust', tomlName(cargo, ['package'])?.replace(/-/g, '_'));
    const py = read(dir, 'pyproject.toml');
    if (py) add('python', tomlName(py, ['project', 'tool.poetry'])?.replace(/[-.]/g, '_').toLowerCase());
    // Older Python projects keep the name in setup.cfg or setup.py.
    const old = read(dir, 'setup.cfg')?.match(/^\[metadata\][^[]*?^name\s*=\s*([\w.-]+)\s*$/m) ??
      read(dir, 'setup.py')?.match(/\bsetup\([^]*?\bname\s*=\s*["']([\w.-]+)["']/);
    if (old) add('python', old[1].replace(/[-.]/g, '_').toLowerCase());
  }
  // The importable name is the package folder, which may differ from the project name.
  for (const f of files) {
    const m = f.match(/^(?:src\/)?([^/]+)\/__init__\.py$/);
    if (m && !NOT_PUBLISHED.test(m[1])) add('python', m[1]);
  }
  return [...found.values()];
}
