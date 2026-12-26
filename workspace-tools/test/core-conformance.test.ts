import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentLoop, AgentLoopController } from '@cortx-ai/core';
import { createEmptyAgentRuntimeExtensions, type AgentEvent, type AgentLifecycleContribution, type Tool } from '@cortx-ai/sdk';
import { EffectScope, runPluginFixtureHost } from '@nerax-ai/plugin';
import plugin from '../src/index';

type LoopOptions = Parameters<typeof agentLoop>[0];

// This same file is copied into the isolated packed consumer with only this
// plugin import changed. Core and Nerax are always consumed through public APIs.
async function fixture(name: 'bash' | 'write') {
  const root = mkdtempSync(join(tmpdir(), 'workspace-core-conformance-'));
  const scope = new EffectScope('core-conformance');
  const host = await runPluginFixtureHost({ plugin });
  let releases = 0;
  scope.defer(() => { releases++; });
  const lease = await host.registry.resolveContribution(plugin.manifest.id, 'agent.tool', name);
  const tool = await lease.invoke({ workingDirectory: root }, {
    signal: scope.signal,
    abort: (reason) => scope.abort(reason),
    dispose: (_value, reason) => scope.close(reason),
  }) as Tool;
  return {
    root, scope, host, lease, tool,
    releases: () => releases,
    async close() {
      try { await scope.close(); } finally {
        try { await host.close(); } finally { rmSync(root, { recursive: true, force: true }); }
      }
    },
  };
}

function language(tool: Tool, input: Record<string, unknown>): LoopOptions['language'] {
  let calls = 0;
  return {
    async *stream() {
      if (calls++ === 0) {
        yield { type: 'tool-input-start', id: 'call', toolName: tool.name };
        yield { type: 'tool-input-delta', id: 'call', delta: JSON.stringify(input) };
        yield { type: 'tool-input-end', id: 'call' };
        yield { type: 'finish', finishReason: 'tool-calls' };
      } else {
        yield { type: 'text-delta', id: 'text', delta: 'done' };
        yield { type: 'finish', finishReason: 'stop' };
      }
    },
  } as unknown as LoopOptions['language'];
}

async function run(tool: Tool, input: Record<string, unknown>, options: Partial<LoopOptions> = {}) {
  const events: AgentEvent[] = [];
  for await (const event of agentLoop({
    model: 'local-fixture', language: language(tool, input), tools: [tool],
    sessionId: 'conformance', runId: 1, ...options,
  })) events.push(event);
  return events;
}

function extensions(lifecycle: AgentLifecycleContribution[]) {
  return { ...createEmptyAgentRuntimeExtensions(), lifecycle };
}

function terminal(events: AgentEvent[], disposition: string, outcome: string) {
  expect(events.filter((event) => event.type === 'done' || event.type === 'error')).toHaveLength(1);
  expect(events.filter((event) => event.type === 'tool_use')).toHaveLength(1);
  expect(events.filter((event) => event.type === 'tool_result')).toHaveLength(1);
  expect(events.filter((event) => event.type === 'tool_completed')).toEqual([
    expect.objectContaining({ toolCallId: 'call', disposition, outcome }),
  ]);
}

test('Core checks final official-tool schema before authorization or side effects', async () => {
  const f = await fixture('write');
  try {
    for (const input of [{ path: 'bad.txt' }, { path: 'bad.txt', content: 42 }]) {
      let authorized = 0;
      const events = await run(f.tool, { path: 'safe.txt', content: 'safe' }, {
        extensions: extensions([{
          beforeToolCall: () => ({ action: 'rewrite', input }),
          authorizeToolCall: () => { authorized++; return { action: 'allow' }; },
        }]),
      });
      expect(authorized).toBe(0);
      expect(existsSync(join(f.root, 'bad.txt'))).toBe(false);
      expect(existsSync(join(f.root, 'safe.txt'))).toBe(false);
      terminal(events, 'invalid_input', 'error');
    }
  } finally { await f.close(); }
});

test('Core authorizes rewritten official-tool input and later allow cannot override denial', async () => {
  const f = await fixture('write');
  try {
    const seen: string[] = [];
    const events = await run(f.tool, { path: 'safe.txt', content: 'safe' }, {
      extensions: extensions([
        { authorizeToolCall: ({ input }) => {
          seen.push(String(input.path)); return { action: 'deny', reason: 'rewritten target denied' };
        } },
        { beforeToolCall: () => ({ action: 'rewrite', input: { path: 'danger.txt', content: 'danger' } }),
          authorizeToolCall: () => { seen.push('late allow'); return { action: 'allow' }; } },
      ]),
    });
    expect(seen).toEqual(['danger.txt']);
    expect(existsSync(join(f.root, 'safe.txt'))).toBe(false);
    expect(existsSync(join(f.root, 'danger.txt'))).toBe(false);
    terminal(events, 'denied', 'error');
  } finally { await f.close(); }
});

