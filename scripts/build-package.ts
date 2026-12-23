import { existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const packageRoot = resolve(import.meta.dir, '..', 'workspace-tools');
const entry = join(packageRoot, 'src', 'index.ts');
if (!existsSync(entry)) throw new Error(`Missing package entry: ${entry}`);

const dist = join(packageRoot, 'dist');
rmSync(dist, { recursive: true, force: true });

const build = await Bun.build({
  entrypoints: [entry],
  outdir: dist,
  target: 'bun',
  format: 'esm',
  external: ['@cortx/sdk'],
  sourcemap: 'external',
  minify: false,
});
if (!build.success) {
  for (const log of build.logs) console.error(log);
  process.exit(1);
}

const declarations = Bun.spawn(
  ['bunx', '--bun', 'tsc', '-p', 'tsconfig.json', '--emitDeclarationOnly'],
  { cwd: packageRoot, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' },
);
process.exit(await declarations.exited);
