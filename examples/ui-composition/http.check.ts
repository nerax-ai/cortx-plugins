import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { CortxApiClient, SessionController } from '@cortx-ai/client';
import type { UiDirectory } from '@cortx-ai/sdk/ui';
import { startOpsServer } from './server.js';
import { manageExtension } from './management.js';

async function until(predicate: () => boolean | Promise<boolean>) {
  const end = Date.now() + 3000;
  while (!await predicate() && Date.now() < end) await Bun.sleep(10);
  expect(await predicate()).toBe(true);
}
test('real HTTP consumes packed Server, exact CSS/font/ESM assets and finite interaction; revoked generations fail', async () => {
  const server = await startOpsServer();
  const headers = { Authorization: 'Bearer ops-example-only', 'Content-Type': 'application/json' };
  const request = (path: string, init: RequestInit = {}) => fetch(`${server.url}${path}`, { ...init, headers });
  const action = async (type: 'plugin.configure' | 'plugin.enable' | 'plugin.disable' | 'plugin.uninstall', more: { configuration?: { target: string; paused: boolean } } = {}) => {
    const result = await manageExtension(api.connection, type === 'plugin.configure' ? { type, pluginId: 'ops-diagnostic', configuration: more.configuration! } : { type, pluginId: 'ops-diagnostic' });
    expect(result.status).toBe('succeeded');
  };
  const commands: unknown[] = [];
  const recordingFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await fetch(input, init);
    if (init?.method === 'POST' && String(input).includes('/sessions/')) commands.push({ path: new URL(String(input)).pathname, body: init.body, status: response.status, response: await response.clone().json() });
    return response;
  }) as typeof fetch;
  const api = new CortxApiClient('ops-example-only', server.url, recordingFetch);
  const client = new SessionController({ api, apiKey: 'ops-example-only', baseUrl: server.url, createInitialSession: false, activateInitialSession: false });
  try {
    const page = await fetch(server.url);
    expect(page.headers.get('Content-Security-Policy')).toContain("script-src 'self' blob:");
    expect(page.headers.get('Content-Security-Policy')).not.toContain('unsafe-eval');
    const directory = await (await request(`/projects/${server.projectId}/ui`)).json() as UiDirectory;
    const descriptor = directory.extensions.find(item => item.owner === 'ops-diagnostic')!;
    expect(descriptor.items.map(item => item.kind).sort()).toEqual(['message', 'panel', 'settings', 'tool']);
    const paths = descriptor.assets.map(asset => asset.path);
    for (const asset of descriptor.assets) {
      expect(asset.path).not.toContain('ops-example-only');
      expect((await fetch(`${server.url}${asset.path}`)).status).toBe(401);
      const response = await request(asset.path);
      expect(response.headers.get('Content-Type')?.split(';')[0]).toBe(asset.mediaType);
      const bytes = Buffer.from(await response.arrayBuffer());
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(asset.sha256);
      if (asset.id === 'font') expect(bytes.subarray(0, 4).toString()).toBe('wOF2');
      if (asset.id === 'main') expect(bytes.byteLength).toBeGreaterThan(1000);
    }
    await client.start();
    await client.createSession({ toolMode: 'none' });
    await client.send('diagnose');
    await until(() => Boolean(client.getSnapshot().agent.pendingRequests?.length));
    const pending = client.getSnapshot().agent.pendingRequests![0];
    expect(pending.context.owner).toBe('ops-diagnostic/diagnose');
    await client.answerInteraction(pending.requestId, { status: 'answered', value: true });
    await until(async () => !(await api.getSession(client.getSnapshot().activeSessionId!)).isRunning && server.ops.snapshot().reports.length === 1 && client.getSnapshot().agent.status === 'idle');
    expect(server.ops.snapshot().reports[0]?.mode).toBe('details');
    await action('plugin.configure', { configuration: { target: 'staging', paused: true } });
    await client.send('diagnose while paused');
    try { await until(async () => !(await api.getSession(client.getSnapshot().activeSessionId!)).isRunning && server.ops.snapshot().lifecycleCalls === 2 && client.getSnapshot().agent.status === 'idle'); }
    catch (error) { console.error('Paused run evidence', server.ops.snapshot(), client.getSnapshot().agent); throw error; }
    expect(server.ops.snapshot().reports).toHaveLength(1);
    expect(client.getSnapshot().agent.activity.some(item => item.kind === 'tool' && item.entry.isError)).toBe(true);
    await action('plugin.configure', { configuration: { target: 'staging', paused: false } });
    await client.send('wait then disable');
    try { await until(() => Boolean(client.getSnapshot().agent.pendingRequests?.length)); }
    catch (error) {
      const evidence = { commands, business: server.ops.snapshot(), session: await api.getSession(client.getSnapshot().activeSessionId!), history: await api.getEventHistory(client.getSnapshot().activeSessionId!) };
      await writeFile('http-failure.json', JSON.stringify(evidence, null, 2));
      console.error('Restarted run evidence written to http-failure.json'); throw error;
    }
    await action('plugin.disable');
    await until(() => client.getSnapshot().agent.status === 'idle');
    expect(server.ops.snapshot().interactions.at(-1)).toEqual({ status: 'aborted' });
    for (const path of paths) expect((await request(path)).ok).toBe(false);
    expect((await (await request(`/projects/${server.projectId}/ui`)).json()).extensions).toEqual([]);
    await action('plugin.enable');
    const next = await (await request(`/projects/${server.projectId}/ui`)).json() as UiDirectory;
    expect(next.extensions[0]!.generation).toBeGreaterThan(descriptor.generation);
    await request('/example/conflict', { method: 'POST' });
    const conflict = await (await request(`/projects/${server.projectId}/ui`)).json() as UiDirectory;
    expect(conflict.extensions.flatMap(item => item.items).some(item => item.kind === 'tool')).toBe(false);
    expect(conflict.diagnostics.length).toBeGreaterThan(0);
    await request('/example/conflict', { method: 'POST' });
    await action('plugin.uninstall');
    expect(server.ops.snapshot().cleanups).toBe(server.ops.snapshot().activations);
  } finally { client.close(); await server.close(); }
});
