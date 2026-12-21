// Cross-repo links. CodeGraph keeps every reference it could not resolve inside
// a repo, along with the import statements of each file. Matching those imports
// to the packages other repos provide tells us who uses what, across repos.
//
// This is name-based, so it is best effort. Supported: JS/TS, Python, Go, Rust.
import path from 'node:path';
import { DB_PATH, openReadOnly } from './bundle.js';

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

/** Does reference `name`, in a file with these bindings, mean `symbol` from the package? */
export function refMatches(name, kind, symbol, bindings) {
  const at = Math.max(name.lastIndexOf('.'), name.lastIndexOf('::') + 1);
  if (at <= 0) {
    if (bindings.names.has(name)) return bindings.names.get(name) === symbol;
    // CodeGraph shortens `new lib.Thing()` to `Thing`, dropping the namespace.
    return kind === 'instantiates' && name === symbol && bindings.namespaces.size > 0;
  }
  if (name.slice(at + 1) !== symbol) return false;
  const owner = name.slice(0, name[at] === ':' ? at - 1 : at);
  for (const ns of bindings.namespaces) {
    if (owner === ns || owner.startsWith(`${ns}.`) || owner.startsWith(`${ns}::`)) return true;
  }
  return bindings.names.has(owner);
}

/** Files in `consumer` that import any of `packages`. */
export function dependentFiles(consumer, packages) {
  const db = openReadOnly(path.join(consumer.root, DB_PATH));
  try {
    return [...bindingsByFile(db, packages).keys()].sort();
  } finally {
    db.close();
  }
}

/** Uses in `consumer` of `symbol`, which is defined by a repo providing `packages`. */
export function usagesIn(consumer, packages, symbol) {
  const db = openReadOnly(path.join(consumer.root, DB_PATH));
  try {
    const refs = db.prepare(`
      SELECT u.reference_name AS ref, u.reference_kind AS kind, u.line, n.name AS from_name, n.kind AS from_kind
      FROM unresolved_refs u LEFT JOIN nodes n ON n.id = u.from_node_id
      WHERE u.file_path = ? AND u.reference_kind <> 'imports' ORDER BY u.line`);
    const usages = [];
    for (const [file, bindings] of [...bindingsByFile(db, packages)].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const seen = new Set();
      const add = (line, kind, from) => {
        const key = `${line}:${kind}`;
        if (!seen.has(key)) { seen.add(key); usages.push({ file, line, kind, from }); }
      };
      for (const i of bindings.imports) if (i.originals.includes(symbol)) add(i.line, 'imports', null);
      for (const r of refs.iterate(file)) {
        if (refMatches(r.ref, r.kind, symbol, bindings)) add(r.line, r.kind, r.from_kind === 'file' ? null : r.from_name);
      }
    }
    return usages;
  } finally {
    db.close();
  }
}
