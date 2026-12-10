const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { LocalDownloadStore, safeBasename } = require('../electron/download-store.cjs');

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcsc-download-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function digest(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

test('safeBasename strips directories and control characters', () => {
  assert.equal(safeBasename('../server.properties'), 'server.properties');
  assert.equal(safeBasename('..\\private\\secret.txt'), 'secret.txt');
  assert.equal(safeBasename(''), 'download.bin');
});

test('download writes chunks to a private temporary file and commits only after hash verification', async (t) => {
  const root = workspace(t);
  const store = new LocalDownloadStore();
  t.after(() => store.close());
  const target = path.join(root, 'server.bin');
  const payload = Buffer.alloc(400_000);
  for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251;
  const sha = digest(payload);
  const started = await store.begin('../server.bin', payload.length, sha, async (name) => {
    assert.equal(name, 'server.bin');
    return target;
  });
  assert.equal(fs.existsSync(target), false);
  const first = payload.subarray(0, 192 * 1024);
  const second = payload.subarray(first.length, first.length + 192 * 1024);
  const third = payload.subarray(first.length + second.length);
  assert.deepEqual(store.write(started.transfer_id, 0, first.toString('base64')), { received: first.length });
  assert.deepEqual(store.write(started.transfer_id, first.length, second.toString('base64')), { received: first.length + second.length });
  assert.deepEqual(store.write(started.transfer_id, first.length + second.length, third.toString('base64')), { received: payload.length });
  const result = store.finish(started.transfer_id, sha);
  assert.equal(result.saved, true);
  assert.equal(result.size, payload.length);
  assert.deepEqual(fs.readFileSync(target), payload);
  assert.equal(fs.readdirSync(root).filter((name) => name.endsWith('.mcsc-download.tmp')).length, 0);
});

test('download refuses out-of-order blocks and incomplete or changed data', async (t) => {
  const root = workspace(t);
  const store = new LocalDownloadStore();
  t.after(() => store.close());
  const target = path.join(root, 'target.dat');
  const payload = Buffer.from('correct payload');
  const started = await store.begin('target.dat', payload.length, digest(payload), async () => target);
  assert.throws(() => store.write(started.transfer_id, 1, Buffer.from('x').toString('base64')), /richtigen Reihenfolge/);
  store.write(started.transfer_id, 0, Buffer.from('wrong').toString('base64'));
  assert.throws(() => store.finish(started.transfer_id, digest(payload)), /Größe oder SHA-256/);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.readdirSync(root).length, 0);
});

test('cancel and chooser cancellation leave no local files behind', async (t) => {
  const root = workspace(t);
  const store = new LocalDownloadStore();
  t.after(() => store.close());
  assert.equal(await store.begin('cancelled', 0, digest(Buffer.alloc(0)), async () => null), null);
  const started = await store.begin('cancelled', 0, digest(Buffer.alloc(0)), async () => path.join(root, 'cancelled'));
  store.cancel(started.transfer_id);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('zero-byte files are saved and existing files are only replaced after a verified transfer', async (t) => {
  const root = workspace(t);
  const store = new LocalDownloadStore();
  t.after(() => store.close());
  const target = path.join(root, 'empty.txt');
  fs.writeFileSync(target, 'previous');
  const started = await store.begin('empty.txt', 0, digest(Buffer.alloc(0)), async () => target);
  store.finish(started.transfer_id, digest(Buffer.alloc(0)));
  assert.deepEqual(fs.readFileSync(target), Buffer.alloc(0));
});
