// Cross-repo links. CodeGraph keeps every reference it could not resolve inside
// a repo, along with the import statements of each file. Matching those imports
// to the packages other repos provide tells us who uses what, across repos.
//
// That is name-based, so it is best effort. Supported: JS/TS, Python, Go, Rust.
// Where a repo was indexed with SCIP, the compiler's own answer is used instead.
import path from 'node:path';
import { DB_PATH, openReadOnly } from './bundle.js';
import { TEST } from './outline.js';
import { samePackage } from './overlay.js';

const LANG = {
  javascript: 'js', typescript: 'js', jsx: 'js', tsx: 'js', svelte: 'js', vue: 'js', astro: 'js',
  python: 'python', go: 'go', rust: 'rust',
};
const SEPARATOR = { js: '/', go: '/', python: '.', rust: '::' };

export function importsPackage(lang, module, packages) {
  return packages.some((p) => p.lang === lang &&
    (module === p.name || module.startsWith(p.name + SEPARATOR[lang])));
}

/**
 * The local names one import statement introduces.
 * names: local -> original symbol ("default" for a default import);
 * namespaces: locals that stand for the whole module.
 */
export function parseImport(lang, module, statement) {
  const names = new Map();
  const namespaces = new Set();
  const list = (text, as) => {
    for (const part of text.split(',')) {
      const [original, local] = part.trim().replace(/^type\s+/, '').split(as).map((s) => s?.trim());
      if (/^[\w$]+$/.test(original ?? '')) names.set(local || original, original);
    }
  };
  const text = statement.replace(/\s+/g, ' ').trim();
  if (lang === 'js') {
    const clause = text.match(/^import (?:type )?(.*?) from ?["']/)?.[1] ?? '';
    const braces = clause.match(/\{(.*)\}/);
    if (braces) list(braces[1], / as /);
    const star = clause.match(/\* as ([\w$]+)/);
    if (star) namespaces.add(star[1]);
    const def = clause.match(/^([\w$]+)/);
    if (def) { names.set(def[1], 'default'); namespaces.add(def[1]); }
  } else if (lang === 'python') {
    const from = text.match(/^from \S+ import \(?(.*?)\)?$/);
    if (from) {
      list(from[1].replace(/#.*$/, ''), / as /);
      // "from pkg import module" makes a namespace; we cannot tell, so allow both.
      for (const local of names.keys()) namespaces.add(local);
    } else {
      for (const part of text.replace(/^import /, '').split(',')) {
        const [mod, local] = part.trim().split(/ as /);
        if (mod === module) namespaces.add(local || mod);
      }
    }
  } else if (lang === 'go') {
    const alias = text.match(/^([\w.]+) "/)?.[1];
    const parts = module.split('/');
    const last = /^v\d+$/.test(parts.at(-1)) && parts.length > 1 ? parts.at(-2) : parts.at(-1);
    namespaces.add(alias ?? last);
  } else if (lang === 'rust') {
    namespaces.add(module);
    const body = text.replace(/^(pub(\([^)]*\))? )?use /, '').replace(/;$/, '');
    // Leaves of the use tree: the last segment of each path, with any alias.
    for (const m of body.matchAll(/(?:^|::|[{,] ?)(\w+)(?: as (\w+))?(?= ?(?:[,}]|$))/g)) {
      names.set(m[2] || m[1], m[1]);
      namespaces.add(m[2] || m[1]);
    }
  }
  return { names, namespaces };
}

function bindingsByFile(db, packages) {
  const files = new Map();
  const rows = db.prepare("SELECT name, signature, file_path, language, start_line FROM nodes WHERE kind = 'import'");
  for (const row of rows.iterate()) {
    const lang = LANG[row.language];
    if (!lang || !importsPackage(lang, row.name, packages)) continue;
    const parsed = parseImport(lang, row.name, row.signature ?? '');
    let file = files.get(row.file_path);
    if (!file) files.set(row.file_path, file = { names: new Map(), namespaces: new Set(), imports: [] });
    for (const [local, original] of parsed.names) file.names.set(local, original);
    for (const ns of parsed.namespaces) file.namespaces.add(ns);
    file.imports.push({ line: row.start_line, originals: [...parsed.names.values()], module: row.name });
  }
  return files;
}

/** The symbol from the package that reference `name` stands for, or null. */
export function refTarget(name, kind, bindings) {
  const at = Math.max(name.lastIndexOf('.'), name.lastIndexOf('::') + 1);
  if (at <= 0) {
    if (bindings.names.has(name)) return bindings.names.get(name);
    // CodeGraph shortens `new lib.Thing()` to `Thing`, dropping the namespace.
    return kind === 'instantiates' && bindings.namespaces.size > 0 ? name : null;
  }
  const owner = name.slice(0, name[at] === ':' ? at - 1 : at);
  const ours = bindings.names.has(owner) ||
    [...bindings.namespaces].some((ns) => owner === ns || owner.startsWith(`${ns}.`) || owner.startsWith(`${ns}::`));
  return ours ? name.slice(at + 1) : null;
}

export const refMatches = (name, kind, symbol, bindings) => refTarget(name, kind, bindings) === symbol;

const MANAGER_LANG = { npm: 'js', python: 'python', gomod: 'go', cargo: 'rust' };

/** What a compiler index says this repo uses from `packages`; null if it has no such index. */
function exactRefs(db, packages) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'graphcode_refs'").get()) return null;
  const pairs = db.prepare('SELECT DISTINCT manager, pkg FROM graphcode_refs').all().filter(({ manager, pkg }) =>
    packages.some((p) => p.lang === MANAGER_LANG[manager] && samePackage(manager, pkg, p.name)));
  const rows = db.prepare('SELECT * FROM graphcode_refs WHERE manager = ? AND pkg = ? ORDER BY file, line');
  return pairs.flatMap(({ manager, pkg }) => rows.all(manager, pkg));
}

/** Files in `consumer` that import any of `packages`. */
export function dependentFiles(consumer, packages) {
  const db = openReadOnly(path.join(consumer.root, DB_PATH));
  try {
    return [...new Set([...bindingsByFile(db, packages).keys(), ...(exactRefs(db, packages) ?? []).map((r) => r.file)])].sort();
  } finally {
    db.close();
  }
}

/**
 * Uses in `consumer` of symbols defined by a repo that provides `packages`.
 * `symbol` narrows it to one, and may name its owner, as in Ledger.add.
 * `defined` holds every name the repo defines; guesses outside it are dropped.
 */
export function usagesIn(consumer, packages, { symbol, defined }) {
  const wanted = symbol?.split(/\.|::|#/).filter(Boolean) ?? [];
  const name = wanted.at(-1);
  const db = openReadOnly(path.join(consumer.root, DB_PATH));
  try {
    const usages = new Map();
    const add = (use) => {
      const key = `${use.file}:${use.line}:${use.kind}:${use.member}`;
      if (!usages.has(key)) usages.set(key, use);
    };
    const exact = exactRefs(db, packages);
    const imported = new Set();
    for (const r of exact ?? []) {
      const member = r.member.split('.');
      if (r.kind === 'imports') imported.add(`${r.file} ${member.at(-1)}`);
      if (name && (member.at(-1) !== name || (wanted.length > 1 && member.length > 1 && member.at(-2) !== wanted.at(-2)))) continue;
      add({ file: r.file, line: r.line, kind: r.kind, from: r.from_name, member: r.member, module: r.module, exact: true });
    }

    // A compiler's answer for a name on a line, whatever it was, beats a guess.
    const answered = exact && db.prepare('SELECT 1 FROM graphcode_refs WHERE file = ? AND line = ? AND (text = ? OR member = ?) LIMIT 1');
    const guess = (file, line, kind, from, text, member) => {
      if (name ? member !== name : !defined.has(member)) return;
      if (!answered?.get(file, line, text, member)) add({ file, line, kind, from, member, exact: false });
    };
    const refs = db.prepare(`
      SELECT u.reference_name AS ref, u.reference_kind AS kind, u.line, n.name AS from_name, n.kind AS from_kind
      FROM unresolved_refs u LEFT JOIN nodes n ON n.id = u.from_node_id
      WHERE u.file_path = ? AND u.reference_kind <> 'imports' ORDER BY u.line`);
    for (const [file, bindings] of bindingsByFile(db, packages)) {
      // An import can span lines, and the compiler reports the line of the name itself.
      for (const i of bindings.imports) {
        for (const original of i.originals) if (!imported.has(`${file} ${original}`)) guess(file, i.line, 'imports', null, original, original);
      }
      for (const r of refs.iterate(file)) {
        const member = refTarget(r.ref, r.kind, bindings);
        if (member) guess(file, r.line, r.kind, r.from_kind === 'file' ? null : r.from_name, r.ref.split(/\.|::/).at(-1), member);
      }
    }
    return [...usages.values()].sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1));
  } finally {
    db.close();
  }
}

const CLASS_LIKE = "('class', 'struct', 'interface', 'trait', 'enum', 'component', 'type_alias')";

/** The classes of one repo, and who extends whom inside it. */
function classesIn(repo) {
  const db = openReadOnly(path.join(repo.root, DB_PATH));
  try {
    const nodes = db.prepare(`SELECT id, file_path AS file, start_line AS line, name FROM nodes WHERE kind IN ${CLASS_LIKE}`).all();
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const children = new Map();
    for (const e of db.prepare("SELECT source, target FROM edges WHERE kind IN ('extends', 'implements')").iterate()) {
      if (!byId.has(e.source) || !byId.has(e.target)) continue;
      children.set(e.target, [...(children.get(e.target) ?? []), byId.get(e.source)]);
    }
    return { byName: Map.groupBy(nodes, (n) => n.name), children };
  } finally {
    db.close();
  }
}

/** Whether a compiler's module name, such as django.forms.widgets, means this file. */
function isModule(module, file) {
  const parts = (text) => text.split(/[./]/).filter((p) => p && p !== '__init__').join('/');
  return `/${parts(file.replace(/\.\w+$/, ''))}`.endsWith(`/${parts(module.replace(/\/?__init__:?$/, ''))}`);
}

/**
 * Every class in `others` that extends the class `name` of `target`, or any class
 * of `target` when there is no name. Follows subclasses inside each repo, and from
 * repo to repo, so a class counts even if every step between is somewhere else.
 */
export function subclassesOf(target, others, name) {
  const graphs = new Map();
  const graphOf = (repo) => graphs.get(repo.id) ?? graphs.set(repo.id, classesIn(repo)).get(repo.id);
  const candidates = name ? graphOf(target).byName.get(name) ?? [] : [...graphOf(target).byName.values()].flat();
  // Stand-ins that the target's own tests define are not its API.
  const shipped = candidates.filter((n) => !TEST.test(n.file));
  const roots = shipped.length ? shipped : candidates;
  const found = new Map();
  const reached = new Set();
  const queue = [];
  const reach = (repo, node, info) => {
    const id = `${repo.id} ${node.id}`;
    if (reached.has(id)) return;
    reached.add(id);
    queue.push({ repo, node, ...info });
  };
  const report = (repo, use) => {
    const key = `${repo.id} ${use.file} ${use.name} ${use.parent}`;
    if (!found.has(key)) found.set(key, { repo, ...use });
  };
  for (const node of roots) reach(target, node, { exact: true, root: name });

  const uses = new Map();
  const usesOf = (provider, consumer) => {
    const key = `${provider.id} ${consumer.id}`;
    if (!uses.has(key)) {
      const defined = new Set(graphOf(provider).byName.keys());
      const all = usagesIn(consumer, provider.meta.packages, { defined }).filter((u) => u.kind === 'extends' || u.kind === 'implements');
      uses.set(key, Map.groupBy(all, (u) => u.member.split('.').at(-1)));
    }
    return uses.get(key);
  };

  for (let at; (at = queue.shift());) {
    const { repo, node, exact } = at;
    for (const child of graphOf(repo).children.get(node.id) ?? []) {
      const root = at.root ?? node.name;
      if (repo.id !== target.id) report(repo, { file: child.file, line: child.line, name: child.name, parent: node.name, root, exact });
      reach(repo, child, { exact, root: repo.id === target.id ? at.root : root });
    }
    if (!repo.meta.packages.length) continue;
    const namesakes = graphOf(repo).byName.get(node.name);
    for (const other of others) {
      if (other.id === repo.id) continue;
      for (const use of usesOf(repo, other).get(node.name) ?? []) {
        // Two classes can share a name. The compiler knows which module it meant.
        const meant = use.module ? namesakes.filter((n) => isModule(use.module, n.file)) : [];
        if (meant.length && !meant.includes(node)) continue;
        const info = { exact: exact && use.exact, root: at.root ?? node.name };
        report(other, { file: use.file, line: use.line, name: use.from ?? '(anonymous)', parent: node.name, ...info });
        const own = graphOf(other).byName.get(use.from)?.filter((n) => n.file === use.file) ?? [];
        for (const n of own) reach(other, n, info);
      }
    }
  }
  const text = (s) => `${s.repo.id} ${s.file}`;
  return { roots, subclasses: [...found.values()].sort((a, b) => (text(a) === text(b) ? a.line - b.line : text(a) < text(b) ? -1 : 1)) };
}
