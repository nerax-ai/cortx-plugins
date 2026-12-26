import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const root = resolve(import.meta.dir, '..');
const packageRoot = join(root, 'workspace-tools');
const artifactsRoot = join(root, '.artifacts');
const pluginArtifacts = join(artifactsRoot, 'plugins');
const dependencyArtifacts = join(artifactsRoot, 'dependencies');
const dependencyRoots = [
  resolve(root, '../nerax/packages/storage'),
  resolve(root, '../nerax/packages/logger'),
  resolve(root, '../nerax/packages/plugin'),
  resolve(root, '../synax/packages/sdk'),
  resolve(root, '../synax/packages/core'),
  resolve(root, '../cortx/packages/sdk'),
  resolve(root, '../cortx/packages/core'),
];

await run(['bun', 'scripts/prepack-all.ts'], root);
mkdirSync(artifactsRoot, { recursive: true });
rmSync(dependencyArtifacts, { recursive: true, force: true });
mkdirSync(dependencyArtifacts, { recursive: true });
const dependencyStaging = mkdtempSync(join(artifactsRoot, '.tmp-dependencies-'));
try {
  for (const directory of dependencyRoots) {
    requireBuiltPackage(directory);
    const staged = stageDependencyPackage(directory, dependencyStaging);
    await run(['bun', 'pm', 'pack', '--destination', dependencyArtifacts, '--ignore-scripts', '--quiet'], staged);
  }
} finally {
  rmSync(dependencyStaging, { recursive: true, force: true });
}

const pluginArchive = archiveFor(packageRoot, pluginArtifacts);
const dependencyArchives = dependencyRoots.map((directory) => archiveFor(directory, dependencyArtifacts));
auditPluginArchive(pluginArchive);

// Outside the repository: unresolved imports must not fall back to workspace
// node_modules, including the newly consumed Core and its schema validator.
const consumer = mkdtempSync(join(tmpdir(), 'cortx-workspace-tools-consumer-'));
try {
  const roots = [packageRoot, ...dependencyRoots];
  const archives = [pluginArchive, ...dependencyArchives];
  const dependencies = Object.fromEntries(roots.map((directory, index) => [packageJson(directory).name, `file:${archives[index]}`]));
  const overrides = Object.fromEntries(dependencyRoots.map((directory, index) => [packageJson(directory).name, `file:${dependencyArchives[index]}`]));
  writeFileSync(join(consumer, 'package.json'), `${JSON.stringify({
    name: 'cortx-workspace-tools-packed-consumer',
    version: '0.0.0',
    private: true,
    type: 'module',
    dependencies,
    overrides,
  }, null, 2)}\n`);
  const bunTemp = join(consumer, 'tmp');
  const bunCache = join(consumer, 'bun-cache');
  const xdgCache = join(consumer, 'xdg-cache');
  mkdirSync(bunTemp, { recursive: true });
  mkdirSync(bunCache, { recursive: true });
  mkdirSync(xdgCache, { recursive: true });
  const installEnv = {
    ...process.env,
    TMPDIR: bunTemp,
    TMP: bunTemp,
    TEMP: bunTemp,
    BUN_INSTALL_CACHE_DIR: bunCache,
    XDG_CACHE_HOME: xdgCache,
  };
  await run(['bun', 'install', '--ignore-scripts'], consumer, installEnv, 60_000);
  rmSync(join(consumer, 'node_modules'), { recursive: true, force: true });
  await run(['bun', 'install', '--frozen-lockfile', '--ignore-scripts'], consumer, installEnv, 60_000);
  const dependencyTree = Bun.spawnSync(['bun', 'pm', 'ls', '--all'], { cwd: consumer, env: installEnv, stdout: 'pipe', stderr: 'pipe' });
  if (dependencyTree.exitCode !== 0) throw new Error('cannot inspect clean consumer dependency tree');
  writeFileSync(join(artifactsRoot, 'consumer-dependencies.txt'), dependencyTree.stdout);

  writeFileSync(join(consumer, 'verify.ts'), runtimeVerifier());
  writeFileSync(join(consumer, 'core-conformance.test.ts'),
    readFileSync(join(packageRoot, 'test/core-conformance.test.ts'), 'utf8')
      .replace("from '../src/index'", "from '@cortx-ai/workspace-tools'"));
  writeFileSync(join(consumer, 'types.ts'), declarationConsumer());
  writeFileSync(join(consumer, 'tsconfig.json'), `${JSON.stringify({
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'bundler',
      strict: true,
      noEmit: true,
      skipLibCheck: false,
    },
    include: ['types.ts'],
  }, null, 2)}\n`);

  const xdgRoot = join(consumer, 'xdg');
  const env = {
    ...installEnv,
    XDG_DATA_HOME: join(xdgRoot, 'data'),
    XDG_CONFIG_HOME: join(xdgRoot, 'config'),
    XDG_CACHE_HOME: join(xdgRoot, 'cache'),
    XDG_STATE_HOME: join(xdgRoot, 'state'),
  };
  await run(['bun', 'verify.ts'], consumer, env);
  await run(['bun', '--no-env-file', 'test', 'core-conformance.test.ts'], consumer, env);
  await run(['bunx', '--bun', 'tsc', '-p', join(consumer, 'tsconfig.json')], root, env);

  const lockText = readFileSync(join(consumer, 'bun.lock'), 'utf8');
  for (const forbidden of ['../cortx/packages/', '../nerax/packages/', '../synax/packages/', 'workspace:', 'link:']) {
    if (lockText.includes(forbidden)) throw new Error(`clean consumer lock contains forbidden source reference: ${forbidden}`);
  }
  writeFileSync(join(artifactsRoot, 'consumer-bun.lock'), lockText);

  const report = [pluginArchive, ...dependencyArchives].map((archive) => ({
    package: packageJson(roots[[pluginArchive, ...dependencyArchives].indexOf(archive)]!).name,
    sourceCommit: sourceCommit(roots[[pluginArchive, ...dependencyArchives].indexOf(archive)]!),
    file: basename(archive),
    sha256: createHash('sha256').update(readFileSync(archive)).digest('hex'),
  }));
  writeFileSync(join(artifactsRoot, 'pack-report.json'), `${JSON.stringify({
    bun: Bun.version,
    platform: process.platform,
    architecture: process.arch,
    coreConformance: 'same public-API suite executed against independently installed tarballs',
    artifacts: report,
  }, null, 2)}\n`);
} finally {
  rmSync(consumer, { recursive: true, force: true });
}

