import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const script = fileURLToPath(new URL('../scripts/simops.mjs', import.meta.url));
const udid = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';
function isolated(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'simops-cli-'));
  try {
    fs.mkdirSync(path.join(dir, 'leases'));
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { env: { ...process.env, SIMOPS_STATE_DIR: dir }, encoding: 'utf8', timeout: 5000 });
    fn(dir, run);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('CLI uses the same command lock for lowercase/uppercase UDID, before touching a device', () => isolated((dir, run) => {
  fs.mkdirSync(path.join(dir, 'locks', udid), { recursive: true });
  const plan = path.join(dir, 'plan.json');
  fs.writeFileSync(plan, JSON.stringify({ steps: [{ assert: { label: 'Ready' } }] }));
  for (const command of ['start', 'run', 'stop', 'hold', 'release']) {
    const extra = command === 'run' ? ['--plan', plan] : [];
    if (command === 'hold' || command === 'release') extra.push('--note', 'test');
    const r = run(command, '--udid', udid.toLowerCase(), '--owner', 'test', ...extra);
    assert.equal(r.status, 4, r.stdout + r.stderr);
    assert.equal(JSON.parse(r.stdout).state, 'SIM_BUSY');
    assert.match(r.stderr, new RegExp(`^SIM_BUSY ${udid}$`, 'm'));
  }
}));

test('CLI marks a device leased by another owner as SIM_BUSY; a missing lease is not busy', () => isolated((dir, run) => {
  fs.writeFileSync(path.join(dir, 'leases', `${udid}.json`), JSON.stringify({ udid, owner: 'other', acquired_at: new Date().toISOString() }));
  const plan = path.join(dir, 'plan.json');
  fs.writeFileSync(plan, JSON.stringify({ steps: [{ assert: { label: 'Ready' } }] }));
  const r = run('run', '--udid', udid, '--owner', 'me', '--plan', plan);
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).state, 'SIM_BUSY');
  assert.match(r.stderr, /^SIM_BUSY /m);
  fs.rmSync(path.join(dir, 'leases', `${udid}.json`));
  const missing = run('run', '--udid', udid, '--owner', 'me', '--plan', plan);
  assert.equal(missing.status, 4, missing.stdout + missing.stderr);
  assert.equal(JSON.parse(missing.stdout).state, undefined);
  assert.doesNotMatch(missing.stderr, /SIM_BUSY/);
}));

test('CLI rejects a malformed later plan before connecting and releases command lock', () => isolated((dir, run) => {
  fs.writeFileSync(path.join(dir, 'leases', `${udid}.json`), JSON.stringify({ udid, owner: 'test' }));
  const file = path.join(dir, 'plan.json');
  fs.writeFileSync(file, JSON.stringify({ steps: [{ type: 'first' }, { type: 42 }] }));
  const r = run('run', '--udid', udid, '--owner', 'test', '--plan', file);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /type supports/);
  assert.equal(fs.existsSync(path.join(dir, 'locks', udid)), false);
}));

test('CLI stop does not erase an unreadable lease', () => isolated((dir, run) => {
  const file = path.join(dir, 'leases', `${udid}.json`);
  fs.writeFileSync(file, '{broken');
  const r = run('stop', '--udid', udid, '--owner', 'test');
  assert.equal(r.status, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
}));

// check: offline plan format check, no --udid, never creates a lease or lock.
function checkPlan(body) {
  let res;
  isolated((dir, run) => {
    const f = path.join(dir, 'plan.json');
    fs.writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body));
    const r = run('check', '--plan', f);
    res = { code: r.status, out: JSON.parse(r.stdout), raw: r.stdout + r.stderr,
      state: fs.readdirSync(dir).filter(x => x !== 'plan.json'), leases: fs.readdirSync(path.join(dir, 'leases')) };
  });
  assert.deepEqual(res.state, ['leases'], 'check must not create locks or other state');
  assert.deepEqual(res.leases, []);
  return res;
}

test('CLI check accepts a valid plan and reports steps/commit', () => {
  const r = checkPlan({ strict_commit: true, steps: [
    { tap: { id: 'next' }, expect: { label: 'Name' } },
    { tap: { label: 'Submit' }, commit: true, expect: { label: 'Done' } },
  ] });
  assert.equal(r.code, 0, r.raw);
  assert.deepEqual(r.out, { status: 'ok', steps: 2, commit: true, strict_commit: true, note: '没有校验设备号' });
});

test('CLI check rejects more than 20 steps with a split hint', () => {
  const r = checkPlan({ steps: Array.from({ length: 21 }, () => ({ type: 'a' })) });
  assert.equal(r.code, 2, r.raw);
  assert.equal(r.out.status, 'error');
  assert.match(r.out.error, /21 items.*拆成两组，提交单独一组/);
});

test('CLI check names the step and field for mutually exclusive tap locators', () => {
  const r = checkPlan({ steps: [{ tap: { id: 'a', x: 10, y: 20 }, expect: { label: 'b' } }] });
  assert.equal(r.code, 2, r.raw);
  assert.equal(r.out.step, 0);
  assert.equal(r.out.field, 'tap');
  assert.match(r.out.error, /第 1 步.*mutually exclusive/);
});