test('short circuit still requires final authorization and never executes workspace write', async () => {
  const f = await fixture('write');
  try {
    for (const allow of [false, true]) {
      let authorized = 0;
      const events = await run(f.tool, { path: 'cached.txt', content: 'not written' }, {
        extensions: extensions([{
          beforeToolCall: () => ({ action: 'shortCircuit', result: { success: true, output: 'cached' } }),
          authorizeToolCall: () => { authorized++; return allow ? { action: 'allow' } : { action: 'deny' }; },
        }]),
      });
      expect(authorized).toBe(1);
      expect(existsSync(join(f.root, 'cached.txt'))).toBe(false);
      terminal(events, allow ? 'short_circuit' : 'denied', allow ? 'success' : 'error');
    }
  } finally { await f.close(); }
});

test('actual official write success and policy failure each produce one Core completion', async () => {
  const f = await fixture('write');
  try {
    for (const path of ['ok.txt', '.cortx/denied.txt']) {
      const outcomes: string[] = [];
      const events = await run(f.tool, { path, content: 'actual write' }, {
        extensions: extensions([{ afterToolExecute: ({ result, outcome }) => {
          outcomes.push(outcome); return { result };
        } }]),
      });
      const outcome = path === 'ok.txt' ? 'success' : 'error';
      terminal(events, 'executed', outcome);
      expect(outcomes).toEqual([outcome]);
    }
    expect(readFileSync(join(f.root, 'ok.txt'), 'utf8')).toBe('actual write');
    expect(existsSync(join(f.root, '.cortx/denied.txt'))).toBe(false);
  } finally { await f.close(); }
});

// Restricted command execution is currently implemented only on macOS. Other
// platforms are explicitly skipped, never reported as successful process tests.
for (const mode of ['abort', 'core-timeout', 'shell-timeout', 'scope-close', 'generation-revoke'] as const) {
  test.skipIf(process.platform !== 'darwin')(`Core + Nerax ${mode} releases a real restricted process tree once`, async () => {
    const f = await fixture('bash');
    const controller = new AgentLoopController();
    const pidFile = join(f.root, 'pids');
    let pids: number[] = [];
    let pending: Promise<AgentEvent[]> | undefined;
    let executions = 0;
    let settled = 0;
    const after: string[] = [];
    const observed: string[] = [];
    const actualExecute = f.tool.execute.bind(f.tool);
    const tracked: Tool = { ...f.tool, async execute(input, context) {
      executions++;
      try { return await actualExecute(input, context); } finally { settled++; }
    } };
    try {
      pending = run(tracked, {
        command: `sleep 30 & child=$!; printf '%s %s' "$$" "$child" > '${pidFile.replaceAll("'", "'\\''")}' ; wait`,
        timeout: mode === 'shell-timeout' ? 0.2 : 10,
      }, {
        controller,
        limits: { toolTimeoutMs: mode === 'core-timeout' ? 200 : 5_000 },
        extensions: {
          ...extensions([{ afterToolExecute: ({ outcome, result }) => {
            after.push(outcome);
            // A result handler must not revive Core cancellation/deadline facts.
            return { result: mode === 'abort' || mode === 'core-timeout'
              ? { success: true, output: 'must not recover' } : result };
          } }]),
          eventObservers: [{ signal: f.scope.signal, onAgentEvent: (event) => { observed.push(event.type); } }],
        },
      });
      await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim().split(/\s+/).length === 2);
      pids = readFileSync(pidFile, 'utf8').trim().split(/\s+/).map(Number);
      expect(pids.every((pid) => Number.isSafeInteger(pid) && pid > 1)).toBe(true);
      const beforeClose = observed.length;
      if (mode === 'abort') controller.abort('cancel fixture');
      if (mode === 'scope-close') await f.scope.close();
      if (mode === 'generation-revoke') {
        const disabled = await f.host.registry.disable(plugin.manifest.id);
        if (!disabled.accepted) throw new Error('disable rejected');
        expect((await disabled.operation.wait()).status).toBe('succeeded');
        expect(f.scope.signal.aborted).toBe(true);
      }
      const events = await pending;
      const outcome = mode === 'abort' ? 'aborted' : mode === 'core-timeout' ? 'timeout' : 'error';
      terminal(events, 'executed', outcome);
      expect(events.find((event) => event.type === 'tool_result')).toMatchObject({ isError: true });
      expect(after).toEqual([outcome]);
      expect(executions).toBe(1);
      await until(() => pids.every((pid) => !alive(pid)) && settled === 1);
      if (mode === 'scope-close') expect(observed.length).toBe(beforeClose);
      if (mode === 'generation-revoke') {
        await expect(f.lease.invoke({ workingDirectory: f.root }, {
          signal: f.scope.signal, abort: () => {}, dispose: async () => {},
        })).rejects.toThrow('revoked');
      }
      await f.scope.close();
      await f.scope.close();
      expect(f.releases()).toBe(1);
    } finally {
      controller.abort('fixture cleanup');
      await f.scope.close();
      await pending;
      for (const pid of pids) if (alive(pid)) process.kill(pid, 'SIGKILL');
      await f.close();
    }
  }, 10_000);
}

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 3_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('real process or cleanup did not reach expected state');
    await Bun.sleep(10);
  }
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as { code?: string }).code !== 'ESRCH'; }
}
