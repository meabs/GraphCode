// Serves the tools over MCP: stdio for one machine, HTTP for a team. The HTTP
// server also accepts published bundles, so CI can keep the graph fresh.
import crypto from 'node:crypto';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { MAX_BUNDLE_BYTES } from './bundle.js';
import { instructions, TOOLS } from './tools.js';
import { VERSION } from './version.js';

export function createMcpServer(ctx) {
  const server = new McpServer({ name: 'graphcode', version: VERSION }, { instructions: instructions(ctx) });
  for (const [name, tool] of Object.entries(TOOLS)) {
    server.registerTool(name, {
      description: tool.description,
      inputSchema: tool.input,
      annotations: { readOnlyHint: true, openWorldHint: false },
    }, async (args) => {
      try {
        return { content: [{ type: 'text', text: await tool.run(ctx, args ?? {}) }] };
      } catch (e) {
        return { isError: true, content: [{ type: 'text', text: e.message }] };
      }
    });
  }
  return server;
}

export async function serveStdio(ctx) {
  await createMcpServer(ctx).connect(new StdioServerTransport());
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

function hasToken(req, tokens) {
  const given = crypto.createHash('sha256').update((req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')).digest();
  return tokens.some((t) => t && crypto.timingSafeEqual(given, crypto.createHash('sha256').update(t).digest()));
}

function reply(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/**
 * readToken guards queries, publishToken guards publishing and dropping (and
 * also allows queries). Without a publishToken, the server is read-only.
 */
export async function serveHttp(ctx, { host = '127.0.0.1', port = 7420, readToken, publishToken, maxUploadBytes = MAX_BUNDLE_BYTES } = {}) {
  const local = LOOPBACK.has(host);
  if (!local && !readToken) {
    throw new Error('Refusing to serve source code beyond this machine without a token. Set GRAPHCODE_READ_TOKEN.');
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/health') return reply(res, 200, { ok: true, version: VERSION });
      // On an open loopback server, a web page could reach us through DNS rebinding.
      if (!readToken) {
        const name = (req.headers.host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
        if (!LOOPBACK.has(name) || req.headers.origin) return reply(res, 403, { error: 'Forbidden' });
      } else if (!hasToken(req, [readToken, publishToken])) {
        res.setHeader('www-authenticate', 'Bearer');
        return reply(res, 401, { error: 'Missing or wrong token' });
      }

      if (url.pathname === '/mcp') {
        if (req.method !== 'POST') return reply(res, 405, { error: 'Use POST' });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        const mcp = createMcpServer(ctx);
        res.on('close', () => { transport.close(); mcp.close(); });
        await mcp.connect(transport);
        return await transport.handleRequest(req, res);
      }

      const match = url.pathname.match(/^\/api\/repos\/([^/]+)$/);
      if (match && (req.method === 'PUT' || req.method === 'DELETE')) {
        if (!publishToken) return reply(res, 403, { error: 'Publishing is off. Start the server with GRAPHCODE_PUBLISH_TOKEN set.' });
        if (!hasToken(req, [publishToken])) return reply(res, 403, { error: 'This needs the publish token' });
        const repoId = decodeURIComponent(match[1]);
        if (req.method === 'DELETE') {
          return ctx.store.drop(repoId) ? reply(res, 200, { dropped: repoId }) : reply(res, 404, { error: `No repo "${repoId}"` });
        }
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'graphcode-'));
        try {
          const file = path.join(tmp, 'upload');
          let size = 0;
          const limit = new Transform({
            transform(chunk, _enc, done) {
              size += chunk.length;
              done(size > maxUploadBytes ? new Error('Bundle is too large') : null, chunk);
            },
          });
          await pipeline(req, limit, createWriteStream(file));
          return reply(res, 200, await ctx.store.publish(repoId, file));
        } finally {
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      }
      reply(res, 404, { error: 'Not found' });
    } catch (e) {
      if (res.headersSent) res.destroy();
      else reply(res, 400, { error: e.message });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return server;
}
