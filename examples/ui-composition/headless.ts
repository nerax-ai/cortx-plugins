import { Cortx } from '@cortx-ai/core';
import { createEmptyAgentRuntimeExtensions, type CortxContributionLease } from '@cortx-ai/sdk';
import { noopLogger } from '@nerax-ai/logger';
import { EffectScope, PluginRegistry, MemoryPluginSecretsBackend, createMemoryPluginRuntimeDomain } from '@nerax-ai/plugin';
import { createOpsComposition, OPS_ID } from './ops.js';
import { controlledLanguage } from './language.js';

/** Six public packages, no Runtime Server Client Web TUI React or Ink. */
export async function createHeadlessDiagnostic(root: string) {
  const ops = createOpsComposition();
  const registry = new PluginRegistry({ domain: createMemoryPluginRuntimeDomain({ runtimeDomainId: 'ops-headless', root, secretsBackend: new MemoryPluginSecretsBackend('ops-headless') }) });
  const scope = new EffectScope('ops-headless');
  await registry.start();
  const registered = await registry.register(ops.plugin, { enabled: true });
  if (!registered.accepted || (await registered.operation.wait()).status !== 'succeeded') throw new Error('Ops activation rejected');
  const host = {
    instanceId: 'ops-headless', scopeKind: 'application' as const, signal: scope.signal, logger: noopLogger,
    abort: (reason?: unknown) => scope.abort(reason), dispose: (_value: unknown, reason?: unknown) => scope.close(reason),
    defer: scope.defer.bind(scope), acquire: scope.acquire.bind(scope),
  };
  const tool = await registry.resolveContribution(OPS_ID, 'agent.tool', 'diagnose') as CortxContributionLease<'agent.tool'>;
  const policy = await registry.resolveContribution(OPS_ID, 'agent.lifecycle', 'read-only-policy') as CortxContributionLease<'agent.lifecycle'>;
  const extensions = createEmptyAgentRuntimeExtensions();
  extensions.tools.push(await tool.invoke({}, host));
  extensions.lifecycle.push(await policy.invoke({}, host));
  const agent = new Cortx(controlledLanguage, { model: 'controlled', extensions });
  return {
    agent, registry, snapshot: ops.snapshot,
    async close() { agent.abort('Headless host closed'); try { await scope.close(); } finally { await registry.close(); } },
  };
}
