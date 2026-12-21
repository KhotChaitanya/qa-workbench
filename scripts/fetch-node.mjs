#!/usr/bin/env node
// Fetch the pinned Node runtime for packaging (C-10a, design §3.9) into vendor/node/<platform>-<arch>/.
// The archive's SHA-256 must match runtime/manifest.json, or nothing is extracted.
// Usage: node scripts/fetch-node.mjs [--platform darwin|win32] [--arch arm64|x64]
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : dflt;
};
const platform = arg('platform', process.platform);
const arch = arg('arch', process.arch);
const key = `${platform}-${arch}`;
const manifest = JSON.parse(readFileSync(path.join(repo, 'runtime', 'manifest.json'), 'utf8'));
const entry = manifest.node.archives[key];
if (!entry) throw new Error(`no pinned Node archive for ${key}`);

const dest = path.join(repo, 'vendor', 'node', key);
const stamp = path.join(dest, '.qawb-node.json');
if (existsSync(stamp) && JSON.parse(readFileSync(stamp, 'utf8')).sha256 === entry.sha256) {
  console.log(`vendor/node/${key}: Node ${manifest.node.version} already present`);
  process.exit(0);
}

const url = `https://nodejs.org/dist/v${manifest.node.version}/${entry.file}`;
console.log(`downloading ${url}`);
const res = await fetch(url);
if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
const buf = Buffer.from(await res.arrayBuffer());
const sha = createHash('sha256').update(buf).digest('hex');
if (sha !== entry.sha256) throw new Error(`checksum mismatch for ${entry.file}: got ${sha}, pinned ${entry.sha256}`);

const tmp = mkdtempSync(path.join(os.tmpdir(), 'qawb-node-'));
try {
  const archive = path.join(tmp, entry.file);
  writeFileSync(archive, buf);
  // bsdtar (macOS, Windows 10+) reads both .tar.gz and .zip.
  execFileSync('tar', ['-xf', archive, '-C', tmp]);
  const top = path.join(tmp, entry.file.replace(/\.(tar\.gz|zip)$/, ''));
  // Headers, docs and corepack are not needed to run tests.
  for (const extra of ['include', 'share', 'CHANGELOG.md', 'README.md', 'corepack', 'corepack.cmd', 'bin/corepack', 'lib/node_modules/corepack', 'node_modules/corepack']) {
    rmSync(path.join(top, extra), { recursive: true, force: true });
  }
  writeFileSync(path.join(top, '.qawb-node.json'), `${JSON.stringify({ version: manifest.node.version, key, sha256: sha }, null, 2)}\n`);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(path.dirname(dest), { recursive: true });
  renameSync(top, dest);
  console.log(`vendor/node/${key}: Node ${manifest.node.version} (sha256 ok)`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
