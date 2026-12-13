// S1-49: after a clean XCUITest run the simulator's app accessibility switch is
// off, every app answers with an empty frameless root, and simops could not read
// anything. Fake xcrun, no simulator needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appAxOn, withAppAx, helperBinary } from '../scripts/lib/appax.mjs';

function fakeXcrun(spawnOut = { status: 0, stdout: 'was=0 now=1\n' }) {
  const calls = [];
  const run = (cmd, args) => {
    calls.push(args.join(' '));
    if (args.includes('--show-sdk-path')) return { status: 0, stdout: '/sdk\n' };
    if (args.includes('clang')) { fs.writeFileSync(args[args.indexOf('-o') + 1], 'bin'); return { status: 0, stdout: '' }; }
    if (args[0] === 'simctl') return spawnOut;
    return { status: 1, stderr: 'unexpected' };
  };
  return { run, calls };
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'appax-'));

test('turns app accessibility on inside the given simulator; helper is built once and cached', () => {
  const dir = tmp(), x = fakeXcrun();
  assert.deepEqual(appAxOn('U1', dir, { run: x.run, arch: 'arm64' }), { state: 'on', was: false });
  assert.deepEqual(appAxOn('U1', dir, { run: x.run, arch: 'arm64' }), { state: 'on', was: false });
  assert.equal(x.calls.filter(c => c.includes('clang')).length, 1);
  assert.ok(x.calls.find(c => c.includes('clang')).includes('arm64-apple-ios15.0-simulator'));
  const spawns = x.calls.filter(c => c.startsWith('simctl spawn U1 '));
  assert.equal(spawns.length, 2);
  assert.ok(spawns[0].endsWith(helperBinary(dir, { run: x.run })));
});

test('failure is reported, never thrown', () => {
  assert.equal(appAxOn('U1', tmp(), { run: fakeXcrun({ status: 3, stdout: 'missing\n' }).run }).state, 'failed');
  assert.equal(appAxOn('U1', tmp(), { run: fakeXcrun({ status: 0, stdout: 'was=0 now=0\n' }).run }).error, 'switch stayed off');
  const noSdk = (cmd, args) => (args.includes('--show-sdk-path') ? { status: 1, stderr: 'xcrun: error: SDK "iphonesimulator" cannot be located' } : { status: 0 });
  assert.match(appAxOn('U1', tmp(), { run: noSdk }).error, /no iOS Simulator SDK/);
});

const EMPTY = [{ type: 'Application', frame: { x: 0, y: 0, width: 0, height: 0 }, children: [] }];
const GOOD = [{ type: 'Application', frame: { x: 0, y: 0, width: 402, height: 874 }, children: [{ AXLabel: 'Apply' }] }];
const valid = raw => raw[0].frame.width > 0;

const fast = () => { let t = 0; return { sleep: async ms => { t += ms; }, now: () => t }; };

test('first unreadable screen: switch turned on once, reads repeated until the new tree arrives; later reads untouched', async () => {
  const screens = [EMPTY, EMPTY, EMPTY, GOOD, EMPTY, EMPTY]; // serve-sim still serves the old snapshot for a while
  let i = 0, on = 0;
  const read = withAppAx(async () => screens[i++], valid, () => (on++, { state: 'on', was: false }), fast());
  assert.equal(await read(), GOOD);
  assert.equal(on, 1);
  assert.deepEqual(read.tried(), { state: 'on', was: false });
  assert.equal(await read(), EMPTY); // cold start etc.: the engine waits, no second switch
  assert.equal(on, 1);
});

test('readable screen: switch left alone', async () => {
  let on = 0;
  const read = withAppAx(async () => GOOD, valid, () => on++, fast());
  await read(); await read();
  assert.equal(on, 0);
  assert.equal(read.tried(), null);
});

test('switch turned on but the screen never becomes valid: gives up after waitMs; failed switch: no waiting', async () => {
  let reads = 0;
  const f = fast();
  const read = withAppAx(async () => (reads++, EMPTY), valid, () => ({ state: 'on', was: false }), { ...f, waitMs: 1000, stepMs: 250 });
  assert.equal(await read(), EMPTY);
  assert.equal(reads, 5);
  reads = 0;
  const bad = withAppAx(async () => (reads++, EMPTY), valid, () => ({ state: 'failed', error: 'x' }), fast());
  assert.equal(await bad(), EMPTY);
  assert.equal(reads, 1);
});
