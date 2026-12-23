import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const root = import.meta.dir;
const output = join(root, 'dist');
await mkdir(output, { recursive: true });
for (const entry of ['web', 'page']) {
  const built = await Bun.build({ entrypoints: [join(root, `${entry}.tsx`)], outdir: output, naming: `${entry}.js`, target: 'browser', format: 'esm', minify: true,
    splitting: false, define: { 'process.env.NODE_ENV': JSON.stringify('production') } });
  if (!built.success || built.outputs.length !== 1) throw new Error(`Self-contained ${entry} build failed: ${built.logs.join('\n')}`);
}
await copyFile(join(root, 'theme.css'), join(output, 'theme.css'));
// Exact npm release, installed under the independent consumer's frozen lock.
const fontPackage = resolve(root, '../node_modules/@fontsource/ibm-plex-mono');
const font = await readFile(join(fontPackage, 'files/ibm-plex-mono-latin-400-normal.woff2'));
if (font.subarray(0, 4).toString() !== 'wOF2') throw new Error('Expected a real WOFF2 font');
await writeFile(join(output, 'ops-mono.woff2'), font);
await copyFile(join(fontPackage, 'LICENSE'), join(output, 'FONT-LICENSE.txt'));
await writeFile(join(output, 'font-provenance.json'), JSON.stringify({
  name: 'IBM Plex Mono', package: '@fontsource/ibm-plex-mono', version: '5.2.7', license: 'OFL-1.1',
  source: 'https://registry.npmjs.org/@fontsource/ibm-plex-mono/-/ibm-plex-mono-5.2.7.tgz',
  file: 'files/ibm-plex-mono-latin-400-normal.woff2', sha256: createHash('sha256').update(font).digest('hex'),
}, null, 2));
console.log(`OPS_BUILD=${output}`);
