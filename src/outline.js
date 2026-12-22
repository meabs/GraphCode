// A cheap first answer to "how does X work": the symbols that matter, where
// they are, and what they call, but no source. CodeGraph's own explore returns
// up to 24 KB of source per call, which agents then carry through every later
// turn. In our tests that cost more tokens than grep, so source is opt-in.
import path from 'node:path';
import { DB_PATH, openReadOnly } from './bundle.js';

const STOP = new Set(`a an and any are as at be been before by can code do does each explain file files find flow
for from function functions get gets go happen happens has have how i if in into is it its list make me method methods
my name names of on or out result run set show that the their them then there this to up use used uses using via want
was we what when where which who why will with work works`.split(/\s+/));
/** Tests, examples and docs, as opposed to the code a repo ships. */
export const TEST = /(^|\/)(tests?|__tests__|specs?|examples?|fixtures|docs)\/|(^|[/._-])(test|spec)[._-]|[._-](test|spec)\.\w+$/i;

export function splitWords(text) {
  return text.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/** Crude stemming, so "migrations" finds "migrate" and "deleted" finds "delete". */
export function stem(word) {
  const s = word.length > 4 ? word.replace(/(ations?|ating|ates?|ings?|ied|ies|ed|es|s|e|or|er)$/, '') : word;
  return s.length >= 3 ? s : word;
}

export function outline(repo, question, { limit = 14 } = {}) {
  const db = openReadOnly(path.join(repo.root, DB_PATH));
  try {
    const nodes = db.prepare(`SELECT id, kind, name, qualified_name, file_path, start_line, end_line, signature
      FROM nodes WHERE kind NOT IN ('file', 'import')`).all();
    // Names written out in the question: salted_hmac, or QuerySet.delete as a pair.
    const pairs = [...question.matchAll(/([\p{L}_$][\p{L}\p{N}_$]*)(?:\.|::|#)([\p{L}_$][\p{L}\p{N}_$]*)/gu)]
      .map((m) => `${m[1]}::${m[2]}`.toLowerCase());
    const exact = new Set((question.match(/[\p{L}_$][\p{L}\p{N}_$]*/gu) ?? [])
      .filter((w) => /_|[a-z\d][A-Z]/.test(w)).map((w) => w.toLowerCase()));
    const terms = new Set(splitWords(question).filter((w) => w.length > 2 && !STOP.has(w)).map(stem));

    const wordCache = new Map();
    const words = (text) => {
      let w = wordCache.get(text);
      if (!w) wordCache.set(text, w = new Set(splitWords(text).map(stem)));
      return w;
    };
    const frequency = new Map([...terms].map((t) => [t, 0]));
    for (const n of nodes) for (const w of words(n.name)) if (frequency.has(w)) frequency.set(w, frequency.get(w) + 1);
    const weight = (t) => Math.log(1 + nodes.length / (1 + frequency.get(t)));

    const byId = new Map();
    const scored = [];
    for (const n of nodes) {
      byId.set(n.id, n);
      let score = 0;
      const own = words(n.name);
      const owner = words(n.qualified_name);
      const file = words(n.file_path);
      for (const t of terms) {
        if (own.has(t)) score += weight(t) * (0.5 + 0.5 / own.size);
        else if (owner.has(t)) score += weight(t) * 0.35;
        if (file.has(t)) score += weight(t) * 0.35;
      }
      if (exact.has(n.name.toLowerCase())) score += 12;
      if (pairs.length && pairs.some((p) => `::${n.qualified_name.toLowerCase()}`.endsWith(`::${p}`))) score += 24;
      if (TEST.test(n.file_path)) score *= 0.25;
      if (!/^(function|method|class|struct|interface|trait|route|component)$/.test(n.kind)) score *= 0.4;
      if (score > 0) scored.push([n.id, score]);
    }
    scored.sort((a, b) => b[1] - a[1]);

    // The code that answers a question is often one call away from the code whose
    // name matches it, so pass part of each strong match's score along its calls.
    const total = new Map(scored.slice(0, 200));
    const callees = db.prepare(`SELECT DISTINCT target FROM edges WHERE source = ? AND kind IN ('calls', 'instantiates') ORDER BY line`);
    for (const [id, score] of scored.slice(0, 12)) {
      const out = callees.all(id).filter((e) => byId.has(e.target));
      for (const { target } of out) {
        const share = TEST.test(byId.get(target).file_path) ? 0.05 : 0.45;
        total.set(target, (total.get(target) ?? 0) + (score * share) / Math.sqrt(Math.max(1, out.length / 4)));
      }
    }
    const top = [...total].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([id]) => byId.get(id));

    const files = new Map();
    for (const n of top) files.set(n.file_path, [...(files.get(n.file_path) ?? []), n]);
    const lines = [];
    for (const [file, members] of files) {
      lines.push(file);
      for (const n of members.sort((a, b) => a.start_line - b.start_line)) {
        const calls = [...new Set(callees.all(n.id).map((e) => byId.get(e.target)?.name).filter(Boolean))];
        const signature = (n.signature ?? '').replace(/\s+/g, ' ').slice(0, 90);
        lines.push(`  ${n.start_line}-${n.end_line} ${n.kind} ${n.qualified_name.replaceAll('::', '.')}${signature.startsWith('(') ? signature : ''}` +
          (calls.length ? ` -> ${calls.slice(0, 8).join(', ')}${calls.length > 8 ? ', ...' : ''}` : ''));
      }
    }
    return lines.join('\n');
  } finally {
    db.close();
  }
}
