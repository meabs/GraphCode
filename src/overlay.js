// Corrects a CodeGraph database using SCIP indexes. CodeGraph links names by
// best guess; a compiler knows. For every name a compiler resolved:
//   - a guessed link that disagrees is removed
//   - a missing link is added
//   - a use of another package is recorded, for exact links between repos
// Names the compiler says nothing about keep their guessed links. So do links
// CodeGraph marks "heuristic": those stand for runtime dispatch, which a
// compiler cannot see either.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSymbol, readScip } from './scip.js';

const LINKS = ['calls', 'references', 'instantiates', 'extends', 'implements', 'decorates'];
const CONTAINERS = new Set(['function', 'method', 'class', 'struct', 'interface', 'trait', 'enum', 'module', 'component', 'constant', 'variable', 'route']);
const NOT_TARGETS = new Set(['file', 'import', 'parameter']);
const WORD = /^[\p{L}\p{N}_$]+$/u;
const WORD_CHAR = /[\p{L}\p{N}_$]/u;

/** Names after the module or file part: Ledger, add. */
export const memberPath = (parsed) => parsed.path.filter((d) => d.kind !== 'namespace').map((d) => d.name);
const namespaceOf = (parsed) => parsed.path.filter((d) => d.kind === 'namespace').map((d) => d.name).join('/');
const isMember = (parsed) => ['type', 'method', 'term', 'macro'].includes(parsed.path.at(-1)?.kind);

/** Text at a SCIP position. Columns count UTF-8 bytes, UTF-16 units or characters. */
function textAt(line, start, end, encoding) {
  if (encoding === 1) {
    const bytes = Buffer.from(line);
    return [bytes.subarray(0, start).toString(), bytes.subarray(start, end).toString(), bytes.subarray(end).toString()];
  }
  if (encoding === 3) {
    const chars = [...line];
    return [chars.slice(0, start).join(''), chars.slice(start, end).join(''), chars.slice(end).join('')];
  }
  return [line.slice(0, start), line.slice(start, end), line.slice(end)];
}

/** Where the indexer ran, relative to the repo, for monorepos with an index per package. */
function prefixOf(rootUrl, repoRoot) {
  try {
    const rel = path.relative(repoRoot, fs.realpathSync(fileURLToPath(rootUrl)));
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? `${rel.split(path.sep).join('/')}/` : '';
  } catch {
    return ''; // indexed on another machine
  }
}

/**
 * Attach source text to each occurrence. Returns null if the index does not
 * match the file, which means the file changed after the indexer ran.
 */
