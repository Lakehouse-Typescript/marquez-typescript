// Type-checks every TypeScript example of the documentation against the built package.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const folder = `${root}.docs-check/`;
rmSync(folder, { recursive: true, force: true });
mkdirSync(folder);
let count = 0;
for (const file of ['README.md', ...readdirSync(`${root}docs`).map((name) => `docs/${name}`)]) {
  const examples = readFileSync(root + file, 'utf8').matchAll(/^```ts\n(.*?)^```/gms);
  for (const [i, [, code]] of [...examples].entries()) {
    writeFileSync(`${folder}${file.replaceAll(/\W/g, '-')}-${i + 1}.ts`, `${code}\nexport {};\n`);
    count++;
  }
}
const compilerOptions = {
  target: 'ES2023', lib: ['ESNext', 'DOM', 'DOM.Iterable'], module: 'NodeNext', types: ['node'],
  strict: true, noUncheckedIndexedAccess: true, noPropertyAccessFromIndexSignature: true, exactOptionalPropertyTypes: true, skipLibCheck: true, noEmit: true,
};
writeFileSync(`${folder}tsconfig.json`, JSON.stringify({ compilerOptions, include: ['*.ts'] }));
try {
  execFileSync(process.execPath, [`${root}node_modules/typescript/bin/tsc`, '-p', folder], { stdio: 'inherit' });
  console.log(`${count} examples are fine`);
} finally {
  rmSync(folder, { recursive: true, force: true });
}
