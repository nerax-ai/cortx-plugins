import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectDomain, CortxRuntime } from '@cortx-ai/runtime';
import { MemoryPluginSecretsBackend, createMemoryPluginRuntimeDomain } from '@nerax-ai/plugin';
import type { AgentEvent } from '@cortx-ai/sdk';
import { createOpsComposition, OPS_ID, opsContributions } from './ops.js';
import { controlledLanguage } from './language.js';

test('reconfiguration after a denied run preserves the next finite interaction', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ops-reconfigure-'));
  const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({ runtimeDomainId: 'ops-reconfigure', root, secretsBackend: new MemoryPluginSecretsBackend('ops-reconfigure') }) });
  const ops = createOpsComposition(); await project.register(ops.plugin);
  const runtime = new CortxRuntime({ language: controlledLanguage as unknown as ConstructorParameters<typeof CortxRuntime>[0]['language'], model: 'controlled', projectDomain: project, contributions: opsContributions,
    toolMode: 'none', workspaceProviderRequired: false, defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], capabilities: { approval: false, skills: false, subAgents: false } });
  const session = await runtime.createSession();
  const detach = runtime.attachInteractionHost(session.id);
  const events: AgentEvent[] = [];
  const unsubscribe = runtime.subscribe(session.id, event => events.push(event));
  const wait = async (predicate: () => boolean) => {
    const deadline = Date.now() + 1000;
    while (!predicate() && Date.now() < deadline) await Bun.sleep(5);
    expect(predicate()).toBe(true);
  };
  const configure = async (paused: boolean) => {
    const mutation = await project.registry.configure(OPS_ID, { target: 'staging', paused });
    expect(mutation.accepted).toBe(true);
    if (mutation.accepted) expect((await mutation.operation.wait()).status).toBe('succeeded');
  };
  try {
    await runtime.prompt(session.id, 'first', { commandId: crypto.randomUUID(), expectedRuntimeIncarnation: session.runtimeIncarnation });
    await wait(() => Boolean(runtime.getSession(session.id).pendingRequests?.length));
    await runtime.answerInteraction(session.id, runtime.getSession(session.id).pendingRequests![0].requestId, { status: 'answered', value: true });
    await wait(() => !runtime.getSession(session.id).isRunning);
    await configure(true);
    await runtime.prompt(session.id, 'paused', { commandId: crypto.randomUUID(), expectedRuntimeIncarnation: session.runtimeIncarnation });
    await wait(() => !runtime.getSession(session.id).isRunning);
    expect(ops.snapshot().lifecycleCalls).toBe(2);
    await configure(false);
    await runtime.prompt(session.id, 'third', { commandId: crypto.randomUUID(), expectedRuntimeIncarnation: session.runtimeIncarnation });
    try { await wait(() => Boolean(runtime.getSession(session.id).pendingRequests?.length)); }
    catch (error) {
      console.error('PUBLIC_RUNTIME_RECONFIGURE_REPRO', JSON.stringify({ business: ops.snapshot(), events }, null, 2)); throw error;
    }
    await runtime.answerInteraction(session.id, runtime.getSession(session.id).pendingRequests![0].requestId, { status: 'answered', value: false });
    await wait(() => !runtime.getSession(session.id).isRunning);
    expect(ops.snapshot().interactions.at(-1)).toEqual({ status: 'answered', value: false });
  } finally { unsubscribe(); detach(); await runtime.close(); await project.close(); await rm(root, { recursive: true, force: true }); }
});
