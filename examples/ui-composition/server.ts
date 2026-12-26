import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryPluginSecretsBackend, createMemoryPluginRuntimeDomain } from '@nerax-ai/plugin';
import { ProjectDomain, ProductDomainService, MemoryProductDomainRepository } from '@cortx-ai/runtime';
import { createServerRuntime, authorizeWebExtensionAssets } from '@cortx-ai/server';
import { createOpsComposition, OPS_ID, opsContributions, opsWebItems } from './ops.js';
import { controlledLanguage } from './language.js';

export async function startOpsServer() {
  const root = await mkdtemp(join(tmpdir(), 'ops-server-'));
  const assets = join(import.meta.dir, 'dist');
  const ops = createOpsComposition();
  const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({ runtimeDomainId: 'ops-web', root: join(root, 'domain'), secretsBackend: new MemoryPluginSecretsBackend('ops-web') }) });
  await project.register(ops.plugin);
  const grant = await authorizeWebExtensionAssets(project, `${OPS_ID}/web`, { root: assets, files: [
    { id: 'main', file: 'web.js', mediaType: 'text/javascript' }, { id: 'theme', file: 'theme.css', mediaType: 'text/css' }, { id: 'font', file: 'ops-mono.woff2', mediaType: 'font/woff2' },
  ] });
  // Admit a second trusted author normally, then keep the collision probe disabled.
  await project.register({ manifest: { manifestVersion: 1, id: 'ops-conflict', name: 'Conflict probe', version: '1', runtime: { main: 'inline' }, contributes: { 'web.extension': [{ id: 'web', executable: true }] } },
    setup(ctx) { ctx.bind({ type: 'web.extension', id: 'web', factory: () => ({ entry: 'main', items: structuredClone(opsWebItems) }) }); } });
  const conflictGrant = await authorizeWebExtensionAssets(project, 'ops-conflict/web', { root: assets, files: grant.files });
  const disabled = await project.registry.disable('ops-conflict');
  if (!disabled.accepted || (await disabled.operation.wait()).status !== 'succeeded') throw new Error('Cannot initialize conflict probe');
  const handle = createServerRuntime({ apiKey: 'ops-example-only', projectDomain: project,
    productDomainService: new ProductDomainService(new MemoryProductDomainRepository(), { allowedWorkspaceRoots: [root] }),
    language: controlledLanguage as unknown as Parameters<typeof createServerRuntime>[0]['language'], model: 'controlled', contributions: opsContributions,
    toolMode: 'none', workspaceProviderRequired: false, automationSchedulerIntervalMs: false, capabilities: { skills: false, subAgents: false, approval: false },
    defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], webExtensionAssets: [grant, conflictGrant],
  });
  const response = await handle.app.request('/projects', { method: 'POST', headers: { Authorization: 'Bearer ops-example-only', 'Content-Type': 'application/json' }, body: JSON.stringify({ commandId: 'ops-example-project', title: 'Ops sample', workspacePath: root }) }, { remoteAddress: '127.0.0.1' });
  const created = await response.json() as { project: { projectId: string } };
  if (!response.ok || !created.project) throw new Error('Example project creation failed');
  const page = await readFile(join(assets, 'page.js'));
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 255, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/favicon.ico') return new Response(null, { status: 204 });
    if (path === '/') return new Response(`<!doctype html><html lang="en"><head><title>Cortx external operations example</title><style>body{font:15px system-ui;margin:24px;background:#f6f7f9;color:#20242c}main{max-width:1000px;margin:auto}button,select,a{margin:5px;padding:8px}pre{white-space:pre-wrap}section{margin:12px 0}</style></head><body data-project="${created.project.projectId}"><div id="root"></div><script type="module" src="/page.js"></script></body></html>`, { headers: {
      'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'none'; script-src 'self' blob:; style-src 'self' blob: 'unsafe-inline'; font-src blob:; connect-src 'self'; img-src 'self' blob:",
    } });
    if (path === '/page.js') return new Response(page, { headers: { 'Content-Type': 'text/javascript' } });
    if (path.startsWith('/example/')) {
      if (request.headers.get('Authorization') !== 'Bearer ops-example-only') return new Response(null, { status: 401 });
      if (path === '/example/status') return Response.json({ ...ops.snapshot(), sessions: handle.runtime.listSessions(), extensions: await project.registry.snapshot() });
      if (path === '/example/conflict' && request.method === 'POST') {
        const conflict = (await project.registry.snapshot()).plugins['ops-conflict']?.state === 'active';
        const result = await project.registry[conflict ? 'disable' : 'enable']('ops-conflict');
        if (!result.accepted || (await result.operation.wait()).status !== 'succeeded') return new Response(null, { status: 409 });
        return Response.json({ conflict: !conflict });
      }
      return new Response(null, { status: 404 });
    }
    return handle.app.fetch(request, { remoteAddress: '127.0.0.1' });
  } });
  return { url: `http://127.0.0.1:${server.port}`, projectId: created.project.projectId, ops,
    async close() { server.stop(true); try { await handle.close(); } finally { await project.close(); await rm(root, { recursive: true, force: true }); } },
  };
}
if (import.meta.main) {
  const server = await startOpsServer();
  console.log(`OPS_BROWSER=${server.url}`);
  const stop = () => { void server.close().then(() => process.exit(0)); };
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
}
