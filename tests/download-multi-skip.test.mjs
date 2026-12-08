import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import yauzl from 'yauzl';
import { parseControlRequest } from '../dist/contracts/protocol.js';
import { toPublicTransfer } from '../dist/contracts/views.js';
import { createFileManagerRouter } from '../dist/host/http.js';
import { createManager } from '../dist/host/manager.js';
import { createTransferService } from '../dist/host/transfers.js';

const execFileAsync = promisify(execFile);

async function fixture(t, options = {}) {
  const base = await mkdtemp(path.join(tmpdir(), 'dsh-file-manager-multi-dl-'));
  const root = path.join(base, 'root');
  await mkdir(root);
  const manager = createManager({ rootPath: root });
  let persisted = [];
  let service;
  t.after(async () => {
    await service?.close();
    await manager.close();
    await rm(base, { recursive: true, force: true });
  });
  const grant = manager.getRoot();
  service = createTransferService({
    manager,
    persistTasks: async records => { persisted = structuredClone(records); },
    ...options,
  });
  const router = createFileManagerRouter({ manager, transfers: service });
  const callManifest = async body => {
    const response = await router(new Request('http://local/api/file-manager/v2/manifest', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: `req-${Math.random().toString(36).slice(2)}-${Date.now()}`, ...body }),
    }));
    return { status: response.status, body: await response.json() };
  };
  const downloadViaRouter = taskId => router(new Request(`http://local/api/file-manager/v2/download?taskId=${encodeURIComponent(taskId)}`));
  return { base, root, manager, grant, service, router, callManifest, downloadViaRouter, getPersisted: () => persisted };
}

async function unzip(bytes) {
  const archive = await promisify(yauzl.fromBuffer)(bytes, { lazyEntries: true, strictFileNames: true });
  const entries = new Map();
  try {
    await new Promise((resolve, reject) => {
      archive.on('error', reject);
      archive.on('end', resolve);
      archive.on('entry', entry => {
        if (entry.fileName.endsWith('/')) {
          entries.set(entry.fileName, null);
          archive.readEntry();
          return;
        }
        archive.openReadStream(entry, async (error, stream) => {
          if (error) { reject(error); return; }
          try {
            entries.set(entry.fileName, Buffer.concat(await Array.fromAsync(stream)));
            archive.readEntry();
          } catch (failure) {
            reject(failure);
          }
        });
      });
      archive.readEntry();
    });
  } finally {
    archive.close();
  }
  return entries;
}

test('AC-001: directory download skips symlinks and FIFO special entries without following them and persists skipped count', async t => {
  const { base, root, manager, grant, callManifest, downloadViaRouter, getPersisted } = await fixture(t);
  await mkdir(path.join(root, 'proj/sub'), { recursive: true });
  await writeFile(path.join(root, 'proj/readme.txt'), 'hello-proj');
  await writeFile(path.join(root, 'proj/sub/data.txt'), 'nested-bytes');
  await writeFile(path.join(base, 'secret.txt'), 'must-never-leak');
  await symlink(path.join(base, 'secret.txt'), path.join(root, 'proj/outside-link'));
  await symlink(path.join(root, 'proj/missing-target'), path.join(root, 'proj/sub/broken-link'));
  await execFileAsync('mkfifo', [path.join(root, 'proj/sub/pipe')]);

  const begun = await callManifest({ op: 'transfers.begin', direction: 'download', rootId: grant.id, path: 'proj' });
  assert.equal(begun.status, 200);
  assert.equal(begun.body.ok, true);
  assert.equal(begun.body.value.downloadKind, 'zip');
  assert.equal(begun.body.value.downloadName, 'proj.zip');
  assert.equal(begun.body.value.skippedUnsupportedCount, 3);

  const response = await downloadViaRouter(begun.body.value.id);
  assert.equal(response.status, 200);
  const entries = await unzip(Buffer.from(await response.arrayBuffer()));
  assert.deepEqual([...entries.keys()], ['proj/', 'proj/readme.txt', 'proj/sub/', 'proj/sub/data.txt']);
  assert.equal(entries.get('proj/readme.txt').toString(), 'hello-proj');
  assert.equal(entries.get('proj/sub/data.txt').toString(), 'nested-bytes');

  // Persisted history keeps skippedUnsupportedCount across a cold reopen.
  const reopened = createTransferService({ manager, initialTasks: getPersisted() });
  t.after(() => reopened.close());
  const view = toPublicTransfer(reopened.get(begun.body.value.id));
  assert.equal(view.skippedUnsupportedCount, 3);
});

