import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

// This is a consumer build, not another workspace/package or a source alias.
const value = (name: string) => {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
};
const archivesArg = value('--archives') ?? process.env.CORTX_UI_ARCHIVES;
if (!archivesArg) throw new Error('Usage: bun scripts/ui-composition.ts --archives <verified tarball directory> [--headless] [--serve]');
const archives = await realpath(archivesArg);
const headless = process.argv.includes('--headless');
if (headless && process.argv.includes('--serve')) throw new Error('Headless does not serve a Web page');
const source = resolve(import.meta.dir, '../examples/ui-composition');
const consumer = await mkdtemp(join(tmpdir(), `cortx-ops-${headless ? 'headless' : 'ui'}-`));
const manifest = JSON.parse(await readFile(join(archives, 'sha256.json'), 'utf8')) as Record<string, { archive: string; sha256: string }>;
const names = headless
  ? ['@cortx-ai/sdk', '@cortx-ai/core', '@nerax-ai/plugin', '@nerax-ai/logger', '@nerax-ai/storage', '@synax-ai/sdk']
  : Object.keys(manifest);
const dependencies: Record<string, string> = {};
const report: Record<string, { archive: string; sha256: string }> = {};
await mkdir(join(consumer, 'archives'));
for (const name of names) {
  const entry = manifest[name];
  if (!entry || basename(entry.archive) !== entry.archive) throw new Error(`Invalid archive entry: ${name}`);
  const bytes = await readFile(join(archives, entry.archive));
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== entry.sha256) throw new Error(`Archive digest mismatch: ${name}`);
  await writeFile(join(consumer, 'archives', entry.archive), bytes);
  dependencies[name] = `file:./archives/${entry.archive}`;
  report[name] = { archive: entry.archive, sha256: digest };
}
const thirdParty = headless ? {} : {
  react: '19.2.6', 'react-dom': '19.2.6', ink: '7.1.0', '@types/react': '19.2.14', '@types/react-dom': '19.2.3', '@fontsource/ibm-plex-mono': '5.2.7',
};
await writeFile(join(consumer, 'package.json'), JSON.stringify({
  name: 'cortx-ops-isolated-consumer', version: '0.0.0', private: true, type: 'module',
  dependencies: { ...dependencies, ...thirdParty }, overrides: dependencies,
  devDependencies: { typescript: '5.9.3', ...(headless ? {} : { 'bun-types': '1.3.14' }), '@types/node': '25.5.0' },
}, null, 2));
await cp(source, join(consumer, 'example'), { recursive: true });
await mkdir(join(consumer, 'cache'));
const env = { ...process.env, NODE_PATH: undefined, BUN_INSTALL_CACHE_DIR: join(consumer, 'cache'),
  XDG_CONFIG_HOME: join(consumer, 'xdg/config'), XDG_DATA_HOME: join(consumer, 'xdg/data'), XDG_STATE_HOME: join(consumer, 'xdg/state') };
async function run(command: string[]) {
  console.log(`$ ${command.join(' ')}`);
  const child = Bun.spawn(command, { cwd: consumer, env, stdout: 'inherit', stderr: 'inherit', stdin: 'inherit' });
  const code = await child.exited;
  if (code) throw new Error(`Consumer command failed (${code}); preserved at ${consumer}`);
}
console.log(`OPS_CONSUMER=${consumer}`);
await run(['bun', 'install', '--ignore-scripts']);
await rm(join(consumer, 'node_modules'), { recursive: true });
await run(['bun', 'install', '--frozen-lockfile', '--ignore-scripts']);
const lock = await readFile(join(consumer, 'bun.lock'), 'utf8');
if (/workspace:|link:|\.\.\/(?:cortx|nerax|synax)\/packages/.test(lock)) throw new Error('Consumer lock leaked workspace sources');
if (headless && /"(?:react|react-dom|ink|@cortx-ai\/(?:client|tui|server|runtime))"/.test(lock)) throw new Error('Headless install leaked UI closure');
await writeFile(join(consumer, 'package-proof.json'), JSON.stringify({ packages: report, headless, lockSha256: createHash('sha256').update(lock).digest('hex') }, null, 2));
await run(['bun', '--no-env-file', 'node_modules/typescript/bin/tsc', '-p', headless ? 'example/tsconfig.headless.json' : 'example/tsconfig.json']);
if (!headless) await run(['bun', '--no-env-file', 'example/build.ts']);
await run(['bun', '--no-env-file', 'test', ...(headless ? ['./example/headless.check.ts'] : ['./example/composition.check.tsx', './example/http.check.ts', './example/reconfigure.check.ts', './example/web.check.tsx'])]);
if (!headless) {
  const child = Bun.spawn([process.execPath, '--no-env-file', import.meta.path, '--archives', archives, '--headless'], { stdout: 'inherit', stderr: 'inherit', env });
  if (await child.exited) throw new Error('Independent headless consumer failed');
}
if (process.argv.includes('--serve')) await run(['bun', '--no-env-file', 'example/server.ts']);
console.log(`OPS_CONSUMER_PASSED=${consumer}`);
