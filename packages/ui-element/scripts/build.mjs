// Build @flui-cloud/mail-ui: run the Angular custom-element build in apps/web,
// then stage main.js + styles.css into this package's dist/ so it can be packed
// and consumed as a plain Web Component bundle.
import { execSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, '..');
const repoRoot = resolve(pkgRoot, '..', '..');
const built = resolve(repoRoot, 'apps/web/dist/element/browser');
const dist = resolve(pkgRoot, 'dist');

const ARTIFACTS = ['main.js', 'styles.css'];

console.log('→ building <flui-mail-console> (apps/web build:element)');
execSync('pnpm --filter web run build:element', { cwd: repoRoot, stdio: 'inherit' });

for (const file of ARTIFACTS) {
  if (!existsSync(resolve(built, file))) {
    throw new Error(`expected build output missing: ${file}`);
  }
}

console.log('→ staging dist/');
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
for (const file of ARTIFACTS) {
  cpSync(resolve(built, file), resolve(dist, file));
}

console.log('✓ @flui-cloud/mail-ui/dist ready (main.js + styles.css)');
