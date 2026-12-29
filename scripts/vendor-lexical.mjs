// One-off, dev-only vendor build for the vanilla Lexical editor bundle.
// Application code stays build-free: this script is run manually when
// upgrading Lexical (`npm run vendor:lexical`) and its output is committed.
import { build } from 'esbuild';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'node_modules/lexical/package.json'), 'utf8'));
const VERSION = pkg.version;
const outFile = join(root, 'src/web/vendor/lexical.mjs');

const entry = [
  "export * from 'lexical';",
  "export * from '@lexical/extension';",
  // Re-exported by @lexical/extension from lexical; esbuild drops them when
  // two star-exports collide, so name them explicitly for the app adapter.
  "export { configExtension, defineExtension } from '@lexical/extension';",
  "export * from '@lexical/rich-text';",
  "export * from '@lexical/history';",
  "export * from '@lexical/list';",
  "export * from '@lexical/link';",
  "export * from '@lexical/code';",
].join('\n');

const result = await build({
  absWorkingDir: root,
  stdin: {
    contents: entry,
    resolveDir: root,
    sourcefile: 'vendor-lexical-entry.js',
    loader: 'js',
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  target: ['es2020'],
  minify: true,
  legalComments: 'none',
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  banner: {
    js: `/*! Lexical ${VERSION} (MIT License) - bundled for Pixweft; see THIRD_PARTY.md. Do not edit by hand: run npm run vendor:lexical. */`,
  },
});

if (result.outputFiles.length !== 1) {
  throw new Error(`expected one vendor output, got ${result.outputFiles.length}`);
}
const text = result.outputFiles[0].text;
if (/\bnew Function\b/.test(text) || /\beval\s*\(/.test(text)) {
  throw new Error('vendor bundle contains eval/new Function (CSP violation)');
}

mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, text, 'utf8');
// Ship the upstream MIT license texts next to the bundle for redistribution.
for (const [source, name] of [
  ['node_modules/lexical/LICENSE', 'LICENSE.lexical.txt'],
  ['node_modules/@preact/signals-core/LICENSE', 'LICENSE.signals-core.txt'],
]) {
  writeFileSync(join(root, 'src/web/vendor', name), readFileSync(join(root, source), 'utf8'), 'utf8');
}
const gzip = gzipSync(Buffer.from(text)).length;
console.log(
  `vendor/lexical.mjs: ${(Buffer.byteLength(text) / 1024).toFixed(1)} KB min / ${(gzip / 1024).toFixed(1)} KB gzip (Lexical ${VERSION})`,
);