/**
 * ID inputs and request paths.
 *
 * Every tool that takes an order, proxy, rental or session ID must send its
 * request to that tool's own route and nowhere else. These tests run both
 * transports against a loopback listener and look at the raw request line the
 * listener receives. Nothing here talks to the live API.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { VirtualSMSClient } from '../client.js';
import { handleWaitForSms } from '../tools.js';

const ID = '3f2b8c1e-9d47-4a6b-8e21-5c0f7a9b1d34';
const OTHER = '7a1d0e52-4c3b-4f8e-9b60-2e8d6f1c5a90';
const KEY = 'test-key';

// ─── Loopback backend ────────────────────────────────────────────────────────

let hits: string[] = [];
let backend: http.Server;
let backendUrl: string;
let tempDir: string;
let stdioEntry: string;

beforeAll(async () => {
  backend = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      success: true,
      status: 'waiting',
      phone_number: '+447700900123',
      messages: [{ content: 'Your code is 123456' }],
      viewer_url: 'https://example.test/viewer',
    }));
  });
  await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
  backendUrl = `http://127.0.0.1:${(backend.address() as AddressInfo).port}`;

  // The stdio server starts on import, so it needs its own process. Bundle the
  // current source rather than depending on a previous `npm run build`.
  tempDir = mkdtempSync(join(tmpdir(), 'virtualsms-mcp-test-'));
  copyFileSync('package.json', join(tempDir, 'package.json'));
  stdioEntry = join(tempDir, 'out', 'index.js');
  await build({
    entryPoints: ['src/index.ts'],
    outfile: stdioEntry,
    bundle: true,
    platform: 'node',
    format: 'esm',
    logLevel: 'error',
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  });
});

afterAll(async () => {
  backend.closeAllConnections();
  await new Promise((resolve) => backend.close(resolve));
  rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
  hits = [];
});

// ─── Tools that take an ID ───────────────────────────────────────────────────

interface IdTool {
  tool: string;
  args: (id: string) => Record<string, unknown>;
  route: string;
  gate?: 'sessions' | 'release';
}

const ID_TOOLS: IdTool[] = [
  { tool: 'get_sms', args: (id) => ({ order_id: id }), route: `GET /api/v1/customer/order/${ID}` },
  { tool: 'get_order', args: (id) => ({ order_id: id }), route: `GET /api/v1/customer/order/${ID}` },
  { tool: 'wait_for_sms', args: (id) => ({ order_id: id, timeout_seconds: 5 }), route: `GET /api/v1/customer/order/${ID}` },
  { tool: 'cancel_order', args: (id) => ({ order_id: id }), route: `POST /api/v1/customer/cancel/${ID}` },
  { tool: 'swap_number', args: (id) => ({ order_id: id }), route: `POST /api/v1/customer/swap/${ID}` },
  { tool: 'swap_number', args: (id) => ({ order_id: id, accept_standard: true, standard_price: 1 }), route: `POST /api/v1/customer/swap/${ID}` },
  { tool: 'retry_order', args: (id) => ({ order_id: id }), route: `POST /api/v1/orders/${ID}/retry` },
  { tool: 'rotate_proxy', args: (id) => ({ proxy_id: id }), route: `POST /api/v1/proxies/${ID}/rotate` },
  { tool: 'get_proxy_usage', args: (id) => ({ proxy_id: id }), route: `GET /api/v1/proxies/${ID}/usage` },
  { tool: 'get_proxy_usage_history', args: (id) => ({ proxy_id: id, range: '7d' }), route: `GET /api/v1/proxies/${ID}/usage-history?range=7d` },
  { tool: 'set_proxy_targeting', args: (id) => ({ proxy_id: id, country_code: 'us' }), route: `POST /api/v1/proxies/${ID}/targeting` },
  { tool: 'test_proxy', args: (id) => ({ proxy_id: id, country: 'us' }), route: `POST /api/v1/proxies/${ID}/test` },
  { tool: 'generate_proxy_endpoint', args: (id) => ({ proxy_id: id, country_code: 'us' }), route: 'GET /api/v1/proxies' },
  { tool: 'get_rental', args: (id) => ({ rental_id: id }), route: 'GET /api/v1/rentals?status=all' },
  { tool: 'extend_rental', args: (id) => ({ rental_id: id, duration_hours: 24 }), route: `POST /api/v1/rentals/${ID}/extend` },
  { tool: 'cancel_rental', args: (id) => ({ rental_id: id }), route: `POST /api/v1/rentals/${ID}/cancel` },
  { tool: 'release_rental', args: (id) => ({ rental_id: id }), route: `POST /api/v1/rentals/${ID}/release`, gate: 'release' },
  { tool: 'stop_session', args: (id) => ({ session_id: id }), route: `POST /api/v1/browser-sessions/${ID}/stop`, gate: 'sessions' },
  { tool: 'navigate_session', args: (id) => ({ session_id: id, url: 'https://example.test/' }), route: `POST /api/v1/browser-sessions/${ID}/navigate`, gate: 'sessions' },
  { tool: 'session_viewer', args: (id) => ({ session_id: id }), route: `GET /api/v1/browser-sessions/${ID}`, gate: 'sessions' },
];

const MALFORMED_IDS = [
  '',
  '.',
  '..',
  `../../rentals/${OTHER}/release`,
  `../../browser-sessions/${OTHER}/stop`,
  `../rentals/${OTHER}/release?`,
  `../browser-sessions/${OTHER}/stop#`,
  `..\\..\\rentals\\${OTHER}\\release`,
  `%2e%2e/%2e%2e/rentals/${OTHER}/release`,
  `..%2f..%2frentals%2f${OTHER}%2frelease`,
  `${ID}/../${OTHER}`,
  `${ID}/release`,
  `${ID}?x=1`,
  `${ID}#x`,
  `${ID}\n`,
  ` ${ID}`,
  'not-an-id',
];

// ─── Transports ──────────────────────────────────────────────────────────────

type Open = (env: Record<string, string>) => Promise<{ client: Client; close: () => Promise<void> }>;

const openStdio: Open = async (env) => {
  const client = new Client({ name: 'id-paths-test', version: '0.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [stdioEntry],
    env: { ...env, VIRTUALSMS_API_KEY: KEY },
    stderr: 'ignore',
  }));
  return { client, close: () => client.close() };
};

const openHttp: Open = async (env) => {
  // Settings are read when the module loads, so load a fresh copy per case.
  vi.resetModules();
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const { httpServer } = await import('../http-server.js');
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const port = (httpServer.address() as AddressInfo).port;
  const client = new Client({ name: 'id-paths-test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { 'x-api-key': KEY } },
  }));
  return {
    client,
    close: async () => {
      await client.close();
      httpServer.closeAllConnections();
      await new Promise((resolve) => httpServer.close(resolve));
      vi.unstubAllEnvs();
    },
  };
};

const TRANSPORTS: Array<[string, Open]> = [['stdio', openStdio], ['http', openHttp]];
const FLAGS: Array<[string, boolean]> = [['off', false], ['on', true]];

describe.each(TRANSPORTS)('%s transport', (_transport, open) => {
  describe.each(FLAGS)('optional tools %s', (_label, enabled) => {
    let session: Awaited<ReturnType<Open>>;

    beforeAll(async () => {
      session = await open({
        VIRTUALSMS_BASE_URL: backendUrl,
        VIRTUALSMS_ENABLE_SESSIONS: enabled ? '1' : '0',
        VIRTUALSMS_ENABLE_RELEASE: enabled ? '1' : '0',
        VIRTUALSMS_RATE_LIMIT_CAPACITY: '100000',
        VIRTUALSMS_SANDBOX: '0',
      });
    }, 30000);

    afterAll(async () => {
      await session?.close();
    });

    const call = async (tool: string, args: Record<string, unknown>): Promise<string> => {
      try {
        const res = await session.client.callTool({ name: `virtualsms_${tool}`, arguments: args });
        return res.isError ? 'tool-error' : 'ok';
      } catch (err) {
        return (err as Error).message;
      }
    };

    it.each(ID_TOOLS)('$tool sends a valid ID to its own route', async ({ tool, args, route, gate }) => {
      const outcome = await call(tool, args(ID));
      if (gate && !enabled) {
        expect(outcome).toContain('Unknown tool');
        expect(hits).toEqual([]);
      } else {
        expect(outcome).not.toContain('Invalid parameters');
        expect(hits).toContain(route);
      }
    });

    it.each(ID_TOOLS)('$tool refuses a malformed ID without sending a request', async ({ tool, args, gate }) => {
      const sent: Record<string, string[]> = {};
      for (const id of MALFORMED_IDS) {
        hits = [];
        const outcome = await call(tool, args(id));
        if (hits.length > 0) sent[id] = hits;
        else expect(outcome).toContain(gate && !enabled ? 'Unknown tool' : 'Invalid parameters');
      }
      expect(sent).toEqual({});
    });
  });
});

// ─── Client ──────────────────────────────────────────────────────────────────
// The client checks paths itself too: cancel_all_orders, for one, uses IDs that
// never pass through a tool input schema.

const CLIENT_CALLS: Array<[string, (c: VirtualSMSClient, id: string) => Promise<unknown>, string]> = [
  ['getOrder', (c, id) => c.getOrder(id), '/api/v1/customer/order/*'],
  ['swapNumber', (c, id) => c.swapNumber(id), '/api/v1/customer/swap/*'],
  ['swapNumber with options', (c, id) => c.swapNumber(id, { accept_standard: true }), '/api/v1/customer/swap/*'],
  ['cancelOrder', (c, id) => c.cancelOrder(id), '/api/v1/customer/cancel/*'],
  ['retryOrder', (c, id) => c.retryOrder(id), '/api/v1/orders/*/retry'],
  ['rotateProxy', (c, id) => c.rotateProxy(id), '/api/v1/proxies/*/rotate'],
  ['getProxyUsage', (c, id) => c.getProxyUsage(id), '/api/v1/proxies/*/usage'],
  ['stopBrowserSession', (c, id) => c.stopBrowserSession(id), '/api/v1/browser-sessions/*/stop'],
  ['cancelRental', (c, id) => c.cancelRental(id), '/api/v1/rentals/*/cancel'],
  ['releaseRental', (c, id) => c.releaseRental(id), '/api/v1/rentals/*/release'],
];

