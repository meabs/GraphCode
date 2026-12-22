// The questions GraphCode can answer. The MCP server and the CLI both use this
// list, so they always agree. Descriptions are kept short on purpose: agents
// pay for them on every turn.
import { z } from 'zod';
import path from 'node:path';
import { DB_PATH, openReadOnly } from './bundle.js';
import { runEngine } from './engine.js';
import { dependentFiles, subclassesOf, usagesIn } from './links.js';
import { outline, TEST } from './outline.js';

const repo = z.string().optional().describe('Repo id, e.g. acme/payments. Optional if there is only one, or a default is set.');
const symbol = z.string().min(1).describe('Function, class or method name');
const file = z.string().min(1).optional().describe('Path, to pick between symbols of the same name');
const limit = (n) => z.number().int().min(1).max(200).default(n);

const INSTRUCTIONS = `GraphCode is a prebuilt graph of one or more code repositories, including ones not checked out here.
For "how does X work", "where is X" or "what breaks if I change X", call explore, symbol or trace before grep or reading files.
Source it returns is a snapshot at the commit shown. Read the local file instead if you have edited it since.
If the working folder has a graphcode.json, its repoId is the repo to pass. Otherwise use list_repos.`;

/** Tell the agent the default repo up front, which saves it a list_repos call. */
export function instructions(ctx) {
  const repos = ctx.store.list().map((r) => r.id);
  const fallback = ctx.defaultRepo ?? (repos.length === 1 ? repos[0] : null);
  if (fallback) return `${INSTRUCTIONS}\nLeave repo out to use ${fallback}.`;
  return repos.length && repos.length <= 20 ? `${INSTRUCTIONS}\nRepos: ${repos.join(', ')}.` : INSTRUCTIONS;
}

function resolveRepo(ctx, id) {
  const wanted = id ?? ctx.defaultRepo;
  if (wanted) {
    const found = ctx.store.get(wanted);
    if (found) return found;
    throw new Error(`Repo "${wanted}" is not in this store. Use list_repos to see what is.`);
  }
  const repos = ctx.store.list();
  if (repos.length === 1) return repos[0];
  if (!repos.length) throw new Error('The store is empty. Run "graphcode index" in a repo first.');
  throw new Error(`Say which repo: ${repos.map((r) => r.id).join(', ')}`);
}

const snapshot = ({ id, meta }) =>
  `[${id} @ ${meta.commit ? meta.commit.slice(0, 10) : 'no commit'}${meta.dirty ? ' + uncommitted changes' : ''}, indexed ${meta.indexedAt.slice(0, 10)}]`;

// The engine's output names its own tools and says source was just read from the
// working tree. Neither holds here, and agents act on both.
const ENGINE_TOOLS = { explore: 'explore', search: 'search', node: 'symbol', callers: 'trace', callees: 'trace', impact: 'trace' };
export function adaptOutput(text) {
  return text
    .replace(/^> The code below is the \*\*verbatim, current on-disk source\*\*.*$/m,
      '> Source below is verbatim and line-numbered, from the snapshot named above. No need to read these files again unless they were edited since.')
    .replace(/\bcodegraph_(explore|search|node|callers|callees|impact)\b/g, (_, name) => ENGINE_TOOLS[name]);
}

/** Run one engine command against a repo. User text goes after "--" so it can't become a flag. */
async function query(ctx, id, command, flags, words) {
  const target = resolveRepo(ctx, id);
  const text = await runEngine([command, '--path', target.root, ...flags, '--', ...words], { cwd: target.root });
  return `${snapshot(target)}\n${adaptOutput(text)}`;
}

