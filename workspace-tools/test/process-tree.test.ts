import { sample } from './locales/zh-CN';
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolContext } from '@cortx-ai/sdk';
import { checkShellAvailable, createBashTool } from '../src/bash';
import { spawnManagedRestrictedProcess } from '../src/restricted-runner/process-tree';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Bash process-tree lifecycle', () => {
  test('one byte budget bounds both captured and streamed stdout and stderr', async () => {
    const outputs: string[] = [];
    const child = await spawnManagedRestrictedProcess({
      executable: process.execPath,
      args: ['-e', "process.stdout.write('x'.repeat(256)); process.stderr.write('y'.repeat(256));"],
      options: { stdio: ['ignore', 'pipe', 'pipe'] },
      timeoutMs: 2_000,
      maxOutputBytes: 50,
      onOutput: (_stream, text) => outputs.push(text),
    });
    const result = await child.result;
    expect(result.success).toBe(true);
    expect(result.output).toContain('[output truncated');
    expect(Buffer.byteLength(outputs.join(''))).toBe(50);
  });

  test('does not emit a partial UTF-8 character at the byte limit', async () => {
    const outputs: string[] = [];
    const child = await spawnManagedRestrictedProcess({
      executable: process.execPath, args: ['-e', `process.stdout.write(${JSON.stringify(sample)});`],
      options: { stdio: ['ignore', 'pipe', 'pipe'] }, timeoutMs: 2_000, maxOutputBytes: 5,
      onOutput: (_, text) => outputs.push(text),
    });
    const result = await child.result;
    expect(outputs.join('')).toBe(sample[0]);
    expect(result.output).toBe(`${sample[0]}\n[output truncated at the restricted worker limit]`);
  });

  test('a pre-aborted ToolContext spawns no process', async () => {
    const root = tempRoot('pre-abort');
    const marker = join(root, 'spawned.txt');
    const controller = new AbortController();
    controller.abort(new Error('secret abort reason'));

    const result = await createBashTool(root).execute(
      { command: `printf spawned > ${shellQuote(marker)}` },
      toolContext(root, controller.signal),
    );

    expect(result.success).toBe(false);
    expect(result.error).toBe('Command aborted.');
    expect(existsSync(marker)).toBe(false);
  });

  test('ToolContext abort terminates the Bash parent and grandchild before resolving', async () => {
    if (process.platform === 'win32') return;
    if (!await checkShellAvailable()) return;
    const root = tempRoot('tool-abort');
    const pidFile = join(root, 'pids.txt');
    const controller = new AbortController();
    const tool = createBashTool(root);
    const startedAt = Date.now();
    const pending = tool.execute(
      {
        command: `sleep 30 & child=$!; printf '%s %s' "$$" "$child" > ${shellQuote(pidFile)}; wait`,
        timeout: 10,
      },
      toolContext(root, controller.signal),
    );
    await waitForFile(pidFile);
    const pids = readPids(pidFile);
    controller.abort(new Error('do not expose this reason'));

    const result = await pending;

    expect(result.success).toBe(false);
    expect(result.error).toBe('Command aborted.');
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    await expectProcessesGone(pids);
  }, 5_000);

  test('Host generation abort and timeout share the same process-tree cleanup path', async () => {
    if (process.platform === 'win32') return;
    if (!await checkShellAvailable()) return;
    const root = tempRoot('host-abort');
    const pidFile = join(root, 'pids.txt');
    const host = new AbortController();
    const tool = createBashTool(root, host.signal);
    const pending = tool.execute(
      {
        command: `sleep 30 & child=$!; printf '%s %s' "$$" "$child" > ${shellQuote(pidFile)}; wait`,
        timeout: 10,
      },
      toolContext(root),
    );
    await waitForFile(pidFile);
    const pids = readPids(pidFile);
    host.abort(new Error('plugin generation revoked'));

    const result = await pending;

    expect(result.success).toBe(false);
    expect(result.error).toBe('Command aborted.');
    await expectProcessesGone(pids);

    const timeoutPidFile = join(root, 'timeout-pids.txt');
    // Allow the sandbox to start and publish both PIDs even under CI load.
    const timeoutSeconds = 0.5;
    const timed = createBashTool(root).execute(
      {
        command: `sleep 30 & child=$!; printf '%s %s' "$$" "$child" > ${shellQuote(timeoutPidFile)}; wait`,
        timeout: timeoutSeconds,
      },
      toolContext(root),
    );
    await waitForFile(timeoutPidFile);
    const timeoutPids = readPids(timeoutPidFile);
    const timeoutResult = await timed;
    expect(timeoutResult.success).toBe(false);
    expect(timeoutResult.error).toBe(`Command timed out after ${timeoutSeconds} seconds.`);
    await expectProcessesGone(timeoutPids);
  }, 6_000);

  test('a successful shell cannot orphan a redirected background descendant', async () => {
    if (process.platform === 'win32') return;
    if (!await checkShellAvailable()) return;
    const root = tempRoot('natural-exit');
    const pidFile = join(root, 'child-pid.txt');
    const result = await createBashTool(root).execute(
      {
        command: `sleep 30 </dev/null >/dev/null 2>&1 & child=$!; printf '%s' "$child" > ${shellQuote(pidFile)}; exit 0`,
        timeout: 2,
      },
      toolContext(root),
    );
    const [childPid] = readPids(pidFile);
    try {
      expect(result.success).toBe(true);
      expect(isAlive(childPid!)).toBe(false);
    } finally {
      if (childPid && isAlive(childPid)) process.kill(childPid, 'SIGKILL');
    }
  }, 4_000);
});

function tempRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `cortx-workspace-tools-${label}-`));
  roots.push(root);
  return root;
}

function toolContext(workingDirectory: string, signal?: AbortSignal): ToolContext {
  return {
    sessionId: 'session',
    runId: 1,
    toolCallId: crypto.randomUUID(),
    workingDirectory,
    logger: {} as ToolContext['logger'],
    signal,
  };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (existsSync(path) && readFileSync(path, 'utf8').trim()) return;
    await Bun.sleep(10);
  }
  throw new Error(`process did not write pid file: ${path}`);
}

function readPids(path: string): number[] {
  return readFileSync(path, 'utf8').trim().split(/\s+/).map(Number);
}

async function expectProcessesGone(pids: number[]): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (pids.every((pid) => !isAlive(pid))) return;
    await Bun.sleep(20);
  }
  expect(pids.filter(isAlive)).toEqual([]);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code !== 'ESRCH';
  }
}
