import { describe, expect, test } from 'bun:test';
import {
  normalizeContributionDescriptors,
  runPluginFixtureHost,
  EffectScope,
  validateManifest,
  validateOptions,
} from '@nerax-ai/plugin';
import { AGENT_TOOL, RUNTIME_TOOL_PROFILE, WORKSPACE_PROVIDER_CONTRIBUTION, type Tool } from '@cortx-ai/sdk';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import manifest from '../manifest.json';
import pkg from '../package.json';
import plugin, {
  WORKSPACE_TOOL_IDS,
  WORKSPACE_TOOLS_PLUGIN_ID,
} from '../src/index';

const PROFILE_IDS = ['none', 'read-only', 'coding', 'all'] as const;
const REQUIRED_PERMISSIONS = ['filesystem.read', 'filesystem.write', 'process.spawn'] as const;

describe('workspace-tools declarative contract', () => {
  test('declares one provider, four metadata-only profiles, seven executable tools, and plugin-wide grants', () => {
    const validation = validateManifest(manifest);
    expect(validation.issues).toEqual([]);
    expect(validation.ok).toBe(true);
    expect(manifest.id).toBe(WORKSPACE_TOOLS_PLUGIN_ID);
    expect(pkg.name).toBe(manifest.id);
    expect(pkg.version).toBe(manifest.version);
    expect(pkg.main).toBe('./dist/index.js');
    expect(pkg.types).toBe('./dist/index.d.ts');
    expect(pkg.exports).toEqual({ '.': { types: './dist/index.d.ts', import: './dist/index.js' } });
    expect(pkg.peerDependencies).toEqual({ '@cortx-ai/sdk': '^0.2.0' });
    expect(manifest.permissions).toEqual([...REQUIRED_PERMISSIONS]);
    expect(manifest.runtime).toEqual({ main: 'dist/index.js', module: 'esm' });

    const normalized = normalizeContributionDescriptors(manifest.contributes);
    expect(normalized.issues).toEqual([]);
    const descriptors = normalized.descriptors ?? [];
    const profiles = descriptors.filter((descriptor) => descriptor.type === RUNTIME_TOOL_PROFILE);
    const tools = descriptors.filter((descriptor) => descriptor.type === AGENT_TOOL);
    const providers = descriptors.filter((descriptor) => descriptor.type === WORKSPACE_PROVIDER_CONTRIBUTION);

    expect(profiles.map((descriptor) => descriptor.id)).toEqual([...PROFILE_IDS]);
    expect(profiles.every((descriptor) => descriptor.executable === false)).toBe(true);
    expect(profiles.every((descriptor) => Array.isArray(descriptor.defaultOptions?.tools))).toBe(true);
    expect(tools.map((descriptor) => descriptor.id)).toEqual([...WORKSPACE_TOOL_IDS]);
    expect(tools.every((descriptor) => descriptor.executable === true)).toBe(true);
    expect(providers).toHaveLength(1);
    expect(providers[0]).toMatchObject({ id: 'provider', executable: true });
    expect(descriptors.map((descriptor) => `${manifest.id}/${descriptor.id}`).sort()).toEqual([
      `${WORKSPACE_TOOLS_PLUGIN_ID}/provider`,
      ...PROFILE_IDS.map((id) => `${WORKSPACE_TOOLS_PLUGIN_ID}/${id}`),
      ...WORKSPACE_TOOL_IDS.map((id) => `${WORKSPACE_TOOLS_PLUGIN_ID}/${id}`),
    ].sort());
  });

  test('requires workingDirectory and rejects the removed cwd alias before factory invocation', () => {
    const descriptors = normalizeContributionDescriptors(manifest.contributes).descriptors ?? [];
    const tools = descriptors.filter((descriptor) => descriptor.type === AGENT_TOOL);

    for (const descriptor of tools) {
      expect(validateOptions(descriptor.schema, {}, descriptor.defaultOptions).issues).toContainEqual(
        expect.objectContaining({ code: 'required', field: 'options.workingDirectory' }),
      );
      expect(validateOptions(descriptor.schema, { cwd: '/tmp/removed' }, descriptor.defaultOptions).issues).toContainEqual(
        expect.objectContaining({ code: 'unknown_option', field: 'options.cwd' }),
      );
      expect(
        validateOptions(descriptor.schema, { workingDirectory: '/tmp/workspace' }, descriptor.defaultOptions).issues,
      ).toEqual([]);
    }
  });

  test('binds every executable tool exactly once and binds no profile or metadata', async () => {
    const descriptors = normalizeContributionDescriptors(manifest.contributes).descriptors ?? [];
    const fixture = await runPluginFixtureHost({ plugin });
    const scope = new EffectScope('contract-host');
    try {
      expect(fixture.snapshot.plugins[manifest.id]?.state).toBe('active');
      expect(fixture.contributions).toEqual(descriptors);
      const host = hostContext(scope);
      for (const descriptor of descriptors.filter((entry) => entry.type === AGENT_TOOL)) {
        const lease = await fixture.registry.resolveContribution(manifest.id, AGENT_TOOL, descriptor.id);
        await expect(lease.invoke({}, host)).rejects.toThrow('options.workingDirectory');
        await expect(lease.invoke({ cwd: '/tmp/removed' }, host)).rejects.toThrow('options.cwd');
        const tool = await lease.invoke({ workingDirectory: '/tmp' }, host) as Tool;
        expect(tool.name).toBe(descriptor.id);
      }
      for (const id of PROFILE_IDS) {
        await expect(fixture.registry.resolveContribution(manifest.id, RUNTIME_TOOL_PROFILE, id)).rejects.toThrow('unavailable');
      }
    } finally {
      try { await scope.close(); } finally { await fixture.close(); }
    }
  });

  test('uses one root lock and contains no source aliases or removed registration API', () => {
    const packageRoot = join(import.meta.dir, '..');
    expect(existsSync(join(packageRoot, 'bun.lock'))).toBe(false);
    const tsconfig = JSON.parse(readFileSync(join(packageRoot, 'tsconfig.json'), 'utf8'));
    expect(tsconfig.compilerOptions.paths).toBeUndefined();
    const source = readFileSync(join(packageRoot, 'src/index.ts'), 'utf8');
    expect(source).not.toContain('ctx.register');
    expect(source).not.toMatch(/options\.cwd|options\[['"]cwd['"]\]/);
  });
});

function hostContext(scope: EffectScope) {
  return {
    instanceId: 'contract-test',
    scopeKind: 'session' as const,
    signal: scope.signal,
    logger: {} as any,
    abort: (reason?: unknown) => scope.abort(reason),
    dispose: (_value: unknown, reason?: unknown) => scope.close(reason),
    defer: scope.defer.bind(scope),
    acquire: scope.acquire.bind(scope),
  };
}