function packageJson(directory: string): any {
  return JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
}

function sourceCommit(directory: string): string {
  const result = Bun.spawnSync(['git', '-C', directory, 'rev-parse', 'HEAD'], { stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(`cannot identify package source commit: ${directory}`);
  return result.stdout.toString().trim();
}

function requireBuiltPackage(directory: string): void {
  const pkg = packageJson(directory);
  for (const entry of [pkg.main, pkg.module, pkg.types].filter((value): value is string => typeof value === 'string')) {
    if (!statSafe(join(directory, entry))) throw new Error(`dependency package is missing ${entry}: ${pkg.name}`);
  }
}

function stageDependencyPackage(directory: string, stagingRoot: string): string {
  const pkg = packageJson(directory);
  const target = join(stagingRoot, pkg.name.replace('@', '').replace('/', '-'));
  mkdirSync(target, { recursive: true });
  const versions = new Map(dependencyRoots.map((root) => {
    const dependency = packageJson(root);
    return [dependency.name, dependency.version] as const;
  }));
  const stagedPackage = structuredClone(pkg);
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies'] as const) {
    if (!stagedPackage[field]) continue;
    for (const [name, range] of Object.entries(stagedPackage[field])) {
      if (typeof range === 'string' && range.startsWith('workspace:')) {
        const version = versions.get(name);
        if (!version) throw new Error(`cannot resolve workspace dependency ${name} for ${pkg.name}`);
        stagedPackage[field][name] = version;
      }
    }
  }
  writeFileSync(join(target, 'package.json'), `${JSON.stringify(stagedPackage, null, 2)}\n`);
  cpSync(join(directory, 'dist'), join(target, 'dist'), { recursive: true });
  return target;
}

function archiveFor(directory: string, output: string): string {
  const pkg = packageJson(directory);
  const expected = `${pkg.name.replace(/^@/, '').replace('/', '-')}-${pkg.version}.tgz`;
  if (!readdirSync(output).includes(expected)) throw new Error(`missing packed archive for ${pkg.name}`);
  return join(output, expected);
}

function auditPluginArchive(archive: string): void {
  const result = Bun.spawnSync(['tar', '-tzf', archive], { stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(`cannot inspect ${archive}: ${result.stderr.toString()}`);
  const entries = result.stdout.toString().trim().split('\n').filter(Boolean);
  const forbidden = entries.filter((entry) =>
    entry.includes('/src/') || entry.includes('/test/') || /(?:bun\.lockb?|tsconfig[^/]*\.json|\.tsbuildinfo)$/.test(entry),
  );
  if (forbidden.length) throw new Error(`${basename(archive)} contains forbidden files: ${forbidden.join(', ')}`);
  for (const required of ['package/package.json', 'package/manifest.json', 'package/LICENSE', 'package/README.md', 'package/dist/LICENSE.semver', 'package/dist/index.js', 'package/dist/index.d.ts']) {
    if (!entries.includes(required)) throw new Error(`${basename(archive)} is missing ${required}`);
  }
  const outsideAllowlist = entries.filter((entry) =>
    !entry.startsWith('package/dist/') &&
    !['package/package.json', 'package/manifest.json', 'package/LICENSE', 'package/README.md', 'package/dist/LICENSE.semver'].includes(entry),
  );
  if (outsideAllowlist.length) throw new Error(`${basename(archive)} contains non-allowlisted files: ${outsideAllowlist.join(', ')}`);
}

async function run(
  command: string[],
  cwd: string,
  env: Record<string, string | undefined> = process.env,
  timeoutMs = 120_000,
): Promise<void> {
  const child = Bun.spawn(command, { cwd, env, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      child.exited.then((code) => ({ kind: 'exit' as const, code })),
      new Promise<{ kind: 'timeout' }>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout({ kind: 'timeout' }), timeoutMs);
      }),
    ]);
    if (result.kind === 'timeout') {
      await terminateProcessTree(child.pid, child.exited);
      throw new Error(`${command.join(' ')} timed out after ${timeoutMs}ms`);
    }
    if (result.code !== 0) throw new Error(`${command.join(' ')} failed with exit code ${result.code}`);
  } finally {
    if (timer) clearTimeout(timer);
    if (isProcessAlive(child.pid)) await terminateProcessTree(child.pid, child.exited);
  }
}

