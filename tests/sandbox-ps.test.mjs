// macOS sandboxes refuse to exec setuid ps. The fallback must read exactly what ps prints,
// or a lease taken inside a sandbox would look like a different process from outside.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/simops.mjs', import.meta.url));
const udid = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';
const box = ['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)'];
const skip = process.platform !== 'darwin' || spawnSync(box[0], [...box.slice(1), '/usr/bin/true']).status !== 0
  ? 'needs macOS sandbox-exec' : false;
const ps = (pid, field) => spawnSync('/bin/ps', ['-p', String(pid), '-o', `${field}=`],
  { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', LANG: 'C', TZ: 'UTC0' } }).stdout.trim();

test('inside a sandbox the fallback reads the same start time and arguments as ps', { skip }, async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1e4)', 'a b', udid], { stdio: 'ignore', env: { ...process.env, SECRET_MARK: 'do-not-print' } });
  try {
    await new Promise(r => setTimeout(r, 300));
    const py = fs.readFileSync(script, 'utf8').match(/const PROC_PY = `([\s\S]*?)`;/)[1].replaceAll('\\\\', '\\');
    const read = (field, pid) => spawnSync(box[0], [...box.slice(1), '/usr/bin/python3', '-I', '-c', py, field, String(pid)], { encoding: 'utf8' });
    for (const field of ['lstart', 'args']) {
      const got = read(field, child.pid);
      assert.equal(got.stdout.trim(), ps(child.pid, field), got.stderr);
      assert.ok(got.stdout.trim());
      assert.ok(!got.stdout.includes('do-not-print'));
    }
    assert.notEqual(read('lstart', 2147483646).status, 0);
  } finally { child.kill(); }
});

test('hold outside and inside a sandbox recognise each other; release works inside', { skip }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'simops-sandbox-'));
  try {
    const run = (sandboxed, cmd, ...more) => {
      const args = [process.execPath, script, cmd, '--udid', udid, '--owner', 'me', '--note', 't', ...more];
      const [exe, ...rest] = sandboxed ? [...box, ...args] : args;
      const r = spawnSync(exe, rest, { encoding: 'utf8', env: { ...process.env, SIMOPS_STATE_DIR: dir } });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      return JSON.parse(r.stdout);
    };
    const lease = () => JSON.parse(fs.readFileSync(path.join(dir, 'leases', `${udid}.json`), 'utf8'));
    const pid = ['--holder-pid', String(process.pid)];
    for (const first of [false, true]) {
      run(first, 'hold', ...pid);
      const started = lease().holder_started;
      assert.equal(started, ps(process.pid, 'lstart'));
      assert.equal(run(!first, 'hold', ...pid).reentered, true);
      assert.equal(lease().holder_started, started);
      assert.equal(run(!first, 'release').released, true);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
