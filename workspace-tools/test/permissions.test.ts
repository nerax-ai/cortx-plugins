import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MemoryPluginSecretsBackend,
  PluginRegistry,
  createMemoryPluginRuntimeDomain,
  type ContributionHostContext,
  type PluginManifest,
  type PluginPermissionRequest,
} from '@nerax-ai/plugin';
import manifest from '../manifest.json';
import workspaceTools from '../src/index';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('workspace-tools plugin-wide grants', () => {
  test('supply permission denial rejects the whole privileged package before desired mutation', async () => {
    const root = tempRoot('supply-denial');
    const { createFilesystemPluginRegistry } = await import('@nerax-ai/plugin');
    const previousDataHome = process.env.XDG_DATA_HOME;
    const previousStateHome = process.env.XDG_STATE_HOME;
    const previousConfigHome = process.env.XDG_CONFIG_HOME;
    const previousCacheHome = process.env.XDG_CACHE_HOME;
    process.env.XDG_DATA_HOME = join(root, 'data');
    process.env.XDG_STATE_HOME = join(root, 'state');
    process.env.XDG_CONFIG_HOME = join(root, 'config');
    process.env.XDG_CACHE_HOME = join(root, 'cache');
    const seen: string[] = [];
    const sourceRoot = join(root, 'source');
    mkdirSync(join(sourceRoot, 'dist'), { recursive: true });
    writeFileSync(join(sourceRoot, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(join(sourceRoot, 'package.json'), `${JSON.stringify({ name: manifest.id, version: manifest.version, type: 'module' }, null, 2)}\n`);
    writeFileSync(join(sourceRoot, 'dist/index.js'), 'export default { setup() { throw new Error("setup must not run"); } };\n');
    const registry = createFilesystemPluginRegistry({
      appName: `workspace-tools-test-${crypto.randomUUID()}`,
      runtimeDomainId: `workspace-tools:supply:${crypto.randomUUID()}`,
      secretsBackend: new MemoryPluginSecretsBackend('workspace-tools-supply-test'),
      installDependencies: false,
      permissionPolicy(request: PluginPermissionRequest) {
        seen.push(request.name);
        return request.name !== 'filesystem.write';
      },
    });
    try {
      await registry.start();
      await expect(registry.install(`file:${sourceRoot}`, { enabled: true })).rejects.toThrow(
        'filesystem.write',
      );
      expect(seen).toEqual(['filesystem.read', 'filesystem.write', 'process.spawn']);
      expect((await registry.snapshot()).plugins[manifest.id]).toBeUndefined();
    } finally {
      await registry.close();
      restoreEnv('XDG_DATA_HOME', previousDataHome);
      restoreEnv('XDG_STATE_HOME', previousStateHome);
      restoreEnv('XDG_CONFIG_HOME', previousConfigHome);
      restoreEnv('XDG_CACHE_HOME', previousCacheHome);
    }
  });

  test('missing Host grant runs setup zero times, and regrant creates a fresh generation', async () => {
    const root = tempRoot('host-grants');
    const granted = new Set<string>();
    let policyRevision = 1;
    let setupCalls = 0;
    const registry = new PluginRegistry({
      domain: createMemoryPluginRuntimeDomain({
        runtimeDomainId: `workspace-tools:host:${crypto.randomUUID()}`,
        root,
        secretsBackend: new MemoryPluginSecretsBackend('workspace-tools-host-test'),
      }),
      managerOptions: {
        reconcileIntervalMs: 10,
        policyRevision: () => policyRevision,
        authorizeCandidate(request) {
          const required = Array.isArray(request.manifest.permissions) ? request.manifest.permissions : [];
          return required.every((permission) => typeof permission === 'string' && granted.has(permission));
        },
      },
    });
    await registry.start();
    try {
      const registered = await registry.register(
        {
          manifest: manifest as PluginManifest,
          setup(ctx) {
            setupCalls++;
            return workspaceTools.setup(ctx);
          },
        },
        { enabled: true },
      );
      if (!registered.accepted) throw new Error('workspace-tools registration was rejected');
      await registered.operation.wait();
      await waitForState(registry, 'pending');
      expect((await registry.snapshot()).plugins[manifest.id]?.diagnostic?.code).toBe('authorization_denied');
      expect(setupCalls).toBe(0);

      granted.add('filesystem.read');
      granted.add('filesystem.write');
      granted.add('process.spawn');
      policyRevision++;
      const retried = await registry.retry(manifest.id);
      if (!retried.accepted) throw new Error('workspace-tools retry was rejected');
      expect((await retried.operation.wait()).status).toBe('succeeded');
      const first = await registry.resolveContribution(manifest.id, 'agent.tool', 'bash');
      expect(setupCalls).toBe(1);

      granted.delete('process.spawn');
      policyRevision++;
      await waitForState(registry, 'pending');
      await expect(first.invoke({ workingDirectory: root }, hostContext())).rejects.toThrow('revoked');

      granted.add('process.spawn');
      policyRevision++;
      const regranted = await registry.retry(manifest.id);
      if (!regranted.accepted) throw new Error('workspace-tools regrant was rejected');
      expect((await regranted.operation.wait()).status).toBe('succeeded');
      const second = await registry.resolveContribution(manifest.id, 'agent.tool', 'bash');
      expect(second.generation).toBeGreaterThan(first.generation);
      expect(setupCalls).toBe(2);
    } finally {
      await registry.close();
    }
  });
});

function tempRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `cortx-workspace-tools-${label}-`));
  roots.push(root);
  return root;
}

async function waitForState(registry: PluginRegistry, state: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    if ((await registry.snapshot()).plugins[manifest.id]?.state === state) return;
    await Bun.sleep(10);
  }
  throw new Error(`workspace-tools did not reach ${state}`);
}

function hostContext(): ContributionHostContext {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    abort: (reason) => controller.abort(reason),
    async dispose() {},
  };
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