async function terminateProcessTree(pid: number, exited: Promise<number>): Promise<void> {
  const pids = processTree(pid);
  signalProcesses(pids, 'SIGTERM');
  const stopped = await Promise.race([exited.then(() => true), Bun.sleep(1_000).then(() => false)]);
  const survivors = pids.filter(isProcessAlive);
  if (!stopped || survivors.length > 0) signalProcesses(survivors, 'SIGKILL');
  await Promise.race([exited.catch(() => 0), Bun.sleep(1_000)]);
}

function processTree(rootPid: number): number[] {
  if (process.platform === 'win32') return [rootPid];
  const result = Bun.spawnSync(['ps', '-axo', 'pid=,ppid='], { stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) return [rootPid];
  const children = new Map<number, number[]>();
  for (const line of result.stdout.toString().split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)$/);
    if (!match) continue;
    const entries = children.get(Number(match[2])) ?? [];
    entries.push(Number(match[1]));
    children.set(Number(match[2]), entries);
  }
  const ordered: number[] = [];
  const visit = (pid: number): void => {
    for (const childPid of children.get(pid) ?? []) visit(childPid);
    ordered.push(pid);
  };
  visit(rootPid);
  return ordered;
}

function signalProcesses(pids: number[], signal: NodeJS.Signals): void {
  for (const pid of pids) {
    try { process.kill(pid, signal); } catch (error) {
      if ((error as { code?: string }).code !== 'ESRCH') throw error;
    }
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code !== 'ESRCH';
  }
}

