// Which task may act on a leased device, and the guard command. Temporary state
// directory and a made-up UDID only: every refusal happens before host tools are used.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/simops.mjs', import.meta.url));
const UDID = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';
const CONSOLE = '锋远总控'; // the name every console task shares
const started = execFileSync('ps', ['-p', String(process.pid), '-o', 'lstart='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', LANG: 'C', TZ: 'UTC0' } }).trim();
const TASK = { udid: UDID, owner: CONSOLE, note: 'selftest', work: 'B', holder_pid: process.pid, holder_started: started, started_helper: false, helper_pid: null, acquired_at: 'x' };
const ENV = { FY_SIM_OWNER: CONSOLE, FY_SIM_NOTE: 'selftest', FY_SIM_WORK: 'B' };

async function isolated(lease, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'simops-task-'));
  const children = [];
  const base = { ...process.env, SIMOPS_STATE_DIR: dir, TMPDIR: dir, SIMOPS_SERVE_SIM: path.join(dir, 'absent'), PATH: `${dir}:${process.env.PATH}` };
  for (const k of Object.keys(base)) if (k.startsWith('FY_')) delete base[k];
  const file = path.join(dir, 'leases', `${UDID}.json`), plan = path.join(dir, 'plan.json');
  const f = {
    file, lock: path.join(dir, 'locks', UDID),
    write: l => fs.writeFileSync(file, JSON.stringify(l)),
    raw: () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null),
    run: (cmd, owner, env = {}, ...extra) => {
      const r = spawnSync(process.execPath, [script, cmd, '--udid', UDID, '--owner', owner, ...(cmd === 'run' ? ['--plan', plan] : []), ...extra],
        { env: { ...base, ...env }, encoding: 'utf8', input: '', timeout: 15000 });
      return { code: r.status, err: r.stderr.trim(), out: r.stdout, json: JSON.parse(r.stdout) };
    },
    guard: async (owner, env = {}) => {
      const child = spawn(process.execPath, [script, 'guard', '--udid', UDID, '--owner', owner], { env: { ...base, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
      children.push(child);
      const exit = new Promise(r => child.on('exit', (code, signal) => r({ code, signal })));
      const line = await new Promise((ok, no) => { child.stdout.once('data', d => ok(String(d))); child.once('exit', () => no(new Error('guard exited early'))); });
      return { child, exit, line };
    },
  };
  try {
    fs.mkdirSync(path.join(dir, 'leases'));
    fs.writeFileSync(path.join(dir, 'xcrun'), '#!/bin/sh\necho \'{"devices":{}}\'\n', { mode: 0o755 }); // no real device is ever listed
    fs.writeFileSync(plan, JSON.stringify({ steps: [{ assert: { label: 'Ready' } }] }));
    if (lease) f.write(lease);
    await fn(f);
  } finally {
    for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
function refused(r, pattern) {
  assert.equal(r.code, 4, r.out);
  assert.equal(r.json.ok, undefined);
  assert.equal(r.json.state, 'SIM_BUSY');
  assert.equal(r.err, `SIM_BUSY ${UDID}`);
  assert.match(r.json.error, pattern);
}

test('a handed-over task of the same owner can neither act nor clean up', () => isolated(
  { ...TASK, started_helper: true, helper_pid: process.pid }, f => {
    const before = f.raw();
    for (const cmd of ['start', 'run', 'stop', 'guard'])
      for (const env of [{ ...ENV, FY_SIM_WORK: 'A' }, { ...ENV, FY_SIM_NOTE: 'other' }, { FY_SIM_OWNER: CONSOLE, FY_SIM_NOTE: 'selftest' },
        { FY_SIM_OWNER: CONSOLE, FY_SIM_WORK: 'B' }, { FY_TASK_CONTEXT: '' }, { FY_TASK_CONTEXT: '', FY_SIM_NOTE: 'selftest' }]) {
        refused(f.run(cmd, CONSOLE, env), /another task/);
        assert.equal(f.raw(), before);
        assert.equal(fs.existsSync(f.lock), false);
      }
  }));

test('a dispatched call without its lease is refused and registers nothing; stop has nothing to do', () => isolated(null, f => {
  for (const env of [ENV, { FY_TASK_CONTEXT: '' }])
    for (const cmd of ['start', 'run', 'guard']) {
      const r = f.run(cmd, CONSOLE, env);
      assert.equal(r.code, 4, r.out);
      assert.equal(r.json.state, undefined, 'waiting would not help');
      assert.equal(f.raw(), null);
    }
  assert.equal(f.run('guard', 'fy-s1').code, 4);
  assert.equal(f.run('guard', 'solo', {}, '--require-lease', 'yes').code, 4);
  assert.equal(f.run('stop', CONSOLE, ENV).code, 0);
  assert.equal(f.raw(), null);
}));

test('a dispatched call never reclaims another owner, however old the lease is', () => isolated(
  { ...TASK, owner: 'gone', holder_pid: 2147483646, holder_started: 'exited' }, f => {
    const before = f.raw();
    for (const cmd of ['start', 'run', 'guard']) refused(f.run(cmd, CONSOLE, ENV), /leased by "gone"/);
    refused(f.run('guard', 'solo'), /leased by "gone"/);
    assert.equal(f.raw(), before);
  }));

test('the recorded holder must still be the same process for a dispatched work', () => isolated(TASK, f => {
  assert.deepEqual(f.run('guard', CONSOLE, ENV).json, { ok: true, udid: UDID, owner: CONSOLE, lease: true });
  for (const [change, why] of [[{ holder_started: 'Thu Jan  1 00:00:00 1970' }, /another process/], [{ holder_pid: 2147483646 }, /exited/],
    [{ holder_pid: undefined }, /no holder process/], [{ holder_started: undefined }, /cannot be compared/], [{ udid: undefined }, /does not name/]]) {
    f.write({ ...TASK, ...change });
    const before = f.raw();
    for (const cmd of ['start', 'run', 'stop', 'guard']) refused(f.run(cmd, CONSOLE, ENV), why);
    assert.equal(f.raw(), before);
  }
}));

test('the shared name without a task cannot drive, start or close a task, whether or not its process is alive', () => isolated(TASK, f => {
  for (const change of [{}, { holder_pid: 2147483646 }, { holder_pid: undefined, holder_started: undefined, held_at: 'x' }, { work: '' }]) {
    f.write({ ...TASK, started_helper: true, helper_pid: process.pid, ...change });
    const before = f.raw();
    for (const cmd of ['start', 'run', 'guard']) refused(f.run(cmd, CONSOLE), /FY_SIM_NOTE/);
    assert.match(f.run('stop', CONSOLE).json.helper, /^kept/);
    assert.equal(f.raw(), before);
  }
  // The console then gives it back with all three fields.
  f.write({ ...TASK, holder_pid: 2147483646 });
  assert.equal(f.run('release', CONSOLE, {}, '--note', 'selftest', '--work', 'B').json.released, true);
}));

test('an old dispatched task cannot register itself again; its dispatcher can hand over', () => isolated(
  { ...TASK, holder_pid: 2147483646 }, f => {
    const before = f.raw(), old = { ...ENV, FY_SIM_WORK: 'A' };
    const hold = (env, work) => f.run('hold', CONSOLE, env, '--note', 'selftest', '--work', work, '--holder-pid', String(process.pid));
    refused(hold(old, 'A'), /another task/);
    refused(hold({ FY_TASK_CONTEXT: '' }, 'A'), /another task/);
    assert.equal(f.raw(), before);
    assert.equal(hold(ENV, 'B').json.reentered, true);
    fs.rmSync(f.file);
    assert.equal(hold(old, 'A').code, 4);
    assert.equal(f.raw(), null);
    assert.equal(hold({}, 'C').code, 0);
  }));

test('guard checks the device named on the lease, also for an independent caller', () => isolated(null, f => {
  for (const udid of [undefined, '11111111-2222-3333-4444-555555555555']) {
    f.write({ udid, owner: 'solo' });
    refused(f.run('guard', 'solo'), /does not name/);
  }
  f.write({ udid: UDID, owner: 'solo', note: 'n', work: 'w' });
  refused(f.run('guard', 'solo', { FY_SIM_NOTE: 'n' }), /no FY_SIM_WORK/);
  refused(f.run('guard', 'solo', { FY_SIM_NOTE: 'n', FY_SIM_WORK: 'w' }), /no holder process/);
  f.write({ udid: UDID, owner: 'solo', note: 'n' });
  assert.equal(f.run('guard', 'solo', { FY_SIM_NOTE: 'n' }).json.ok, true);
  for (const cmd of ['start', 'run']) assert.equal(f.run(cmd, 'solo').code, 1, 'own name, own hold: identity passes, no device here');
}));

test('independent and fy- session calls keep working', () => isolated(null, f => {
  assert.deepEqual(f.run('guard', 'solo').json, { ok: true, udid: UDID, owner: 'solo', lease: false });
  assert.equal(f.raw(), null, 'guard registers nothing');
  const own = { FY_SIM_OWNER: 'fy-s1' };
  assert.equal(f.run('hold', 'fy-s1', own, '--note', 'install').code, 0);
  assert.equal(f.run('guard', 'fy-s1', own).json.ok, true, 'a session needs no note and no holder process');
  // Identity passed: both go on to the next step, which fails here for lack of a device.
  for (const cmd of ['start', 'run']) assert.equal(f.run(cmd, 'fy-s1', own).code, 1);
  // The console gives a session's device back with the owner name alone.
  assert.equal(f.run('stop', 'fy-s1').code, 0);
  assert.equal(f.run('release', 'fy-s1', {}, '--note', 'install').json.released, true);
  assert.equal(f.raw(), null);
}));

test('guard: wrong owner, bad option and unreadable lease never print ok', () => isolated(null, f => {
  assert.equal(f.run('guard', 'solo', { FY_SIM_OWNER: 'fy-s1' }).code, 2);
  assert.equal(f.run('guard', 'solo', {}, '--require-lease', 'no').code, 2);
  fs.writeFileSync(f.file, '{');
  const r = f.run('guard', 'solo');
  assert.equal(r.code, 4);
  assert.equal(r.json.ok, undefined);
}));

test('guard holds the device lock until stdin ends', () => isolated(TASK, async f => {
  const g = await f.guard(CONSOLE, ENV);
  assert.equal(g.line, JSON.stringify({ ok: true, udid: UDID, owner: CONSOLE, lease: true }) + '\n');
  const before = f.raw();
  for (const [cmd, ...extra] of [['start'], ['run'], ['stop'], ['guard'], ['hold', '--note', 'selftest', '--work', 'B'], ['release', '--note', 'selftest', '--work', 'B']])
    refused(f.run(cmd, CONSOLE, ENV, ...extra), /command in progress/);
  assert.equal(f.raw(), before);
  g.child.stdin.write('still working\n');
  assert.equal(fs.existsSync(f.lock), true);
  g.child.stdin.end();
  assert.deepEqual(await g.exit, { code: 0, signal: null });
  assert.equal(fs.existsSync(f.lock), false);
}));

test('a signalled guard releases the lock and does not exit 0', () => isolated(null, async f => {
  for (const signal of ['SIGTERM', 'SIGHUP']) {
    const g = await f.guard('solo');
    g.child.kill(signal);
    assert.deepEqual(await g.exit, { code: 1, signal: null });
    assert.equal(fs.existsSync(f.lock), false);
  }
}));