describe('client request paths', () => {
  it.each(CLIENT_CALLS)('%s keeps any ID inside one path segment', async (_name, run, route) => {
    const client = new VirtualSMSClient(backendUrl, KEY);
    for (const id of MALFORMED_IDS) {
      hits = [];
      const refused = await run(client, id).then(() => false, () => true);
      if (id === '' || id === '.' || id === '..') {
        expect({ id, refused, hits }).toEqual({ id, refused: true, hits: [] });
      } else {
        const paths = hits.map((h) => h.split(' ')[1]);
        expect({ id, paths }).toEqual({ id, paths: [route.replace('*', encodeURIComponent(id))] });
      }
    }
  });

  it('sends nothing when the final URL is not the intended route', async () => {
    const client = new VirtualSMSClient(backendUrl, KEY);
    const { http: raw } = client as unknown as { http: { post: (path: string) => Promise<unknown> } };
    await expect(raw.post(`/api/v1/customer/cancel/../../rentals/${OTHER}/release`)).rejects.toThrow('intended API route');
    expect(hits).toEqual([]);
  });

  it('keeps a path prefix on the base URL', async () => {
    const client = new VirtualSMSClient(`${backendUrl}/prefix`, KEY);
    await client.cancelOrder(ID);
    expect(hits).toEqual([`POST /prefix/api/v1/customer/cancel/${ID}`]);
  });
});

describe('order WebSocket URL', () => {
  let wss: WebSocketServer | undefined;
  afterEach(() => {
    wss?.close();
  });

  it('keeps any ID inside the order_id parameter', async () => {
    const id = `${ID}&api_key=other#/../x`;
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => wss!.once('listening', resolve));
    const seen: string[] = [];
    wss.on('connection', (socket, req) => {
      seen.push(req.url ?? '');
      socket.send(JSON.stringify({ type: 'sms', code: '123456', full_text: 'code 123456' }));
    });
    const fake = {
      getApiKey: () => KEY,
      getBaseUrl: () => `http://127.0.0.1:${(wss!.address() as AddressInfo).port}`,
      getOrder: async () => ({ order_id: id, phone_number: '+447700900123', status: 'waiting' }),
    } as unknown as VirtualSMSClient;
    await handleWaitForSms(fake, { order_id: id, timeout_seconds: 5 });
    const url = new URL(seen[0], 'http://127.0.0.1');
    expect(url.pathname).toBe('/ws/orders');
    expect([...url.searchParams]).toEqual([['order_id', id], ['api_key', KEY]]);
  });
});
