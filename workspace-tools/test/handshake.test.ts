import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WORKSPACE_BASE_CAPABILITY_IDS,
  WORKSPACE_CAPABILITY_PROTOCOL_VERSION,
  WORKSPACE_PROVIDER_CONTRIBUTION,
  negotiateWorkspaceProviderHandshake,
  type CortxContributionHostContext,
  type WorkspaceCapabilityProvider,
  type WorkspaceProviderBoundary,
} from '@cortx-ai/sdk';
import { normalizeContributionDescriptors, EffectScope, runPluginFixtureHost } from '@nerax-ai/plugin';
import manifest from '../manifest.json';
import plugin from '../src';
import { WorkspaceToolsProvider } from '../src/services/provider.js';
import { workspaceServicePolicy, createProviderBoundary } from '../src/services/policy.js';
import type { RestrictedRunner } from '../src/restricted-runner/index.js';

const roots: string[] = [];
const scopes: EffectScope[] = [];

afterEach(async () => {
  try { await Promise.all(scopes.splice(0).map((scope) => scope.close())); }
  finally { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); }
});

describe('workspace capability provider', () => {
  test.each(['save', 'read'])('native %s loader failure has stable diagnostics and no raw loader error', async (kind) => {
    const root = mkdtempSync(join(tmpdir(), 'workspace-provider-native-failure-'));
    roots.push(root);
    writeFileSync(join(root, 'visible.txt'), 'original');
    const source = `
      import { mock, expect } from 'bun:test';
      import * as ffi from 'bun:ffi';
      const real = { ...ffi };
      let failures = 0;
      mock.module('bun:ffi', () => ({ ...real, dlopen(path, symbols) {
        const saving = 'fcopyfile' in symbols || 'fstatfs' in symbols;
        if (${JSON.stringify(kind)} === 'save' ? saving : Object.keys(symbols).length === 1 && 'openat' in symbols) {
          failures++; throw new Error('fixture-private-native-loader-path');
        }
        return real.dlopen(path, symbols);
      }}));
      const { WorkspaceToolsProvider } = await import(${JSON.stringify(new URL('../src/services/provider.ts', import.meta.url).href)});
      const { workspaceServicePolicy } = await import(${JSON.stringify(new URL('../src/services/policy.ts', import.meta.url).href)});
      const context = ${JSON.stringify(requestContext(root, ['workspace.read', 'workspace.write']))};
      const runner = { support: { platform: process.platform, architecture: process.arch, available: false, isolation: 'unavailable' }, close() {} };
      const provider = await WorkspaceToolsProvider.create(context.boundary, workspaceServicePolicy(${JSON.stringify(root)}), runner);
      try {
        for (let i = 0; i < 2; i++) {
          const info = await provider.handshake({});
          for (const id of ['files', 'artifact']) {
            const capability = info.capabilities.find(item => item.id === id);
            expect(capability.available).toBe(${kind === 'save'});
            expect(capability.reason).toContain(${JSON.stringify(kind === 'save' ? 'Content saves are unavailable' : 'unavailable')});
          }
          if (${kind === 'save'}) {
            expect((await provider.readText({ ...context, path: 'visible.txt' })).content).toBe('original');
            await expect(provider.writeText({ ...context, path: 'visible.txt', content: 'replacement' })).rejects.toMatchObject({ code: 'capability_unavailable' });
          } else {
            await expect(provider.readText({ ...context, path: 'visible.txt' })).rejects.toMatchObject({ code: 'capability_unavailable' });
          }
        }
        expect(failures).toBe(1);
        expect(await Bun.file(${JSON.stringify(join(root, 'visible.txt'))}).text()).toBe('original');
      } finally { await provider.close(); }
    `;
    const child = Bun.spawn([process.execPath, '--no-env-file', '-e', source], { stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: '', stderr: '' });
  });
  test('handshakes all version-locked capabilities and shares path policy with Agent read', async () => {
    const root = mkdtempSync(join(tmpdir(), 'workspace-provider-handshake-'));
    roots.push(root);
    mkdirSync(join(root, '.cortx'));
    writeFileSync(join(root, 'visible.txt'), 'visible');
    writeFileSync(join(root, '.cortx', 'state.json'), 'product secret');
    const scope = new EffectScope('handshake-host');
    scopes.push(scope);
    const fixture = await scope.acquire(() => runPluginFixtureHost({ plugin }), (fixture) => fixture.close());
    const host = hostContext(root, scope);
    const providerLease = await fixture.registry.resolveContribution(manifest.id, WORKSPACE_PROVIDER_CONTRIBUTION, 'provider');
    const readLease = await fixture.registry.resolveContribution(manifest.id, 'agent.tool', 'read');
    const provider = await scope.acquire(
      () => providerLease.invoke({}, host) as Promise<WorkspaceCapabilityProvider>,
      (provider) => provider.close?.(),
    );
    const read = await readLease.invoke({ workingDirectory: root }, host) as any;

    expect(provider.inspectPath).toBeFunction();
    expect(provider.createDirectory).toBeFunction();
    expect(provider.movePath).toBeFunction();
    expect(provider.trashPath).toBeFunction();
    expect(provider.writeArtifact).toBeFunction();

    expect(await provider.handshake({
      hostProtocolVersion: WORKSPACE_CAPABILITY_PROTOCOL_VERSION,
      minimumProtocolVersion: 1,
      requiredCapabilities: ['files', 'git', 'terminal', 'browser-preview', 'artifact'],
    })).toMatchObject({
      providerId: manifest.id,
      providerVersion: '0.2.0',
      protocolVersion: WORKSPACE_CAPABILITY_PROTOCOL_VERSION,
      health: { state: 'healthy' },
    });
    expect((await provider.readText({ path: 'visible.txt', ...requestContext(root) })).content).toBe('visible');
    expect((await read.execute({ path: 'visible.txt' }, toolContext(root))).output).toBe('visible');
    await expect(provider.readText({ path: '.cortx/state.json', ...requestContext(root) })).rejects.toMatchObject({
      code: 'workspace_path_denied',
    });
    expect(await read.execute({ path: '.cortx/state.json' }, toolContext(root))).toMatchObject({ success: false });
    const writeContext = requestContext(root, ['workspace.read', 'workspace.write']);
    await provider.createDirectory!({ path: 'activated', ...writeContext });
    const uploaded = await provider.writeArtifact!({
      path: 'activated/blob.bin', mediaType: 'application/octet-stream', contentBase64: 'AP8=', ...writeContext,
    });
    const moved = await provider.movePath!({
      path: 'activated/blob.bin', destination: 'activated/moved.bin', expectedRevision: uploaded.revision, ...writeContext,
    });
    expect((await provider.inspectPath!({ path: moved.path, ...writeContext })).revision).toBe(moved.revision);
    await provider.trashPath!({ path: moved.path, expectedRevision: moved.revision, ...writeContext });
    await scope.close();
  });

  test('manifest provider descriptor remains executable and version pinned', () => {
    const descriptors = normalizeContributionDescriptors(manifest.contributes).descriptors ?? [];
    expect(descriptors.find((descriptor) => descriptor.type === WORKSPACE_PROVIDER_CONTRIBUTION)).toMatchObject({
      id: 'provider',
      executable: true,
      metadata: { protocolVersion: WORKSPACE_CAPABILITY_PROTOCOL_VERSION, firstParty: true, versionLocked: true },
    });
  });

  test('proves cortx-first and provider-second mixed-version rollout states', async () => {
    const root = mkdtempSync(join(tmpdir(), 'workspace-provider-rollout-'));
    roots.push(root);
    const policy = workspaceServicePolicy(root);
    const provider = await WorkspaceToolsProvider.create(
      await createProviderBoundary(root, policy),
      policy,
      {
        support: { platform: 'linux', architecture: 'x64', isolation: 'bubblewrap-seccomp', available: true },
        async run() { return { success: true, output: '', exitCode: 0 }; },
        close() {},
      },
    );
    const advertisement = await provider.handshake({
      hostProtocolVersion: WORKSPACE_CAPABILITY_PROTOCOL_VERSION,
      minimumProtocolVersion: 1,
      requiredCapabilities: [...WORKSPACE_BASE_CAPABILITY_IDS],
    });

    expect(negotiateWorkspaceProviderHandshake({ ...advertisement, protocolVersion: 1 })).toMatchObject({
      state: 'older-compatible',
      compatible: true,
      ready: true,
      repair: { action: 'update-provider' },
    });
    expect(negotiateWorkspaceProviderHandshake(advertisement)).toMatchObject({
      state: 'healthy',
      compatible: true,
      ready: true,
    });
    expect(negotiateWorkspaceProviderHandshake({
      ...advertisement,
      protocolVersion: WORKSPACE_CAPABILITY_PROTOCOL_VERSION + 1,
      compatibleSince: WORKSPACE_CAPABILITY_PROTOCOL_VERSION + 1,
    })).toMatchObject({
      state: 'newer-incompatible',
      compatible: false,
      ready: false,
      repair: { action: 'update-host' },
    });
    await provider.close();
  });

  test('advertises Git and terminal as unavailable when restricted command isolation is missing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'workspace-provider-unavailable-'));
    roots.push(root);
    const policy = workspaceServicePolicy(root);
    const boundary = await createProviderBoundary(root, policy);
    const runner: RestrictedRunner = {
      support: {
        platform: 'linux',
        architecture: 'x64',
        isolation: 'unavailable',
        available: false,
        reason: 'Audited restricted command isolation is unavailable.',
      },
      async run() { throw new Error('unavailable runner must not execute'); },
      close() {},
    };
    const provider = await WorkspaceToolsProvider.create(boundary, policy, runner);
    const advertisement = await provider.handshake({
      hostProtocolVersion: WORKSPACE_CAPABILITY_PROTOCOL_VERSION,
      minimumProtocolVersion: 1,
      requiredCapabilities: [...WORKSPACE_BASE_CAPABILITY_IDS],
    });

    expect(advertisement.capabilities.filter(({ id }) => id === 'git' || id === 'terminal')).toEqual([
      expect.objectContaining({ id: 'git', available: false, isolation: 'unavailable', repair: 'repair-platform' }),
      expect.objectContaining({ id: 'terminal', available: false, isolation: 'unavailable', repair: 'repair-platform' }),
    ]);
    await expect(provider.gitStatus(requestContext(root, ['workspace.read'], boundary))).rejects.toMatchObject({
      code: 'capability_unavailable',
      capability: 'git',
      repair: { action: 'repair-platform' },
    });
    await expect(provider.runTerminal({
      ...requestContext(root, ['workspace.read', 'process.spawn'], boundary),
      command: 'pwd',
    })).rejects.toMatchObject({
      code: 'capability_unavailable',
      capability: 'terminal',
      repair: { action: 'repair-platform' },
    });
    await provider.close();
  });
});

