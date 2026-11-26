#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let failures = 0;
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}`
    + (ok ? '' : `\n         expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`));
};

// Loads the config in a fresh process with DATABASE_PATH set as given, and
// opens the database, which is the step that used to leave a stray file.
const boot = (value) => spawnSync(process.execPath, ['--input-type=module', '-e',
  "await import('./src/config.js'); await import('./src/db/index.js'); console.log('opened');"], {
  cwd: ROOT,
  env: { ...process.env, DATABASE_PATH: value },
  encoding: 'utf8',
});
const stray = () => ['undefined', 'undefined-wal', 'undefined-shm', 'null', 'null-wal', 'null-shm']
  .filter((f) => fs.existsSync(path.join(ROOT, f)));

console.log('\n- a database path that was never filled in -');
for (const value of ['undefined', 'null']) {
  const run = boot(value);
  check(`"${value}" stops it from starting`, run.status !== 0, true);
  check('and says why', run.stderr.includes(`DATABASE_PATH is the text "${value}"`), true);
}
check('no stray database is left at the root', stray(), []);

console.log('\n- a real path still works -');
const dir = fs.mkdtempSync(path.join(ROOT, '.tmp-test-config-'));
const ok = boot(path.join(dir, 'real.db'));
check('it opens', ok.stdout.trim().endsWith('opened'), true);
fs.rmSync(dir, { recursive: true, force: true });

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exitCode = failures ? 1 : 0;
