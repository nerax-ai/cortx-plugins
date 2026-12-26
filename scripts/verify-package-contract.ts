import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  normalizeContributionDescriptors,
  runPluginFixtureHost,
  validateManifest,
  validateOptions,
} from '@nerax-ai/plugin';

const packageRoot = resolve(process.argv[2] ?? join(import.meta.dir, '..', 'workspace-tools'));
const manifest = JSON.parse(readFileSync(join(packageRoot, 'manifest.json'), 'utf8'));
const pkg = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
const validation = validateManifest(manifest);
if (!validation.ok) throw new Error(validation.issues.map((issue) => `${issue.field}: ${issue.message}`).join('; '));
if (pkg.name !== manifest.id) throw new Error('package name and Manifest id differ');
if (pkg.version !== manifest.version) throw new Error('package and Manifest versions differ');
if (manifest.runtime?.main !== 'dist/index.js' || manifest.runtime?.module !== 'esm') {
  throw new Error('Manifest runtime must use the dist ESM entry');
}
if (pkg.main !== './dist/index.js' || pkg.types !== './dist/index.d.ts') {
  throw new Error('package main and types must point to dist');
}
if (pkg.exports?.['.']?.import !== './dist/index.js' || pkg.exports?.['.']?.types !== './dist/index.d.ts') {
  throw new Error('package exports must point only at dist');
}
const workspacePackage = JSON.parse(readFileSync(join(packageRoot, '..', 'package.json'), 'utf8'));
if (pkg.peerDependencies?.['@cortx-ai/sdk'] !== '^0.2.0' || !workspacePackage.devDependencies?.['@cortx-ai/sdk']) {
  throw new Error('package must coordinate @cortx-ai/sdk as a package peer and workspace development dependency');
}

const normalized = normalizeContributionDescriptors(manifest.contributes ?? {});
if (!normalized.ok || !normalized.descriptors) {
  throw new Error(normalized.issues.map((issue) => `${issue.field}: ${issue.message}`).join('; '));
}
const profiles = normalized.descriptors.filter((descriptor) => descriptor.type === 'runtime.toolProfile');
const tools = normalized.descriptors.filter((descriptor) => descriptor.type === 'agent.tool');
const providers = normalized.descriptors.filter((descriptor) => descriptor.type === 'runtime.workspaceProvider');
if (profiles.length !== 4 || profiles.some((descriptor) => descriptor.executable || !Array.isArray(descriptor.defaultOptions?.tools))) {
  throw new Error('workspace-tools must declare four metadata-only tool profiles');
}
if (tools.length !== 7 || tools.some((descriptor) => !descriptor.executable)) {
  throw new Error('workspace-tools must declare seven executable agent tools');
}
if (providers.length !== 1 || !providers[0]?.executable) {
  throw new Error('workspace-tools must declare one executable workspace provider');
}
for (const descriptor of tools) {
  if (validateOptions(descriptor.schema, { workingDirectory: packageRoot }, descriptor.defaultOptions).issues.length > 0) {
    throw new Error(`${descriptor.id} does not accept workingDirectory`);
  }
  if (!validateOptions(descriptor.schema, { cwd: packageRoot }, descriptor.defaultOptions).issues.some((issue) => issue.code === 'unknown_option')) {
    throw new Error(`${descriptor.id} still accepts the removed cwd alias`);
  }
}

const pluginUrl = `${pathToFileURL(join(packageRoot, 'dist/index.js')).href}?verify=${crypto.randomUUID()}`;
const plugin = (await import(pluginUrl)).default;
const fixture = await runPluginFixtureHost({ plugin });
try {
  if (fixture.snapshot.plugins[manifest.id]?.state !== 'active') throw new Error('Packaged plugin did not activate');
  if (JSON.stringify(fixture.contributions) !== JSON.stringify(normalized.descriptors)) {
    throw new Error('Packaged plugin descriptors differ from the shipped Manifest');
  }
  for (const descriptor of fixture.contributions.filter((entry) => entry.executable)) {
    await fixture.registry.resolveContribution(manifest.id, descriptor.type, descriptor.id);
  }
} finally { await fixture.close(); }

for (const file of ['dist/index.js', 'dist/LICENSE.semver', 'dist/index.d.ts']) {
  if (!existsSync(join(packageRoot, file))) throw new Error(`missing ${basename(file)}`);
}
const topLevel = readdirSync(packageRoot);
if (topLevel.some((name) => name === 'bun.lock' || name === 'bun.lockb')) throw new Error('leaf lockfile is forbidden');
if (existsSync(join(packageRoot, 'dist/index.js.map'))) throw new Error('Unexpected release source map');
