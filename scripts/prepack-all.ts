import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const output = join(root, '.artifacts', 'plugins');
rmSync(output, { recursive: true, force: true });
mkdirSync(output, { recursive: true });

const child = Bun.spawn(['bun', 'pm', 'pack', '--destination', output], {
  cwd: join(root, 'workspace-tools'),
  stdin: 'inherit',
  stdout: 'inherit',
  stderr: 'inherit',
});
process.exit(await child.exited);
