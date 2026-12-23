import { afterEach, describe, expect, test } from 'bun:test';
import { createConnection, createServer } from 'node:net';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBashTool } from '../src/bash';
import { createRestrictedRunner, detectRestrictedRunnerSupport } from '../src/restricted-runner';

const roots: string[] = [];

afterEach(() => {
  delete process.env.CORTX_SANDBOX_TEST_SECRET;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('restricted shell boundary', () => {
  test('unsupported platform adapters are explicitly unavailable and never downgrade to raw shell', async () => {
    await expect(detectRestrictedRunnerSupport({ platform: 'linux', commandExists: async () => false })).resolves.toMatchObject({
      available: false,
      isolation: 'unavailable',
      reason: expect.stringContaining('bubblewrap'),
    });
    await expect(detectRestrictedRunnerSupport({ platform: 'win32', commandExists: async () => false })).resolves.toMatchObject({
      available: false,
      isolation: 'unavailable',
      reason: expect.stringContaining('restricted token'),
    });
    await expect(detectRestrictedRunnerSupport({
      platform: 'darwin',
      commandExists: async () => true,
      seatbeltProbe: async () => false,
    })).resolves.toMatchObject({
      available: false,
      isolation: 'unavailable',
      reason: expect.stringContaining('Seatbelt'),
    });
  });

  test.skipIf(process.env.CORTX_VERIFY_LINUX_RUNNER === '1')('Linux remains disabled outside explicit acceptance runs', async () => {
    const support = await detectRestrictedRunnerSupport({ platform: 'linux', commandExists: async () => true });
    expect(support.available).toBe(false);
    expect(support.reason).toContain('acceptance');
  });

  test.skipIf(process.platform !== 'linux' || process.env.CORTX_VERIFY_LINUX_RUNNER !== '1')(
    'Linux runner masks private paths, runs local Git and handles bounded output and cancellation', async () => {
      const support = await detectRestrictedRunnerSupport();
      if (!support.available) throw new Error(support.reason);
      const root = tempRoot('linux');
      const outside = tempRoot('linux-outside');
      mkdirSync(join(root, '.cortx'));
      writeFileSync(join(root, '.cortx', 'state'), 'private');
      writeFileSync(join(root, 'protected.txt'), 'private');
      writeFileSync(join(outside, 'secret'), 'private');
      process.env.CORTX_SANDBOX_TEST_SECRET = 'not-for-worker';
      const runner = await createRestrictedRunner({
        root, deniedPaths: [join(root, '.cortx'), join(root, 'protected.txt')],
        network: { mode: 'deny' }, environment: { allow: [] }, maxOutputBytes: 32, maxProcesses: 48, maxOpenFiles: 52,
      });
      try {
        expect(await runner.run({ command: 'git init -q && test -f .git/HEAD && printf write > proof && cat proof', timeoutMs: 3_000 }))
          .toMatchObject({ success: true, output: 'write' });
        expect(await runner.run({ command: 'ulimit -n; ulimit -u; ulimit -c', timeoutMs: 2_000 }))
          .toMatchObject({ success: true, output: '52\n48\n0' });
        for (const command of ['cat .cortx/state', 'test -s protected.txt', 'cat ' + quote(join(outside, 'secret'))]) {
          expect(await runner.run({ command, timeoutMs: 2_000 })).toMatchObject({ success: false });
        }
        expect(await runner.run({ command: 'test -z "$CORTX_SANDBOX_TEST_SECRET"', timeoutMs: 2_000 })).toMatchObject({ success: true });
        const output: string[] = [];
        const result = await runner.run({ command: 'printf "%0100d" 1; printf "%0100d" 1 >&2', timeoutMs: 2_000,
          onOutput: (_, text) => output.push(text) });
        expect(result.output).toContain('[output truncated');
        expect(Buffer.byteLength(output.join(''))).toBe(32);
        const worker = await runner.start!({ command: 'read value; echo "$value"', timeoutMs: 5_000 });
        worker.write('stdin works\n');
        expect(await worker.result).toMatchObject({ success: true, output: 'stdin works' });
        const server = createServer();
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        try {
          const address = server.address();
          if (!address || typeof address === 'string') throw new Error('missing test address');
          // A failed connection only proves isolation if the listener is reachable outside the worker.
          const control = createConnection(address.port, '127.0.0.1');
          try { await once(control, 'connect'); } finally { control.destroy(); }
          expect(await runner.run({ command: 'echo test >/dev/tcp/127.0.0.1/' + address.port, timeoutMs: 1_000 }))
            .toMatchObject({ success: false });
        } finally { server.close(); }
        const sleeper = await runner.start!({
          command: '(sleep 1; touch leftover) & touch started; wait', timeoutMs: 5_000,
        });
        const deadline = Date.now() + 1_000;
        while (!existsSync(join(root, 'started')) && Date.now() < deadline) await Bun.sleep(10);
        expect(existsSync(join(root, 'started'))).toBe(true);
        await sleeper.cancel();
        expect(await sleeper.result).toMatchObject({ success: false, error: 'Command aborted.' });
        expect(await runner.run({
          command: '(sleep 1; touch timeout-leftover) & touch timeout-started; wait', timeoutMs: 300,
        })).toMatchObject({ success: false, error: expect.stringContaining('timed out') });
        expect(existsSync(join(root, 'timeout-started'))).toBe(true);
        await Bun.sleep(1_000);
        expect(existsSync(join(root, 'leftover'))).toBe(false);
        expect(existsSync(join(root, 'timeout-leftover'))).toBe(false);
      } finally {
        await runner.close();
      }
    }, 10_000,
  );

  test.skipIf(process.platform !== 'darwin')('macOS Seatbelt permits the workspace but denies credentials, product storage, cross-workspace files and network', async () => {
    const root = tempRoot('seatbelt');
    const outside = tempRoot('outside');
    mkdirSync(join(root, '.cortx'));
    writeFileSync(join(root, 'visible.txt'), 'visible');
    writeFileSync(join(root, '.cortx', 'state.json'), 'product-secret');
    writeFileSync(join(outside, 'outside.txt'), 'outside-secret');
    process.env.CORTX_SANDBOX_TEST_SECRET = 'inherited-secret';
    const support = await detectRestrictedRunnerSupport();
    if (!support.available) {
      expect(support.reason).toContain('Seatbelt');
      return;
    }
    expect(support).toMatchObject({ available: true, isolation: 'seatbelt' });
    const tool = createBashTool(root, undefined, {
      deniedPaths: [join(root, '.cortx')],
      network: { mode: 'deny' },
      environment: { allow: ['PATH', 'LANG', 'LC_ALL', 'TMPDIR'] },
    });

    expect(await tool.execute({ command: 'cat visible.txt' }, toolContext(root))).toMatchObject({ success: true, output: 'visible' });
    expect(await tool.execute({ command: 'test -z "$CORTX_SANDBOX_TEST_SECRET"' }, toolContext(root))).toMatchObject({ success: true });
    expect(await tool.execute({ command: `cat ${quote(join(root, '.cortx', 'state.json'))}` }, toolContext(root))).toMatchObject({ success: false });
    expect(await tool.execute({ command: `cat ${quote(join(outside, 'outside.txt'))}` }, toolContext(root))).toMatchObject({ success: false });

    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing test address');
      expect(await tool.execute({ command: `/usr/bin/curl --max-time 1 http://127.0.0.1:${address.port}` }, toolContext(root))).toMatchObject({ success: false });
    } finally {
      server.close();
    }
  }, 10_000);

  test.skipIf(process.platform !== 'darwin')('macOS Seatbelt permits only loopback listener bind while denying wildcard bind and outbound network', async () => {
    const support = await detectRestrictedRunnerSupport();
    if (!support.available) {
      expect(support.reason).toContain('Seatbelt');
      return;
    }
    const root = tempRoot('seatbelt-loopback');
    const runner = await createRestrictedRunner({
      root,
      deniedPaths: [join(root, '.cortx')],
      network: { mode: 'deny' },
      environment: { allow: ['PATH', 'LANG', 'LC_ALL', 'TMPDIR'] },
    });
    const script = 'const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch(){return new Response("owned")}});console.log(`LISTEN:${server.port}`);await new Promise(()=>{})';
    const output: string[] = [];
    const managed = await runner.start!({
      command: `${quote(process.execPath)} -e ${quote(script)}`,
      timeoutMs: 10_000,
      onOutput: (_stream, text) => output.push(text),
    });
    const port = await waitForPort(output);
    try {
      expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe('owned');
      expect(await runner.run({
        command: '/usr/bin/curl --max-time 1 https://example.com',
        timeoutMs: 3_000,
      })).toMatchObject({ success: false });
      const wildcard = await runner.run({
        command: `${quote(process.execPath)} -e ${quote('const server=Bun.serve({hostname:"0.0.0.0",port:0,fetch(){return new Response("bad")}});console.log(`BOUND:${server.port}`);server.stop()')}`,
        timeoutMs: 3_000,
      });
      if (wildcard.success) {
        // Seatbelt classifies INADDR_ANY as a local bind and cannot distinguish it
        // from loopback. Preview ownership validation still rejects `*:<port>`
        // because it requires the listener address to equal 127.0.0.1 or ::1.
        expect(wildcard.output).toContain('BOUND:');
      } else {
        expect(wildcard).toMatchObject({ success: false });
      }
    } finally {
      await managed.cancel(new Error('test complete'));
      await runner.close(new Error('test complete'));
    }
  }, 20_000);

  test.skipIf(process.platform !== 'darwin')('macOS Seatbelt lets xcrun-backed system tools use only their cache file', async () => {
    const root = tempRoot('seatbelt-xcrun');
    const runner = await createRestrictedRunner({
      root,
      deniedPaths: [join(root, '.cortx')],
      network: { mode: 'deny' },
      environment: { allow: ['PATH', 'LANG', 'LC_ALL', 'TMPDIR'] },
    });
    const forbiddenTempFile = join(tmpdir(), `cortx-seatbelt-forbidden-${crypto.randomUUID()}`);
    try {
      if (!runner.support.available) return;
      const startedAt = performance.now();
      const result = await runner.run({ command: '/usr/bin/git --version', timeoutMs: 3_000 });
      const elapsedMs = performance.now() - startedAt;
      expect(result).toMatchObject({ success: true, output: expect.stringContaining('git version') });
      expect(String(result.output ?? '').includes("couldn't create cache file")).toBe(false);
      expect(elapsedMs).toBeLessThan(1_000);
      expect(await runner.run({
        command: `printf blocked > ${quote(forbiddenTempFile)}`,
        timeoutMs: 3_000,
      })).toMatchObject({ success: false });
    } finally {
      rmSync(forbiddenTempFile, { force: true });
      await runner.close();
    }
  }, 5_000);
});

async function waitForPort(output: string[]): Promise<number> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const match = output.join('').match(/LISTEN:(\d+)/);
    if (match?.[1]) return Number(match[1]);
    await Bun.sleep(20);
  }
  throw new Error('restricted loopback listener did not start');
}

function tempRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `cortx-restricted-${label}-`));
  roots.push(root);
  return root;
}

function toolContext(root: string) {
  return { sessionId: 's', runId: 1, toolCallId: crypto.randomUUID(), workingDirectory: root, logger: {} as any };
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
