// A store is a directory of unpacked repo snapshots:
//   <store>/repos/<encoded repo id>/current.json     which snapshot is live
//   <store>/repos/<encoded repo id>/<version>/...    source plus .codegraph/
// Publishing builds a new version beside the old one, then swaps the pointer,
// so readers never see a half-written graph.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { unpackBundle } from './bundle.js';
import { assertRepoId } from './repo.js';

const STALE_MS = 60 * 60 * 1000;

export function defaultStoreDir() {
  return process.env.GRAPHCODE_STORE || path.join(os.homedir(), '.graphcode');
}

export class Store {
  constructor(dir = defaultStoreDir()) {
    this.dir = path.resolve(dir);
    this.reposDir = path.join(this.dir, 'repos');
  }

  #repoDir(repoId) {
    return path.join(this.reposDir, encodeURIComponent(assertRepoId(repoId)));
  }

  async publish(repoId, bundleFile) {
    const repoDir = this.#repoDir(repoId);
    const version = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const versionDir = path.join(repoDir, version);
    fs.mkdirSync(versionDir, { recursive: true });
    let meta;
    try {
      meta = await unpackBundle(bundleFile, versionDir, repoId);
    } catch (e) {
      fs.rmSync(versionDir, { recursive: true, force: true });
      throw e;
    }
    const previous = this.#pointer(repoDir)?.version;
    const tmp = path.join(repoDir, `current.${version}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify({ version, meta }, null, 2));
    fs.renameSync(tmp, path.join(repoDir, 'current.json'));
    this.#clean(repoDir, new Set([version, previous]));
    return meta;
  }

  /** Drop old snapshots, sparing recent ones a query or publish may still use. */
  #clean(repoDir, keep) {
    for (const e of fs.readdirSync(repoDir, { withFileTypes: true })) {
      if (!e.isDirectory() || keep.has(e.name)) continue;
      const created = Number(e.name.split('-')[0]);
      if (Date.now() - created > STALE_MS) fs.rmSync(path.join(repoDir, e.name), { recursive: true, force: true });
    }
  }

  #pointer(repoDir) {
    try {
      return JSON.parse(fs.readFileSync(path.join(repoDir, 'current.json'), 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }

  /** @returns {{ id: string, root: string, meta: object }[]} */
  list() {
    if (!fs.existsSync(this.reposDir)) return [];
    const repos = [];
    for (const name of fs.readdirSync(this.reposDir).sort()) {
      const repoDir = path.join(this.reposDir, name);
      const current = this.#pointer(repoDir);
      if (current) repos.push({ id: decodeURIComponent(name), root: path.join(repoDir, current.version), meta: current.meta });
    }
    return repos;
  }

  get(repoId) {
    const repoDir = this.#repoDir(repoId);
    const current = this.#pointer(repoDir);
    return current && { id: repoId, root: path.join(repoDir, current.version), meta: current.meta };
  }

  drop(repoId) {
    const repoDir = this.#repoDir(repoId);
    if (!fs.existsSync(repoDir)) return false;
    fs.rmSync(repoDir, { recursive: true, force: true });
    return true;
  }
}
