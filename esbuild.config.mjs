import esbuild from 'esbuild';
import { access, copyFile, readFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const production = process.argv[2] === 'production';

const manifest = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8'));
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));

if (manifest.version !== pkg.version) {
  console.error(
    `manifest.json version (${manifest.version}) does not match package.json version (${pkg.version}).`,
  );
  process.exit(1);
}

if (manifest.isDesktopOnly !== true) {
  console.error('manifest.json must declare isDesktopOnly: true.');
  process.exit(1);
}

const external = [
  'obsidian',
  'electron',
  'node:child_process',
  'node:crypto',
  'node:fs',
  'node:fs/promises',
  'node:os',
  'node:path',
  ...builtinModules,
  ...builtinModules.map((name) => `node:${name}`),
];

const options = {
  entryPoints: [path.join(root, 'src/main.ts')],
  bundle: true,
  external,
  format: 'cjs',
  target: 'es2020',
  platform: 'node',
  logLevel: 'info',
  sourcemap: production ? false : 'inline',
  outfile: path.join(root, 'main.js'),
  banner: {
    js: '/* Built from src/main.ts. Desktop-only Obsidian plugin. */',
  },
};

async function copyOptionalStyles() {
  const source = path.join(root, 'src/styles.css');
  try {
    await access(source);
    await copyFile(source, path.join(root, 'styles.css'));
  } catch {
    // styles.css is optional; no source stylesheet is shipped.
  }
}

if (production) {
  await esbuild.build(options);
  await copyOptionalStyles();
  console.log('Built main.js from src/main.ts; manifest.json is the release manifest.');
} else {
  const context = await esbuild.context(options);
  await context.watch();
  await copyOptionalStyles();
  console.log('Watching src/main.ts (Ctrl+C to stop).');
}