test('CLI check reports unreadable JSON', () => {
  const r = checkPlan('{"steps": [');
  assert.equal(r.code, 2, r.raw);
  assert.equal(r.out.status, 'error');
  assert.match(r.out.error, /cannot read plan/);
});

test('check and run validate CLI and plan UDIDs with the same errors', () => isolated((dir, run) => {
  const file = path.join(dir, 'plan.json');
  const steps = [{ assert: { label: 'Ready' } }];
  for (const [cli, planId, expected] of [
    ['bad', udid, /8-4-4-4-12/], [udid, 'bad', /8-4-4-4-12/], [udid, '', /8-4-4-4-12/],
    [udid, udid.replace('A', 'B'), /differs/],
  ]) {
    fs.writeFileSync(file, JSON.stringify({ steps, udid: planId }));
    const check = run('check', '--udid', cli, '--plan', file);
    const exec = run('run', '--udid', cli, '--owner', 'test', '--plan', file);
    assert.equal(check.status, 2);
    assert.equal(exec.status, 2);
    assert.equal(check.stdout, exec.stdout);
    assert.match(JSON.parse(check.stdout).error, expected);
  }
  fs.writeFileSync(file, JSON.stringify({ steps, udid: 'bad' }));
  assert.equal(run('check', '--plan', file).status, 2);
  fs.writeFileSync(file, JSON.stringify({ steps, udid: udid.toLowerCase() }));
  assert.equal(JSON.parse(run('check', '--plan', file).stdout).udid, udid);
  fs.writeFileSync(file, JSON.stringify({ steps }));
  assert.equal(JSON.parse(run('check', '--plan', file, '--udid', udid).stdout).udid, udid);
  assert.equal(fs.existsSync(path.join(dir, 'locks')), false);
}));

// ---- start_pending left by a session that died mid-start (12-12, 52ECB205) ----
import { reclaimCheck, pendingHelperGone } from '../scripts/lib/lifecycle.mjs';
const old = new Date(Date.now() - 3600e3).toISOString();
const pending = (extra = {}) => ({ udid, owner: 'fy-old', acquired_at: old, started_helper: false, helper_pid: null, start_pending: true, ...extra });

test('start_pending with no helper running is reclaimable; a live or unidentifiable helper is not', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'simops-pending-'));
  try {
    const opts = (alivePids, who, state = null) => ({ base, udid, alive: p => alivePids.includes(p), startOf: () => null, clock: 'x', idleMs: 60000,
      pendingGone: l => pendingHelperGone(l, { alive: p => alivePids.includes(p), identity: () => who, readState: () => state }) });
    assert.equal(reclaimCheck(pending(), opts([], 'gone')).ok, true);
    assert.equal(reclaimCheck(pending({ helper_pid: 4242 }), opts([], 'gone')).ok, true);                // recorded pid exited
    assert.equal(reclaimCheck(pending({ helper_pid: 4242 }), opts([4242], 'other')).ok, true);           // pid reused by another program
    for (const who of ['serve-sim', 'unknown']) {
      const r = reclaimCheck(pending({ helper_pid: 4242 }), opts([4242], who));
      assert.equal(r.ok, false); assert.match(r.failed.join(), /4242 is alive/);
    }
    const st = reclaimCheck(pending(), opts([5151], 'serve-sim', { device: udid, pid: 5151 }));         // no pid recorded, but serve-sim runs for this device
    assert.equal(st.ok, false); assert.match(st.failed.join(), /serve-sim state pid 5151/);
    assert.equal(reclaimCheck(pending(), { ...opts([], 'gone'), pendingGone: null }).ok, false);        // callers that cannot check keep refusing
    fs.mkdirSync(path.join(base, 'locks', 'OTHER'), { recursive: true });                               // a lock of that owner: alive holder blocks, exited one does not
    fs.writeFileSync(path.join(base, 'locks', 'OTHER', 'holder.json'), JSON.stringify({ pid: 777, owner: 'fy-old', command: 'run' }));
    assert.equal(reclaimCheck(pending(), opts([777], 'gone')).ok, false);
    assert.equal(reclaimCheck(pending(), opts([], 'gone')).ok, true);
    assert.equal(reclaimCheck({ ...pending(), start_pending: false, helper_pid: 9 }, opts([], 'gone')).ok, false);   // other leases: lock rule unchanged
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('CLI: hold reclaims a dead start_pending lease and logs it; stop by its owner releases it', () => isolated((dir, run) => {
  const lf = path.join(dir, 'leases', `${udid}.json`);
  fs.writeFileSync(lf, JSON.stringify(pending()));
  let r = run('hold', '--udid', udid, '--owner', 'me', '--note', 'test', '--holder-pid', String(process.pid));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(JSON.parse(r.stdout).reclaimed.reasons.join(), /helper start never completed/);
  const log = fs.readFileSync(path.join(dir, 'runs.jsonl'), 'utf8');
  assert.match(log, /"event":"reclaim"/); assert.match(log, /"from_owner":"fy-old"/);
  fs.writeFileSync(lf, JSON.stringify(pending({ owner: 'me' })));
  r = run('stop', '--udid', udid, '--owner', 'me');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(JSON.parse(r.stdout).helper, /start never completed/);
  assert.equal(fs.existsSync(lf), false);
  assert.match(fs.readFileSync(path.join(dir, 'runs.jsonl'), 'utf8'), /"event":"clear_start_pending"/);
}));
