import { test, expect } from 'bun:test';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startGateway } from './gateway';
import { Store } from './store';

test('gateway authenticates and confines project and inbox reads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pod-gateway-'));
  const previous = process.env.POD_DB;
  process.env.POD_DB = join(dir, 'pod.sqlite');
  const config = join(dir, 'config.json');
  const alpha = 'a'.repeat(32), beta = 'b'.repeat(32), atlas = 'c'.repeat(32);
  writeFileSync(config, JSON.stringify({ principals: [
    { id: 'alpha', token: alpha, role: 'project', projects: ['alpha'] },
    { id: 'beta', token: beta, role: 'project', projects: ['beta'] },
    { id: 'atlas', token: atlas, role: 'atlas', projects: ['alpha'] },
  ] }), { mode: 0o600 });
  const store = new Store();
  const manifest = JSON.stringify({ spec: { policies: { allowCrossProjectAccess: true } } });
  store.register({ id: 'alpha', name: 'Alpha', manifest, state: 'draft' });
  store.register({ id: 'beta', name: 'Beta', manifest, state: 'draft' });
  store.send('alpha', 'beta', 'subject', 'body');
  store.close();
  const server = startGateway(config);
  try {
    const get = (path: string, token?: string) => fetch(`http://127.0.0.1:${server.port}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    expect((await get('/v1/health')).status).toBe(200);
    const rpc = (token: string, method: string, params: object = {}, extra: Record<string, string> = {}) => fetch(`http://127.0.0.1:${server.port}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-03-26', ...extra }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    expect((await rpc(alpha, 'tools/list', {}, { Origin: 'http://evil.example' })).status).toBe(403);
    expect((await rpc('x'.repeat(32), 'tools/list')).status).toBe(401);
    const listed = await (await rpc(alpha, 'tools/list')).json();
    expect(listed.result.tools.map((tool: {name: string}) => tool.name)).toContain('pod_list_projects');
    expect(listed.result.tools.map((tool: {name: string}) => tool.name)).toContain('fleet_list_projects');
    const legacy = await (await rpc(alpha, 'tools/call', { name: 'fleet_list_projects', arguments: {} })).json();
    expect(JSON.parse(legacy.result.content[0].text)).toHaveLength(1);
    const scoped = await (await rpc(alpha, 'tools/call', { name: 'pod_get_project', arguments: { id: 'beta' } })).json();
    expect(scoped.result.isError).toBe(true);
    const inbox = await (await rpc(beta, 'tools/call', { name: 'pod_get_inbox', arguments: {} })).json();
    expect(JSON.parse(inbox.result.content[0].text).length).toBe(1);
    const atlasTools = await (await rpc(atlas, 'tools/list')).json();
    expect(atlasTools.result.tools.map((tool: {name: string}) => tool.name)).not.toContain('pod_send_message');

    expect((await get('/v1/projects')).status).toBe(401);
    expect((await get('/v1/projects', 'x'.repeat(32))).status).toBe(401);
    expect(await (await get('/v1/projects', alpha)).json()).toEqual([{ id: 'alpha', name: 'Alpha', state: 'draft' }]);
    expect((await get('/v1/projects/beta', alpha)).status).toBe(403);
    expect((await get('/v1/agents/beta/inbox', alpha)).status).toBe(403);
    expect((await get('/v1/agents/alpha/inbox', atlas)).status).toBe(403);
    expect(await (await get('/v1/agents/alpha/inbox', alpha)).json()).toEqual([]);
    expect((await (await get('/v1/agents/beta/inbox', beta)).json()).length).toBe(1);
    expect((await fetch(`http://127.0.0.1:${server.port}/v1/projects`, { method: 'POST', headers: { Authorization: `Bearer ${alpha}` } })).status).toBe(404);
    const post = (path: string, token: string, body?: unknown) => fetch(`http://127.0.0.1:${server.port}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    expect((await post('/v1/messages', alpha, { from: 'beta', to: 'alpha', subject: 'x', body: 'x' })).status).toBe(400);
    expect((await post('/v1/messages', atlas, { to: 'beta', subject: 'x', body: 'x' })).status).toBe(403);
    const created = await post('/v1/messages', alpha, { to: 'beta', subject: 'new', body: 'hello' });
    expect(created.status).toBe(201);
    const message = await created.json();
    expect((await post(`/v1/messages/${message.id}/ack`, alpha)).status).toBe(404);
    expect((await post(`/v1/messages/${message.id}/ack`, beta)).status).toBe(200);
    expect((await (await get('/v1/agents/beta/inbox', beta)).json()).length).toBe(1);
  } finally {
    server.stop(true);
    if (previous === undefined) delete process.env.POD_DB; else process.env.POD_DB = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gateway refuses unsafe and ambiguous principal configuration', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pod-config-'));
  const path = join(dir, 'config.json');
  try {
    writeFileSync(path, JSON.stringify({ principals: [{ id: 'alpha', role: 'project', projects: ['beta'], token: 'a'.repeat(32) }] }), { mode: 0o600 });
    expect(() => startGateway(path)).toThrow();
    chmodSync(path, 0o644);
    expect(() => startGateway(path)).toThrow('owner-only');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
