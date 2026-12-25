// Builds the web UI into the folder `web`. It needs a checkout of Marquez whose folder `web` has its packages:
//   git clone --branch 0.51.1 https://github.com/MarquezProject/marquez && cd marquez/web && npm ci --ignore-scripts
//   node scripts/web-ui/build.mjs path/to/marquez/web
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants } from 'node:zlib';

const here = fileURLToPath(new URL('.', import.meta.url));
const target = fileURLToPath(new URL('../../web/', import.meta.url));
const source = resolve(process.argv[2] ?? '.');

let output = process.env.OUTPUT;
if (!output) {
  output = mkdtempSync(join(tmpdir(), 'marquez-web-'));
  const webpack = join(source, 'node_modules/webpack/bin/webpack.js');
  execFileSync(process.execPath, [webpack, '--config', join(here, 'webpack.config.cjs')], {
    cwd: source,
    env: { ...process.env, OUTPUT: output },
    stdio: 'inherit',
  });
}

rmSync(target, { recursive: true, force: true });
cpSync(output, target, { recursive: true });
cpSync(join(here, 'index.html'), join(target, 'index.html'));
for (const name of readdirSync(target, { recursive: true }).filter((name) => /\.(js|ttf)$/.test(name))) {
  const bytes = readFileSync(join(target, name));
  writeFileSync(
    join(target, `${name}.br`),
    brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length } }),
  );
  rmSync(join(target, name));
}
