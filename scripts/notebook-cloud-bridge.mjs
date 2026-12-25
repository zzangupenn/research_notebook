#!/usr/bin/env node
// The tunnel can invoke only the existing MCP editor endpoint. Its upstream
// address and credential come from this host, never from a cloud request.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(process.env.NOTEBOOK_ROOT || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const port = Number(process.env.NOTEBOOK_PORT || 4177);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Choose a valid local notebook port.');
process.env.NOTEBOOK_URL = `http://127.0.0.1:${port}/mcp`;
process.env.NOTEBOOK_TOKEN_FILE = path.join(root, '.state', 'assistant.key');
for (const name of ['NOTEBOOK_TOKEN', 'NOTEBOOK_TAILSCALE_BIN', 'NOTEBOOK_TAILSCALE_SOCKET']) delete process.env[name];
await import('./notebook-bridge.mjs');
