import { describe, expect, test } from 'bun:test';
import { createServer } from 'node:net';
import { detectRestrictedRunnerSupport, type RestrictedRunner } from '../src/restricted-runner';
import { spawnManagedRestrictedProcess } from '../src/restricted-runner/process-tree';
import { WorkspaceBrowserService } from '../src/services/browser';
import { WorkspaceProcessService } from '../src/services/process';

describe('workspace browser endpoint service', () => {
  test('returns a pinned untrusted loopback endpoint and rejects cross-host navigation', async () => {
    const service = new WorkspaceBrowserService({ async assertOwnsLoopbackEndpoint() {} });
    await expect(service.describe('http://localhost:4173/app', 'provider-1')).resolves.toMatchObject({
      endpoint: { url: 'http://127.0.0.1:4173/app', origin: 'http://127.0.0.1:4173', port: 4173 },
      provenance: { source: 'browser', trust: 'untrusted' },
    });
    expect(() => service.navigate('http://127.0.0.1:4173/app', 'http://127.0.0.1:4174/')).toThrow(/bound endpoint/i);
  });

  test('allows only listeners owned by the requested restricted process tree', async () => {
    if (process.platform !== 'darwin') return;
    if (!(await detectRestrictedRunnerSupport()).available) return;
    const runner: RestrictedRunner = {
      support: { platform: 'darwin', architecture: process.arch, isolation: 'seatbelt', available: true },
      async run() { return { success: true, exitCode: 0 }; },
      async start() {
        return spawnManagedRestrictedProcess({
          executable: process.execPath,
          args: ['-e', 'const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch(){return new Response("owned")}});console.log(`LISTEN:${server.port}`);await new Promise(()=>{})'],
          options: { stdio: ['pipe', 'pipe', 'pipe'] },
          timeoutMs: 10_000,
          maxOutputBytes: 64 * 1024,
        });
      },
      close() {},
    };
    const processes = new WorkspaceProcessService(runner);
    const browser = new WorkspaceBrowserService(processes);
    const started = await processes.start({
      processId: 'owned-process', commandId: 'owned-start', command: 'dev', timeoutMs: 10_000,
    });
    const port = await waitForListenerPort(processes, started.processId);
    await expect(browser.describe(`http://127.0.0.1:${port}/`, started.processId)).resolves.toMatchObject({
      endpoint: { port },
    });

    const unrelated = createServer();
    await new Promise<void>((resolve) => unrelated.listen(0, '127.0.0.1', resolve));
    try {
      const address = unrelated.address();
      if (!address || typeof address === 'string') throw new Error('missing unrelated listener address');
      await expect(browser.describe(`http://127.0.0.1:${address.port}/`, started.processId)).rejects.toThrow(/process tree|owned/i);
    } finally {
      unrelated.close();
      await processes.close(new Error('test complete'));
    }
  }, 15_000);
});

async function waitForListenerPort(processes: WorkspaceProcessService, processId: string): Promise<number> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const snapshot = await processes.read(processId, { after: 0, limit: 20 });
    const match = snapshot.chunks.map((chunk) => chunk.text).join('').match(/LISTEN:(\d+)/);
    if (match?.[1]) return Number(match[1]);
    await Bun.sleep(20);
  }
  throw new Error('owned listener did not start');
}
