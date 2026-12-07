#!/usr/bin/env node
// CycloneDX 1.5 SBOM of the JavaScript that ships in the desktop app: its production dependencies (bundled into the
// renderer) and the Electron runtime itself. Built from `pnpm list`, because npm-based generators cannot read a
// pnpm workspace. Fails when nothing is found, so an empty SBOM can never be released.
//
// usage: node scripts/sbom-desktop.mjs <output.json>
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const out = process.argv[2];
if (!out) {
  console.error('usage: node scripts/sbom-desktop.mjs <output.json>');
  process.exit(2);
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const desktop = join(root, 'apps', 'desktop');

const raw = execFileSync('pnpm', ['list', '--prod', '--json', '--depth', 'Infinity'], {
  cwd: desktop,
  encoding: 'utf8',
  shell: process.platform === 'win32',
  maxBuffer: 64 * 1024 * 1024,
});
const [tree] = JSON.parse(raw);

function licenseOf(pkgDir) {
  try {
    const pj = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
    const l = pj.license ?? (Array.isArray(pj.licenses) ? pj.licenses.map((x) => x.type).join(' OR ') : undefined);
    return typeof l === 'string' && l ? l : undefined;
  } catch {
    return undefined;
  }
}

function purl(name, version) {
  const [scope, bare] = name.startsWith('@') ? name.split('/') : [null, name];
  return scope ? `pkg:npm/${encodeURIComponent(scope)}/${bare}@${version}` : `pkg:npm/${name}@${version}`;
}

const components = new Map();
function add(name, version, dir, extra = {}) {
  const ref = `${name}@${version}`;
  if (components.has(ref)) return;
  const license = dir ? licenseOf(dir) : undefined;
  components.set(ref, {
    type: 'library',
    'bom-ref': ref,
    name,
    version,
    purl: purl(name, version),
    ...(license ? { licenses: [/^[A-Za-z0-9.+-]+$/.test(license) ? { license: { id: license } } : { expression: license }] } : {}),
    ...extra,
  });
}
function walk(deps) {
  for (const [name, d] of Object.entries(deps ?? {})) {
    if (!d.version || d.version.startsWith('link:')) continue;
    add(name, d.version, d.path);
    walk(d.dependencies);
  }
}
walk(tree.dependencies);

// the Electron runtime ships inside the app even though it is a build-time dependency of the package
const electronDir = join(desktop, 'node_modules', 'electron');
const electron = JSON.parse(readFileSync(join(electronDir, 'package.json'), 'utf8'));
add('electron', electron.version, electronDir, {
  type: 'framework',
  description: 'Electron runtime (Chromium, Node.js) bundled with the desktop app',
});

if (components.size < 2) {
  console.error(`SBOM would list only ${components.size} component(s); refusing to write it.`);
  process.exit(1);
}

const app = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'));
const bom = {
  bomFormat: 'CycloneDX',
  specVersion: '1.5',
  serialNumber: `urn:uuid:${randomUUID()}`,
  version: 1,
  metadata: {
    timestamp: new Date().toISOString(),
    tools: { components: [{ type: 'application', name: 'sbom-desktop.mjs', group: 'invoice-parser' }] },
    component: {
      type: 'application',
      'bom-ref': `${app.name}@${app.version}`,
      name: app.productName ?? app.name,
      version: app.version,
      description: app.description,
    },
  },
  components: [...components.values()].sort((a, b) => a['bom-ref'].localeCompare(b['bom-ref'])),
  dependencies: [{ ref: `${app.name}@${app.version}`, dependsOn: [...components.keys()].sort() }],
};
const text = JSON.stringify(bom, null, 2) + '\n';
writeFileSync(out, text);
console.log(
  `wrote ${out}: ${components.size} components, sha256 ${createHash('sha256').update(text).digest('hex').slice(0, 16)}…`,
);