function readOccurrences(doc, source) {
  const lines = source.split(/\r?\n/);
  const out = [];
  for (const o of doc.occurrences) {
    const parsed = parseSymbol(o.symbol);
    if (!parsed || !isMember(parsed)) continue;
    let [before, text, after] = textAt(lines[o.line] ?? '', o.start, o.end, doc.encoding);
    // scip-python marks all of "Request as BaseRequest" as one name.
    text = text.match(/^(\S+)\s+as\s+\S+$/)?.[1] ?? text;
    const whole = WORD.test(text) && !WORD_CHAR.test(before.slice(-1)) && !WORD_CHAR.test(after[0] ?? '');
    if (!whole) {
      if (WORD_CHAR.test(text[0] ?? '') || text === '') { if (o.end > o.start) return null; }
      continue; // an operator, string key or implicit symbol
    }
    out.push({ ...o, line: o.line + 1, parsed, text, call: /^\s*\(/.test(after), name: parsed.path.at(-1).name });
  }
  return out;
}

/** Compare package names the way each ecosystem does: Flask-Login is flask_login in Python. */
export function samePackage(manager, pkg, name) {
  const norm = (n) => (manager === 'npm' || manager === 'gomod' ? n : n.toLowerCase().replace(/[-.]/g, '_'));
  return norm(pkg) === norm(name);
}

/** Call inside a transaction. Returns counts for the index summary. */
export function applyScip(db, root, scipFiles, packages) {
  const repoRoot = fs.realpathSync(root);
  const stats = { files: 0, stale: [], confirmed: 0, added: 0, removed: 0 };
  db.exec(`CREATE TABLE graphcode_refs (file TEXT NOT NULL, line INTEGER NOT NULL, text TEXT NOT NULL, kind TEXT NOT NULL,
    from_name TEXT, manager TEXT NOT NULL, pkg TEXT NOT NULL, member TEXT NOT NULL, module TEXT NOT NULL)`);

  const known = new Set(db.prepare('SELECT path FROM files').all().map((r) => r.path));
  const nodesIn = db.prepare('SELECT id, kind, name, qualified_name, start_line, end_line FROM nodes WHERE file_path = ?');
  const docs = new Map();
  for (const file of scipFiles) {
    for (const doc of readScip(fs.readFileSync(file))) {
      const prefix = prefixOf(doc.root, repoRoot);
      const name = known.has(prefix + doc.path) ? prefix + doc.path : doc.path;
      if (!known.has(name)) continue;
      const occurrences = readOccurrences(doc, fs.readFileSync(path.join(repoRoot, name), 'utf8'));
      if (!occurrences) { stats.stale.push(name); continue; }
      docs.set(name, [...(docs.get(name) ?? []), ...occurrences]);
    }
  }
  stats.files = docs.size;

  // Pass 1: bind each symbol the compiler defines to a graph node.
  const bySymbol = new Map();
  const byMember = new Map();
  const defined = new Set();
  for (const [file, occurrences] of docs) {
    const inFile = nodesIn.all(file);
    for (const o of occurrences) {
      if (!o.definition) continue;
      defined.add(o.symbol);
      const node = inFile.filter((n) => n.name === o.text && !NOT_TARGETS.has(n.kind) && n.start_line <= o.line && o.line <= n.end_line)
        .sort((a, b) => (a.end_line - a.start_line) - (b.end_line - b.start_line))[0];
      if (!node) continue;
      // One symbol can cover several nodes. Indexers may mark only the first of a set
      // of overloads, and may give same-named inner functions a single symbol.
      const nodes = inFile.filter((n) => n.qualified_name === node.qualified_name && !NOT_TARGETS.has(n.kind))
        .sort((a, b) => a.start_line - b.start_line);
      const bound = bySymbol.get(o.symbol);
      if (bound) { bound.push(...nodes.filter((n) => !bound.includes(n))); continue; }
      bySymbol.set(o.symbol, nodes);
      const key = memberPath(o.parsed).join('#');
      byMember.set(key, [...(byMember.get(key) ?? []), { nodes, namespace: namespaceOf(o.parsed) }]);
    }
  }
  const ownPackages = new Set([...bySymbol.keys()].map((s) => parseSymbol(s).pkg));
  const isOwn = (p) => ownPackages.has(p.pkg) || packages.some((q) => samePackage(p.manager, p.pkg, q.name));

  /** -> { nodes } in this repo, { external } in another package, or {} if we cannot say. */
  const resolve = (o) => {
    const nodes = bySymbol.get(o.symbol);
    if (nodes) return { nodes };
    if (defined.has(o.symbol)) return {};
    if (!isOwn(o.parsed)) return { external: o.parsed };
    // Tests often import the installed copy of their own package, so the module
    // reads click.termui where the source is src.click.termui.
    const ns = namespaceOf(o.parsed);
    const same = (byMember.get(memberPath(o.parsed).join('#')) ?? [])
      .filter((c) => c.namespace === ns || c.namespace.endsWith(`.${ns}`) || c.namespace.endsWith(`/${ns}`));
    return same.length === 1 ? { nodes: same[0].nodes } : {};
  };

  // Pass 2: check every use, one line and name at a time.
  const marks = LINKS.map(() => '?').join(',');
  const linksIn = db.prepare(`SELECT e.id, e.source, e.target, e.kind, e.line, t.name FROM nodes s
    CROSS JOIN edges e ON e.source = s.id JOIN nodes t ON t.id = e.target
    WHERE s.file_path = ? AND e.kind IN (${marks}) AND e.line IS NOT NULL AND e.provenance IS NOT 'heuristic'`);
  const looseIn = db.prepare('SELECT id, from_node_id AS source, reference_name AS ref, reference_kind AS kind, line FROM unresolved_refs WHERE file_path = ?');
  const importsIn = db.prepare("SELECT start_line, end_line FROM nodes WHERE file_path = ? AND kind = 'import'");
  const removeLink = db.prepare('DELETE FROM edges WHERE id = ?');
  const removeLoose = db.prepare('DELETE FROM unresolved_refs WHERE id = ?');
  const confirm = db.prepare("UPDATE edges SET provenance = 'scip' WHERE id = ?");
  const addLink = db.prepare("INSERT OR IGNORE INTO edges (source, target, kind, line, col, provenance) VALUES (?, ?, ?, ?, ?, 'scip')");
  const addRef = db.prepare('INSERT INTO graphcode_refs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const tail = (ref) => ref.split(/\.|::/).at(-1);

  for (const [file, occurrences] of docs) {
    const nodes = nodesIn.all(file);
    const fileNode = nodes.find((n) => n.kind === 'file');
    const containers = nodes.filter((n) => CONTAINERS.has(n.kind)).sort((a, b) => (a.end_line - a.start_line) - (b.end_line - b.start_line));
    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    const imports = importsIn.all(file);
    const group = (rows) => Map.groupBy(rows, (r) => r.line);
    const links = group(linksIn.all(file, ...LINKS));
    const loose = group(looseIn.all(file));
    const uses = Map.groupBy(occurrences.filter((o) => !o.definition), (o) => `${o.line} ${o.text}`);

    for (const group of uses.values()) {
      const { line, text } = group[0];
      const names = new Set([text, ...group.map((o) => o.name)]);
      const found = group.map((o) => ({ o, ...resolve(o) }));
      const oldLinks = (links.get(line) ?? []).filter((l) => names.has(l.name));
      const oldLoose = (loose.get(line) ?? []).filter((l) => names.has(tail(l.ref)));
      const importing = imports.some((i) => i.start_line <= line && line <= i.end_line);
      const hint = oldLinks.find((l) => l.kind !== 'references') ?? oldLoose.find((l) => LINKS.includes(l.kind)) ?? oldLinks[0];
      const source = nodeById.get(hint?.source) ?? containers.find((n) => n.start_line <= line && line <= n.end_line) ?? fileNode;
      const kindOf = (o) => (importing ? 'imports' : hint?.kind ?? (o.call ? 'calls' : 'references'));

      const seen = new Set();
      for (const { o, external } of found) {
        if (!external) continue;
        const member = memberPath(external).join('.');
        if (seen.has(member)) continue;
        seen.add(member);
        addRef.run(file, line, text, kindOf(o), source.kind === 'file' ? null : source.name, external.manager, external.pkg, member, namespaceOf(external));
      }
      if (importing) continue; // the import itself is linked file to file, which guessing gets right

      // If any use here is unclear, a guess might belong to it, so remove nothing.
      if (found.every((f) => f.nodes || f.external)) {
        const targets = new Set(found.flatMap((f) => f.nodes ?? []).map((n) => n.id));
        for (const l of oldLinks) {
          if (targets.has(l.target)) { confirm.run(l.id); stats.confirmed++; }
          else { removeLink.run(l.id); stats.removed++; }
        }
      }
      for (const { o, nodes: targets } of found) {
        if (!targets || targets.some((n) => oldLinks.some((l) => l.target === n.id))) continue;
        const node = targets.at(-1); // of overloads, the last is the implementation
        if (seen.has(node.id) || targets.some((n) => n.qualified_name !== node.qualified_name)) continue;
        seen.add(node.id);
        const kind = kindOf(o);
        if (node.id === source.id && kind !== 'calls') continue;
        stats.added += Number(addLink.run(source.id, node.id, kind, line, o.start).changes);
      }
      if (found.every((f) => f.nodes)) for (const l of oldLoose) removeLoose.run(l.id);
    }
  }
  db.exec('CREATE INDEX graphcode_refs_member ON graphcode_refs(file, line)');
  return stats;
}
