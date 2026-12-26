import { existsSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const packageRoot = resolve(import.meta.dir, '..', 'workspace-tools');
const entry = join(packageRoot, 'src', 'index.ts');
if (!existsSync(entry)) throw new Error(`Missing package entry: ${entry}`);

const dist = join(packageRoot, 'dist');
rmSync(dist, { recursive: true, force: true });

const build = await Bun.build({
  entrypoints: [entry],
  outdir: dist,
  // Registry snapshots contain the artifact, not the consumer's node_modules.
  target: 'node',
  format: 'esm',
  packages: 'bundle',
  minify: true,
});
if (!build.success) {
  for (const log of build.logs) console.error(log);
  process.exit(1);
}

const pluginRoot = dirname(Bun.resolveSync('@nerax-ai/plugin', packageRoot));
const semver = dirname(Bun.resolveSync('semver/package.json', pluginRoot));
await Bun.write(join(dist, 'LICENSE.semver'), Bun.file(join(semver, 'LICENSE')));

const declarations = Bun.spawn(
  ['bunx', '--bun', 'tsc', '-p', 'tsconfig.json', '--emitDeclarationOnly'],
  { cwd: packageRoot, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' },
);
process.exit(await declarations.exited);
