// Talks to a GraphCode server from the CLI.
import fs from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { VERSION } from './version.js';

const endpoint = (server, route) => new URL(route, server.endsWith('/') ? server : `${server}/`);

function auth(token) {
  return token ? { authorization: `Bearer ${token}` } : {};
}

async function admin(server, repoId, init) {
  const token = process.env.GRAPHCODE_PUBLISH_TOKEN;
  if (!token) throw new Error('Set GRAPHCODE_PUBLISH_TOKEN to change what a server holds');
  const res = await fetch(endpoint(server, `api/repos/${encodeURIComponent(repoId)}`), { ...init, headers: auth(token) });
  if (res.status === 404 && init.method === 'DELETE') return null;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Server said ${res.status}: ${body.error ?? res.statusText}`);
  return body;
}

export async function publishRemote(server, repoId, bundleFile) {
  return admin(server, repoId, { method: 'PUT', body: await fs.openAsBlob(bundleFile) });
}

export function dropRemote(server, repoId) {
  return admin(server, repoId, { method: 'DELETE' });
}

export async function queryRemote(server, name, args) {
  const token = process.env.GRAPHCODE_READ_TOKEN ?? process.env.GRAPHCODE_PUBLISH_TOKEN;
  const client = new Client({ name: 'graphcode-cli', version: VERSION });
  await client.connect(new StreamableHTTPClientTransport(endpoint(server, 'mcp'), { requestInit: { headers: auth(token) } }));
  try {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content.map((c) => c.text).join('\n');
    if (result.isError) throw new Error(text);
    return text;
  } finally {
    await client.close();
  }
}