test('AC-002: selecting only a single symlink or multiple symlinks rejects download with UNSUPPORTED_ENTRY', async t => {
  const { root, grant, service, callManifest } = await fixture(t);
  await writeFile(path.join(root, 'target.txt'), 'real');
  await symlink(path.join(root, 'target.txt'), path.join(root, 'link-1'));
  await symlink(path.join(root, 'target.txt'), path.join(root, 'link-2'));

  const single = await callManifest({ op: 'transfers.begin', direction: 'download', rootId: grant.id, path: 'link-1' });
  assert.equal(single.status, 422);
  assert.equal(single.body.ok, false);
  assert.equal(single.body.error.code, 'UNSUPPORTED_ENTRY');

  const multi = await callManifest({
    op: 'transfers.begin',
    direction: 'download',
    rootId: grant.id,
    path: '',
    targets: [{ path: 'link-1' }, { path: 'link-2' }],
  });
  assert.equal(multi.status, 422);
  assert.equal(multi.body.ok, false);
  assert.equal(multi.body.error.code, 'UNSUPPORTED_ENTRY');
  assert.deepEqual(service.list(), []);
});

test('AC-003: downloading a valid directory containing only symlinks archives the directory and reports skipped count', async t => {
  const { root, grant, callManifest, downloadViaRouter } = await fixture(t);
  await mkdir(path.join(root, 'links-only'));
  await symlink('/nonexistent/a', path.join(root, 'links-only/a'));
  await symlink('/nonexistent/b', path.join(root, 'links-only/b'));

  const begun = await callManifest({ op: 'transfers.begin', direction: 'download', rootId: grant.id, path: 'links-only' });
  assert.equal(begun.status, 200);
  assert.equal(begun.body.value.downloadKind, 'zip');
  assert.equal(begun.body.value.downloadName, 'links-only.zip');
  assert.equal(begun.body.value.skippedUnsupportedCount, 2);

  const response = await downloadViaRouter(begun.body.value.id);
  assert.equal(response.status, 200);
  const entries = await unzip(Buffer.from(await response.arrayBuffer()));
  assert.deepEqual([...entries.keys()], ['links-only/']);
});

test('AC-004: multi-selection download creates a flat top-level ZIP named after the current directory or root', async t => {
  const { root, grant, callManifest, downloadViaRouter } = await fixture(t);
  await mkdir(path.join(root, 'workspace/sub'), { recursive: true });
  await writeFile(path.join(root, 'workspace/a.txt'), 'alpha');
  await writeFile(path.join(root, 'workspace/sub/b.txt'), 'beta');
  await writeFile(path.join(root, 'workspace/c.txt'), 'unselected');
  await writeFile(path.join(root, 'top1.txt'), 'one');
  await writeFile(path.join(root, 'top2.txt'), 'two');

  const nested = await callManifest({
    op: 'transfers.begin',
    direction: 'download',
    rootId: grant.id,
    path: 'workspace',
    targets: [{ path: 'workspace/a.txt' }, { path: 'workspace/sub' }],
  });
  assert.equal(nested.status, 200);
  assert.equal(nested.body.value.downloadKind, 'zip');
  assert.equal(nested.body.value.downloadName, 'workspace.zip');
  assert.equal(nested.body.value.skippedUnsupportedCount, undefined);

  const nestedZip = await downloadViaRouter(nested.body.value.id);
  assert.equal(nestedZip.status, 200);
  const nestedEntries = await unzip(Buffer.from(await nestedZip.arrayBuffer()));
  assert.deepEqual([...nestedEntries.keys()], ['a.txt', 'sub/', 'sub/b.txt']);
  assert.equal(nestedEntries.get('a.txt').toString(), 'alpha');
  assert.equal(nestedEntries.get('sub/b.txt').toString(), 'beta');

  const atRoot = await callManifest({
    op: 'transfers.begin',
    direction: 'download',
    rootId: grant.id,
    path: '',
    targets: [{ path: 'top1.txt' }, { path: 'top2.txt' }],
  });
  assert.equal(atRoot.status, 200);
  assert.equal(atRoot.body.value.downloadKind, 'zip');
  assert.equal(atRoot.body.value.downloadName, 'root.zip');

  const rootZip = await downloadViaRouter(atRoot.body.value.id);
  const rootEntries = await unzip(Buffer.from(await rootZip.arrayBuffer()));
  assert.deepEqual([...rootEntries.keys()], ['top1.txt', 'top2.txt']);

  // Real `/` root also produces `root.zip` when container path is ''.
  const realRootManager = createManager({ rootPath: '/' });
  const realRootService = createTransferService({ manager: realRootManager });
  t.after(async () => { await realRootService.close(); await realRootManager.close(); });
  const realRoot = realRootManager.getRoot();
  assert.equal(realRoot.label, '/');
  const rel1 = path.relative('/', path.join(root, 'top1.txt'));
  const rel2 = path.relative('/', path.join(root, 'top2.txt'));
  const realMulti = await realRootService.begin({
    direction: 'download',
    rootId: realRoot.id,
    path: '',
    targets: [{ path: rel1 }, { path: rel2 }],
  });
  assert.equal(realMulti.downloadKind, 'zip');
  assert.equal(realMulti.downloadName, 'root.zip');
});