function statSafe(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

function runtimeVerifier(): string {
  return `import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { join } from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import plugin, { WORKSPACE_TOOL_IDS } from '@cortx-ai/workspace-tools';
import { WORKSPACE_PROVIDER_CONTRIBUTION } from '@cortx-ai/sdk';
import { createFilesystemPluginRegistry, EffectScope, MemoryPluginSecretsBackend } from '@nerax-ai/plugin';

const consumerRoot = realpathSync(import.meta.dir) + '/';
for (const name of ['@cortx-ai/workspace-tools', '@cortx-ai/core', '@cortx-ai/sdk', '@nerax-ai/plugin', '@synax-ai/core']) {
  if (!realpathSync(fileURLToPath(import.meta.resolve(name))).startsWith(consumerRoot)) {
    throw new Error('packed dependency escaped the isolated consumer: ' + name);
  }
}
const packageDir = join(import.meta.dir, 'node_modules', '@cortx-ai', 'workspace-tools');
if (typeof plugin.setup !== 'function') throw new Error('package export is not a Cortx plugin');
const registry = createFilesystemPluginRegistry({
  appName: 'cortx-workspace-tools-packed-' + crypto.randomUUID(),
  runtimeDomainId: 'packed:workspace-tools:' + crypto.randomUUID(),
  secretsBackend: new MemoryPluginSecretsBackend('packed:workspace-tools'),
  installDependencies: false,
  permissionPolicy: () => true,
  managerOptions: { authorizeCandidate: () => true },
});
const scope = new EffectScope('packed-workspace-tools');
await registry.start();
try {
  const mutation = await registry.install('file:' + packageDir, { enabled: true });
  if (!mutation.accepted) throw new Error('packed install rejected');
  const operation = await mutation.operation.wait();
  if (operation.status !== 'succeeded') throw new Error(operation.diagnostic?.message ?? 'packed activation failed');
  const host = {
    signal: scope.signal,
    abort: (reason) => scope.abort(reason),
    dispose: (_value, reason) => scope.close(reason),
  };
  const retained = [];
  let generationListeners;
  for (const id of WORKSPACE_TOOL_IDS) {
    const lease = await registry.resolveContribution('@cortx-ai/workspace-tools', 'agent.tool', id);
    if (lease.canonicalId !== '@cortx-ai/workspace-tools/' + id) throw new Error('canonical id mismatch: ' + id);
    generationListeners ??= getEventListeners(lease.signal, 'abort').length;
    const tool = await lease.invoke({ workingDirectory: import.meta.dir }, host);
    if (tool.name !== id) throw new Error('tool activation mismatch: ' + id);
    retained.push({ lease, tool });
  }
  const providerLease = await registry.resolveContribution(
    '@cortx-ai/workspace-tools',
    WORKSPACE_PROVIDER_CONTRIBUTION,
    'provider',
  );
  if (providerLease.canonicalId !== '@cortx-ai/workspace-tools/provider') {
    throw new Error('workspace provider canonical id mismatch');
  }
  let providerCloses = 0;
  const provider = await scope.acquire(
    () => providerLease.invoke({}, { ...host, workingDirectory: import.meta.dir }),
    async (value) => { providerCloses++; await value.close?.(); },
  );
  const advertisement = await provider.handshake({
    hostProtocolVersion: 2,
    minimumProtocolVersion: 1,
    requiredCapabilities: ['files', 'browser-preview', 'artifact'],
  });
  assert.equal(advertisement.providerId, '@cortx-ai/workspace-tools');
  assert.equal(providerCloses, 0);
  assert.ok(getEventListeners(scope.signal, 'abort').length > 0);
  const toolContext = { sessionId: 'packed', runId: 1, toolCallId: 'write', workingDirectory: import.meta.dir, logger: {} };
  const write = retained.find(({ tool }) => tool.name === 'write').tool;
  assert.equal((await write.execute({ path: 'before-uninstall.txt', content: 'active' }, toolContext)).success, true);
  assert.equal(existsSync(join(import.meta.dir, 'before-uninstall.txt')), true);
  const edit = retained.find(({ tool }) => tool.name === 'edit').tool;
  const read = retained.find(({ tool }) => tool.name === 'read').tool;
  const path = 'before-uninstall.txt';
  assert.equal((await edit.execute({ path, oldText: 'active', newText: 'updated' }, toolContext)).success, true);
  assert.equal((await read.execute({ path }, toolContext)).output, 'updated');

  const removed = await registry.uninstall('@cortx-ai/workspace-tools');
  assert.equal(removed.accepted, true);
  assert.equal((await removed.operation.wait()).status, 'succeeded');
  assert.equal(scope.signal.aborted, true, 'uninstall must revoke the contribution host');
  await scope.close();
  await scope.close();
  assert.equal(providerCloses, 1, 'the owned provider must close exactly once');
  assert.equal(scope.ownedEffectCount, 0);
  assert.equal(getEventListeners(scope.signal, 'abort').length, 0);
  assert.ok(getEventListeners(providerLease.signal, 'abort').length <= generationListeners);
  for (const { lease, tool } of retained) {
    await assert.rejects(() => lease.invoke({ workingDirectory: import.meta.dir }, host), /revoked/);
    assert.deepEqual(await tool.execute({}, toolContext), { success: false, error: 'Command aborted.' }, 'retained tool must reject after uninstall: ' + tool.name);
    await assert.rejects(() => registry.resolveContribution('@cortx-ai/workspace-tools', 'agent.tool', tool.name));
  }
  await assert.rejects(() => providerLease.invoke({}, { ...host, workingDirectory: import.meta.dir }), /revoked/);
  await write.execute({ path: 'after-uninstall.txt', content: 'must not be written' }, toolContext);
  assert.equal(existsSync(join(import.meta.dir, 'after-uninstall.txt')), false);
} finally {
  try { await scope.close(); } finally { await registry.close(); }
}
console.log('packed workspace-tools lifecycle ok:', WORKSPACE_TOOL_IDS.length, 'tools + provider; install, activation, uninstall, stale references, cleanup, listeners');
`;
}

function declarationConsumer(): string {
  return `import plugin, { createBashTool, WORKSPACE_TOOL_IDS } from '@cortx-ai/workspace-tools';
import type { CortxPluginContext, Tool } from '@cortx-ai/sdk';
import { agentLoop, createEmptyAgentRuntimeExtensions } from '@cortx-ai/core';
const setup: (ctx: CortxPluginContext) => void | Promise<void> = plugin.setup;
const tool: Tool = createBashTool('.');
const tools: Parameters<typeof agentLoop>[0]['tools'] = [tool];
const extensions: Parameters<typeof agentLoop>[0]['extensions'] = createEmptyAgentRuntimeExtensions();
void setup; void tools; void extensions; void WORKSPACE_TOOL_IDS;
`;
}
