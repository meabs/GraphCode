// Thin wrapper around the CodeGraph CLI, which does all parsing, resolution
// and single-repo graph queries. The CLI is its stable public interface, and a
// process per query keeps one bad query from taking down a shared server.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const pkgPath = require.resolve('@colbymchenry/codegraph/package.json');
export const ENGINE_VERSION = require(pkgPath).version;
const SHIM = path.join(path.dirname(pkgPath), 'npm-shim.js');

const MAX_OUTPUT = 16 * 1024 * 1024;

export function runEngine(args, { cwd, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SHIM, ...args], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      // Code graphs are private: never let the engine phone home on our behalf.
      env: { ...process.env, CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1', NO_COLOR: '1' },
    });
    const out = [];
    const err = [];
    let size = 0;
    let failure = null;
    const stop = (message) => {
      failure ??= new Error(message);
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => stop(`codegraph ${args[0]} timed out after ${timeoutMs}ms`), timeoutMs);
    const collect = (into) => (chunk) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) stop(`codegraph ${args[0]} produced too much output`);
      else into.push(chunk);
    };
    child.stdout.on('data', collect(out));
    child.stderr.on('data', collect(err));
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (failure) return reject(failure);
      const stdout = Buffer.concat(out).toString('utf8').trim();
      const stderr = Buffer.concat(err).toString('utf8').trim();
      if (code !== 0) return reject(new Error(stderr || stdout || `codegraph exited with code ${code}`));
      resolve(stdout);
    });
  });
}