function hostContext(root: string, scope: EffectScope): CortxContributionHostContext {
  return {
    instanceId: 'handshake-test', scopeKind: 'session', signal: scope.signal, logger: {} as any,
    workingDirectory: root,
    workspace: {
      root,
      realRoot: root,
      deniedPaths: [join(root, '.cortx')],
      network: { mode: 'deny' },
      environment: { allow: ['PATH', 'LANG', 'LC_ALL', 'TMPDIR'] },
    },
    abort: (reason) => scope.abort(reason),
    dispose: (_value, reason) => scope.close(reason),
    defer: scope.defer.bind(scope),
    acquire: scope.acquire.bind(scope),
  };
}

function requestContext(
  root: string,
  capabilities: string[] = ['workspace.read'],
  boundary: WorkspaceProviderBoundary = {
    root,
    realRoot: root,
    deniedPaths: [join(root, '.cortx')],
    network: { mode: 'deny' },
    environment: { allow: ['PATH'] },
  },
) {
  return {
    commandId: crypto.randomUUID(),
    actor: {
      schemaVersion: 1 as const,
      actorId: 'agent:test',
      principalId: 'principal:test',
      kind: 'agent' as const,
      authenticated: false,
      capabilities,
      delegationChain: [],
      executionProfile: 'standard' as const,
    },
    boundary,
    provenance: { source: 'agent-tool' as const, trust: 'untrusted' as const },
  };
}

function toolContext(root: string) {
  return { sessionId: 's', runId: 1, toolCallId: crypto.randomUUID(), workingDirectory: root, logger: {} as any };
}
