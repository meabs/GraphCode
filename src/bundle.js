// A bundle is one gzipped SQLite file: the CodeGraph database plus two extra
// tables holding repo metadata and the source of every indexed file. It is all
// a store needs to answer questions about a repo nobody there has cloned.
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { ENGINE_VERSION } from './engine.js';
import { applyScip } from './overlay.js';
import { assertRepoId, detectPackages, gitInfo } from './repo.js';

export const DB_PATH = path.join('.codegraph', 'codegraph.db');
const FORMAT = 1;
export const MAX_BUNDLE_BYTES = 4 * 1024 ** 3;

export function openReadOnly(file) {
  return new DatabaseSync(file, { readOnly: true });
}

/** Resolve rel inside root, refusing anything that escapes it. */
export function safeJoin(root, rel) {
  const base = path.resolve(root);
  const full = path.resolve(base, rel);
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || !full.startsWith(base + path.sep)) {
    throw new Error(`Unsafe path in bundle: ${JSON.stringify(rel)}`);
  }
  return full;
}

export async function createBundle(root, repoId, outFile, { scip = [] } = {}) {
  assertRepoId(repoId);
  const tmpDb = `${outFile}.db`;
  const source = openReadOnly(path.join(root, DB_PATH));
  try {
    source.prepare('VACUUM INTO ?').run(tmpDb);
  } finally {
    source.close();
  }
  let meta;
  const db = new DatabaseSync(tmpDb);
  try {
    db.exec('CREATE TABLE graphcode_files (path TEXT PRIMARY KEY, mtime INTEGER NOT NULL, content BLOB NOT NULL)');
    db.exec('CREATE TABLE graphcode_meta (value TEXT NOT NULL)');
    const rows = db.prepare('SELECT path, language, modified_at FROM files').all();
    const insert = db.prepare('INSERT INTO graphcode_files VALUES (?, ?, ?)');
    db.exec('BEGIN');
    const realRoot = fs.realpathSync(root);
    for (const row of rows) {
      const full = safeJoin(realRoot, row.path);
      let real;
      try { real = fs.realpathSync(full); } catch { continue; } // deleted since indexing
      // A symlink pointing out of the repo must not pull outside files into a shared store.
      if (!real.startsWith(realRoot + path.sep)) continue;
      insert.run(row.path, Math.trunc(row.modified_at), fs.readFileSync(real));
    }
    const packages = detectPackages(root, rows.map((r) => r.path));
    // This edits our copy of the database, so the repo's own index stays as CodeGraph made it.
    const exact = scip.length ? applyScip(db, root, scip, packages) : null;
    const languages = {};
    for (const r of rows) languages[r.language] = (languages[r.language] ?? 0) + 1;
    meta = {
      format: FORMAT,
      repoId,
      ...gitInfo(root),
      engineVersion: ENGINE_VERSION,
      indexedAt: new Date().toISOString(),
      files: rows.length,
      symbols: db.prepare("SELECT count(*) n FROM nodes WHERE kind NOT IN ('file', 'import')").get().n,
      edges: db.prepare('SELECT count(*) n FROM edges').get().n,
      languages: Object.entries(languages).sort((a, b) => b[1] - a[1]).map(([l]) => l),
      packages,
      exact: exact && { files: exact.files, added: exact.added, removed: exact.removed, stale: exact.stale.length },
    };
    db.prepare('INSERT INTO graphcode_meta VALUES (?)').run(JSON.stringify(meta));
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  await pipeline(createReadStream(tmpDb), zlib.createGzip({ level: 6 }), createWriteStream(outFile));
  fs.rmSync(tmpDb);
  return meta;
}

/** Unpack a bundle into dir, laid out as a normal CodeGraph project. */
export async function unpackBundle(bundleFile, dir, expectedRepoId, maxBytes = MAX_BUNDLE_BYTES) {
  const dbFile = path.join(dir, DB_PATH);
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  let size = 0;
  const limit = new Transform({
    transform(chunk, _enc, done) {
      size += chunk.length;
      done(size > maxBytes ? new Error('Bundle is too large') : null, chunk);
    },
  });
  await pipeline(createReadStream(bundleFile), zlib.createGunzip(), limit, createWriteStream(dbFile));
  const db = new DatabaseSync(dbFile);
  try {
    let meta;
    try {
      meta = JSON.parse(db.prepare('SELECT value FROM graphcode_meta').get().value);
    } catch {
      throw new Error('Not a GraphCode bundle');
    }
    if (meta.format !== FORMAT) throw new Error(`Unsupported bundle format ${meta.format}`);
    if (meta.repoId !== expectedRepoId) throw new Error(`Bundle is for "${meta.repoId}", not "${expectedRepoId}"`);
    if (meta.engineVersion !== ENGINE_VERSION) {
      throw new Error(`Bundle was built with CodeGraph ${meta.engineVersion}, but this store runs ${ENGINE_VERSION}. Use the same GraphCode version on both sides.`);
    }
    for (const row of db.prepare('SELECT path, mtime, content FROM graphcode_files').iterate()) {
      const full = safeJoin(dir, row.path);
      if (full.startsWith(path.join(path.resolve(dir), '.codegraph'))) throw new Error(`Unsafe path in bundle: ${row.path}`);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, row.content);
      fs.utimesSync(full, row.mtime / 1000, row.mtime / 1000);
    }
    db.exec('DROP TABLE graphcode_files; DROP TABLE graphcode_meta; VACUUM;');
    return meta;
  } finally {
    db.close();
  }
}