test('AC-005: multi-selection mixing regular entries and top-level symlinks skips symlinks and outputs ZIP with skipped count', async t => {
  const { root, grant, callManifest, downloadViaRouter } = await fixture(t);
  await mkdir(path.join(root, 'mix'));
  await writeFile(path.join(root, 'mix/keep.txt'), 'kept');
  await symlink(path.join(root, 'mix/keep.txt'), path.join(root, 'mix/link-a'));

  const begun = await callManifest({
    op: 'transfers.begin',
    direction: 'download',
    rootId: grant.id,
    path: 'mix',
    targets: [{ path: 'mix/keep.txt' }, { path: 'mix/link-a' }],
  });
  assert.equal(begun.status, 200);
  assert.equal(begun.body.value.downloadKind, 'zip');
  assert.equal(begun.body.value.downloadName, 'mix.zip');
  assert.equal(begun.body.value.skippedUnsupportedCount, 1);

  const response = await downloadViaRouter(begun.body.value.id);
  const entries = await unzip(Buffer.from(await response.arrayBuffer()));
  assert.deepEqual([...entries.keys()], ['keep.txt']);
  assert.equal(entries.get('keep.txt').toString(), 'kept');
});

test('AC-007: multi-selection rejects invalid, duplicate, ancestor-overlapping, colliding-leaf, or stale targets and preserves legacy public view compatibility', async t => {
  const { root, grant, callManifest } = await fixture(t);
  await mkdir(path.join(root, 'd1'));
  await mkdir(path.join(root, 'd2'));
  await writeFile(path.join(root, 'd1/same.txt'), '1');
  await writeFile(path.join(root, 'd2/same.txt'), '2');

  // Protocol accepts targets on transfers.begin download.
  const parsed = parseControlRequest({
    op: 'transfers.begin',
    direction: 'download',
    rootId: grant.id,
    path: 'd1',
    targets: [{ path: 'd1/same.txt' }],
    requestId: 'multi-download-parse-test',
  });
  assert.equal(parsed.targets.length, 1);

  // Empty targets rejected.
  const empty = await callManifest({ op: 'transfers.begin', direction: 'download', rootId: grant.id, path: '', targets: [] });
  assert.equal(empty.status, 400);

  // Duplicate path rejected.
  const dup = await callManifest({
    op: 'transfers.begin', direction: 'download', rootId: grant.id, path: 'd1',
    targets: [{ path: 'd1/same.txt' }, { path: 'd1/same.txt' }],
  });
  assert.equal(dup.status, 400);

  // Ancestor + descendant overlap rejected.
  const overlap = await callManifest({
    op: 'transfers.begin', direction: 'download', rootId: grant.id, path: '',
    targets: [{ path: 'd1' }, { path: 'd1/same.txt' }],
  });
  assert.equal(overlap.status, 400);

  // Colliding top-level archive names from different directories rejected.
  const collide = await callManifest({
    op: 'transfers.begin', direction: 'download', rootId: grant.id, path: '',
    targets: [{ path: 'd1/same.txt' }, { path: 'd2/same.txt' }],
  });
  assert.equal(collide.status, 400);

  // Root empty path inside targets rejected.
  const rootItem = await callManifest({
    op: 'transfers.begin', direction: 'download', rootId: grant.id, path: '',
    targets: [{ path: '' }],
  });
  assert.equal(rootItem.status, 400);

  // Stale expectedVersion rejected with VERSION_CONFLICT.
  const stale = await callManifest({
    op: 'transfers.begin', direction: 'download', rootId: grant.id, path: 'd1',
    targets: [{ path: 'd1/same.txt', expectedVersion: 'stale-version' }],
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'VERSION_CONFLICT');

  // Legacy persisted transfer without skippedUnsupportedCount still projects cleanly without the field.
  const legacyView = toPublicTransfer({
    id: 'legacy-1', type: 'transfer', direction: 'download', rootId: grant.id, path: 'd1/same.txt',
    status: 'completed', createdAt: 1, updatedAt: 2, dismissed: false, historyRevision: 0, canDismiss: true,
    bytesTransferred: 1, bytesTotal: 1, itemsTotal: 1, itemsCompleted: 1,
    downloadKind: 'file', downloadName: 'same.txt',
    items: [{ id: 'i1', path: 'd1/same.txt', kind: 'file', size: 1, status: 'completed', bytesTransferred: 1, committed: true }],
  });
  assert.equal('skippedUnsupportedCount' in legacyView, false);
});