export const TOOLS = {
  list_repos: {
    description: 'List the repos in the graph, with languages, size and the package names they provide.',
    input: {},
    async run(ctx) {
      const repos = ctx.store.list();
      if (!repos.length) return 'The store is empty. Run "graphcode index" in a repo first.';
      return repos.map((r) => {
        const names = [...new Set(r.meta.packages.map((p) => p.name))];
        const shown = names.slice(0, 5).join(', ') + (names.length > 5 ? ` +${names.length - 5} more` : '');
        return `${snapshot(r)} ${r.meta.files} files, ${r.meta.symbols} symbols, ${r.meta.languages.join('/')}${r.meta.exact ? `, exact links in ${r.meta.exact.files} files` : ''}` +
          (names.length ? `; provides ${shown}` : '');
      }).join('\n');
    },
  },

  explore: {
    description: 'Find the code behind a question like "how does X work". Returns a short map: relevant symbols, line ranges and what they call. Start here, then use symbol for the source you need.',
    input: {
      query: z.string().min(1).describe('A question, or the symbol names you care about'),
      repo,
      source: z.boolean().default(false).describe('Return the source too, up to about 24 KB. Costs far more tokens.'),
    },
    async run(ctx, a) {
      if (a.source) return query(ctx, a.repo, 'explore', [], [a.query]);
      const target = resolveRepo(ctx, a.repo);
      return `${snapshot(target)}\n${outline(target, a.query) || 'Nothing matches. Try the names the code is likely to use.'}`;
    },
  },

  search: {
    description: 'Find symbols by name. Searches every repo unless you give one.',
    input: { query: z.string().min(1), repo, limit: limit(10) },
    async run(ctx, a) {
      const targets = a.repo ? [resolveRepo(ctx, a.repo)] : ctx.store.list();
      const sections = await Promise.all(targets.map(async (t) => {
        const raw = await runEngine(['query', '--path', t.root, '--json', '--limit', String(a.limit * 5), '--', a.query], { cwd: t.root });
        const start = raw.search(/^\[/m); // the engine may print a notice first
        const hits = start < 0 ? [] : JSON.parse(raw.slice(start));
        return hits.filter((h) => h.node.kind !== 'import').map(({ node: n, score }) => ({
          score, text: `${t.id} ${n.filePath}:${n.startLine} ${n.kind} ${n.qualifiedName}${n.signature ? ` ${n.signature.replace(/\s+/g, ' ').slice(0, 160)}` : ''}`,
        }));
      }));
      const hits = sections.flat().sort((x, y) => y.score - x.score).slice(0, a.limit);
      return hits.length ? hits.map((h) => h.text).join('\n') : `No symbol matches "${a.query}".`;
    },
  },

  symbol: {
    description: 'Get the full source of one or more symbols, with their direct callers and callees.',
    input: { symbols: z.array(symbol).min(1).max(8).describe('Names, or Class.method. Ask for all you need at once.'), repo, file },
    async run(ctx, a) {
      const target = resolveRepo(ctx, a.repo);
      const flags = a.file ? [`--file=${a.file}`] : [];
      const parts = await Promise.all(a.symbols.map((s) =>
        runEngine(['node', '--path', target.root, ...flags, '--', s], { cwd: target.root }).catch((e) => `${s}: ${e.message}`)));
      return `${snapshot(target)}\n${parts.map(adaptOutput).join('\n\n')}`;
    },
  },

  read_file: {
    description: 'Read an indexed source file from a repo that is not checked out here.',
    input: { path: z.string().min(1), repo, offset: z.number().int().min(1).default(1), limit: z.number().int().min(1).max(2000).default(400) },
    run: (ctx, a) => query(ctx, a.repo, 'node', [`--file=${a.path}`, '--offset', String(a.offset), '--limit', String(a.limit)], []),
  },

  trace: {
    description: 'Follow calls from a symbol inside its repo: who calls it, what it calls, or everything a change to it could affect.',
    input: {
      symbol, repo, file,
      direction: z.enum(['callers', 'callees', 'impact']),
      depth: z.number().int().min(1).max(6).default(2).describe('impact only'),
    },
    run: (ctx, a) => query(ctx, a.repo, a.direction,
      [...(a.file ? [`--file=${a.file}`] : []), ...(a.direction === 'impact' ? ['--depth', String(a.depth)] : [])], [a.symbol]),
  },

  affected_tests: {
    description: 'List the test files that could break when the given files change.',
    input: { files: z.array(z.string().min(1)).min(1).max(200), repo },
    run: (ctx, a) => query(ctx, a.repo, 'affected', [], a.files),
  },

  cross_repo_usages: {
    description: 'Find where OTHER repos use this repo, before changing a shared API. With symbol: every use of it. Without: everything they use, in one call. kind narrows it. For subclasses, name the base class and use kind extends: one call finds the whole family, however many levels down. JS/TS, Python, Go, Rust.',
    input: {
      repo,
      symbol: symbol.optional().describe('Function, class, or Class.method. With kind extends, the topmost base class, e.g. Widget. Leave out for everything, which is long for a big repo.'),
      kind: z.enum(['calls', 'extends', 'references', 'imports']).optional(),
      include_tests: z.boolean().default(false).describe('Also list uses in tests, examples and docs'),
      limit: limit(60),
    },
    async run(ctx, a) {
      const target = resolveRepo(ctx, a.repo);
      const { packages } = target.meta;
      if (!packages.length) return `${target.id} has no package name that other repos could import, so cross-repo links are not available for it.`;
      const others = ctx.store.list().filter((r) => r.id !== target.id);
      const checked = `Checked ${others.length} other repo(s).`;
      const name = a.symbol?.split(/\.|::/).at(-1);
      const db = openReadOnly(path.join(target.root, DB_PATH));
      let defined;
      try {
        defined = new Set(db.prepare("SELECT DISTINCT name FROM nodes WHERE kind NOT IN ('import', 'file')").all().map((r) => r.name));
      } finally {
        db.close();
      }
      if (name && !defined.has(name)) return `${target.id} does not define "${name}". Use search to find the right name.`;

      const kinds = { calls: ['calls', 'instantiates', 'decorates'], extends: ['extends', 'implements'] }[a.kind] ?? [a.kind];
      const family = a.kind === 'extends' && subclassesOf(target, others, name);
      const found = family ? family.subclasses : others.flatMap((r) => usagesIn(r, packages, { symbol: a.symbol, defined }).map((u) => ({ ...u, repo: r })))
        .filter((u) => !a.kind || kinds.includes(u.kind));
      const all = a.include_tests ? found : found.filter((u) => !TEST.test(u.file));
      const hidden = found.length - all.length;
      const notes = [checked];
      if (hidden) notes.push(`${hidden} more in tests, examples or docs; set include_tests to list them.`);
      const what = name ?? target.id;
      if (!all.length) return `No ${a.kind ? `"${a.kind}" ` : ''}use of ${what} found outside ${target.id}. ${notes.join(' ')}`;

      const guessed = all.filter((u) => !u.exact).length;
      const mixed = guessed > 0 && guessed < all.length;
      notes.push(guessed === 0 ? 'All confirmed by a compiler index.' : mixed ? `${guessed} matched by name only, marked "(by name)".` : 'All matched by name, so check them.');
      const mark = (u) => (mixed && !u.exact ? ' (by name)' : '');
      const repos = new Set(all.map((u) => u.repo.id)).size;

      let lines;
      let unit = 'use(s)';
      if (a.kind === 'extends') {
        lines = all.map((u) => `${u.repo.id} ${u.file}:${u.line} ${u.name} extends ${u.parent}${u.root === u.parent ? '' : `, so indirectly ${u.root}`}${mark(u)}`);
        if (name && family.roots.length > 1) notes.push(`${target.id} has ${family.roots.length} classes named ${name}, and this covers them all: ${family.roots.map((r) => r.file).join(', ')}.`);
        unit = 'subclass(es)';
      } else if (name) {
        lines = all.map((u) => `${u.repo.id} ${u.file}:${u.line} ${u.kind}${u.from ? ` in ${u.from}` : ''}${u.member !== name ? ` [${u.member}]` : ''}${mark(u)}`);
      } else {
        // Everything: a line per symbol, most used first. Imports only matter if nothing else shows the use.
        const PLACES = 4;
        lines = [...Map.groupBy(all, (u) => u.member)].map(([member, uses]) => {
          const real = uses.filter((u) => u.kind !== 'imports');
          return [member, real.length ? real : uses];
        }).sort((x, y) => y[1].length - x[1].length || (x[0] < y[0] ? -1 : 1)).map(([member, uses]) => {
          const places = [...Map.groupBy(uses, (u) => `${u.repo.id} ${u.file}`)].map(([file, us]) => {
            const shown = us.slice(0, 3).map((u) => `${u.line} ${u.kind}${u.from ? ` in ${u.from}` : ''}${mark(u)}`).join(', ');
            return `${file}:${shown}${us.length > 3 ? `, +${us.length - 3}` : ''}`;
          });
          return `${member} (${uses.length}): ${places.slice(0, PLACES).join('; ')}${places.length > PLACES ? `; +${places.length - PLACES} files` : ''}`;
        });
        notes.push(`${lines.length} symbols, most used first.`);
        const importers = others.map((r) => [r.id, dependentFiles(r, packages).filter((f) => a.include_tests || !TEST.test(f)).length]).filter(([, n]) => n);
        notes.push(`Files importing it: ${importers.map(([id, n]) => `${id} ${n}`).join(', ')}.`);
      }
      const rest = lines.length - a.limit;
      if (rest > 0) lines = [...lines.slice(0, a.limit), `... ${rest} more lines; raise limit to see them`];
      return `${all.length} ${unit} of ${what} in ${repos} repo(s). ${notes.join(' ')}\n${lines.join('\n')}`;
    },
  },
};

export async function callTool(ctx, name, args) {
  const tool = TOOLS[name];
  if (!tool) throw new Error(`Unknown tool "${name}"`);
  return tool.run(ctx, z.object(tool.input).strict().parse(args));
}
