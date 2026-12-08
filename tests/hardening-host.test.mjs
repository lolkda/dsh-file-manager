import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFileManagerRouter } from '../dist/host/http.js';
import { createManager } from '../dist/host/manager.js';
import { openOperationState } from '../dist/host/state.js';
import { createTaskService } from '../dist/host/tasks.js';
import { createTransferService } from '../dist/host/transfers.js';
import { createEventHub, createWatchService } from '../dist/host/watch.js';

async function baseFixture(t, options = {}) {
  const base = await mkdtemp(path.join(tmpdir(), 'dsh-fm-hardening-'));
  const root = path.join(base, 'root');
  await mkdir(root);
  const manager = createManager({ rootPath: root, ...options.manager });
  const grant = manager.getRoot();
  const transfers = createTransferService({ manager, ...options.transfers });
  const events = createEventHub();
  const watcher = createWatchService({ manager, pollIntervalMs: 30, debounceMs: 5, ...options.watcher });
  const router = createFileManagerRouter({
    manager,
    transfers,
    events,
    watcher,
    ...(options.limits ? { limits: options.limits } : {}),
  });
  t.after(async () => {
    events.close();
    await watcher.close();
    await transfers.close();
    await manager.close();
    await rm(base, { recursive: true, force: true });
  });
  return { base, root, manager, grant, transfers, events, watcher, router };
}

test('AC-001: streaming events route enforces 8 active SSE streams and releases slots on cancel', async t => {
  const { router } = await baseFixture(t);
  const openEventStream = () => {
    const controller = new AbortController();
    const responsePromise = router(new Request('http://local/api/file-manager/v2/events', {
      method: 'POST',
      signal: controller.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targets: [] }),
    }));
    return { controller, responsePromise };
  };

  const opened = [];
  t.after(async () => {
    for (const item of opened) {
      item.controller.abort();
      await item.reader?.cancel().catch(() => {});
    }
  });

  for (let i = 0; i < 8; i++) {
    const entry = openEventStream();
    const response = await entry.responsePromise;
    assert.equal(response.status, 200, `SSE #${i + 1} should be admitted`);
    entry.reader = response.body.getReader();
    // Read the initial ready frame so the stream is active and open.
    const first = await entry.reader.read();
    assert.equal(first.done, false);
    opened.push(entry);
  }

  // 9th concurrent SSE must be rejected with 429 TOO_MANY_REQUESTS.
  const overflow = await router(new Request('http://local/api/file-manager/v2/events', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ targets: [] }),
  }));
  assert.equal(overflow.status, 429, '9th concurrent SSE stream must be rejected with 429');
  assert.equal((await overflow.json()).error.code, 'TOO_MANY_REQUESTS');

  // Cancelling one open SSE stream frees a slot for a new connection.
  const closing = opened.pop();
  closing.controller.abort();
  await closing.reader.cancel();
  const recovered = openEventStream();
  const recoveredResponse = await recovered.responsePromise;
  assert.equal(recoveredResponse.status, 200, 'cancelling an SSE stream must release its admission slot');
  recovered.reader = recoveredResponse.body.getReader();
  opened.push(recovered);
});

test('AC-001: streaming download route holds admission until EOF/cancel and respects transferConcurrency', async t => {
  const { root, grant, transfers, router } = await baseFixture(t, {
    transfers: { limits: { transferConcurrency: 3 } },
    limits: {
      maxTextBytes: 5 * 1024 * 1024,
      maxFileBytes: 2 * 1024 ** 3,
      maxTaskBytes: 10 * 1024 ** 3,
      maxTaskEntries: 10000,
      transferConcurrency: 3,
      pollIntervalMs: 2000,
      deletePlanTtlMs: 300000,
      maxVerificationBytes: 64 * 1024 * 1024,
    },
  });
  await writeFile(path.join(root, 'blob.bin'), Buffer.alloc(128 * 1024, 0x41));

  // Invalid download error response must not leak an admission slot.
  const bad = await router(new Request('http://local/api/file-manager/v2/download?taskId=missing'));
  assert.equal(bad.status, 404);

  const tasks = [];
  for (let i = 0; i < 4; i++) {
    tasks.push(await transfers.begin({ direction: 'download', rootId: grant.id, path: 'blob.bin' }));
  }

  const readers = [];
  t.after(async () => {
    for (const reader of readers) await reader.cancel().catch(() => {});
  });

  // With transferConcurrency = 3, three active downloads are admitted simultaneously.
  for (let i = 0; i < 3; i++) {
    const res = await router(new Request(`http://local/api/file-manager/v2/download?taskId=${tasks[i].id}`));
    assert.equal(res.status, 200, `download #${i + 1} should be admitted`);
    const reader = res.body.getReader();
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    readers.push(reader);
  }

  // 4th concurrent download must be rejected immediately with 429 (not queued).
  const overflow = await router(new Request(`http://local/api/file-manager/v2/download?taskId=${tasks[3].id}`, {
    signal: AbortSignal.timeout(300),
  }));
  assert.equal(overflow.status, 429, '4th concurrent download must be refused with 429');
  assert.equal((await overflow.json()).error.code, 'TOO_MANY_REQUESTS');

  // Finishing one stream releases its slot.
  const firstReader = readers.shift();
  while (!(await firstReader.read()).done) { /* drain to EOF */ }
  const admitted = await router(new Request(`http://local/api/file-manager/v2/download?taskId=${tasks[3].id}`));
  assert.equal(admitted.status, 200, 'completing a download stream must release its admission slot');
  await admitted.arrayBuffer();
});

test('AC-002: single-file download planning reads file content exactly once and rejects over-budget before reading', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'dsh-fm-single-dl-'));
  const root = path.join(base, 'root');
  await mkdir(root);
  await writeFile(path.join(root, 'small.bin'), Buffer.alloc(4096, 0x62));
  await writeFile(path.join(root, 'over.bin'), Buffer.alloc(16 * 1024, 0x63));

  const manager = createManager({ rootPath: root, maxVerificationBytes: 8192 });
  const grant = manager.getRoot();
  let openReadCalls = 0;
  const wrappedManager = {
    ...manager,
    io: {
      ...manager.io,
      stat(ref) {
        if (ref?.metadataOnly !== true && ref?.path && ref.path !== '') openReadCalls += 1;
        return manager.io.stat(ref);
      },
      openRead(ref) {
        openReadCalls += 1;
        return manager.io.openRead(ref);
      },
    },
  };
  const service = createTransferService({ manager: wrappedManager });
  t.after(async () => {
    await service.close();
    await manager.close();
    await rm(base, { recursive: true, force: true });
  });

  // Over-budget file must fail BEFORE any content read.
  openReadCalls = 0;
  await assert.rejects(
    service.begin({ direction: 'download', rootId: grant.id, path: 'over.bin' }),
    { code: 'TOO_LARGE', status: 413 },
  );
  assert.equal(openReadCalls, 0, 'over-budget single-file download must not read file content');

  // In-budget single file must read content exactly once during planning.
  openReadCalls = 0;
  const task = await service.begin({ direction: 'download', rootId: grant.id, path: 'small.bin' });
  assert.equal(openReadCalls, 1, 'single-file download planning must read file content once, not twice');
  assert.equal(task.downloadKind, 'file');
  assert.equal(task.downloadName, 'small.bin');
  assert.match(task.items[0].version, /:[0-9a-f]{64}$/);

  // Stale expectedVersion still rejected with VERSION_CONFLICT.
  await assert.rejects(
    service.begin({ direction: 'download', rootId: grant.id, path: 'small.bin', expectedVersion: 'stale-token' }),
    { code: 'VERSION_CONFLICT', status: 409 },
  );
});

test('AC-004: transfers persist incrementally via persistTransfer without cloning or validating untouched history', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'dsh-fm-incr-'));
  const root = path.join(base, 'root');
  await mkdir(root);
  await writeFile(path.join(root, 'payload.txt'), 'hello incremental');

  const manager = createManager({ rootPath: root });
  const grant = manager.getRoot();
  const initialTasks = Array.from({ length: 10 }, (_, idx) => ({
    id: `hist-${idx}`,
    type: 'transfer',
    direction: 'download',
    rootId: grant.id,
    path: 'payload.txt',
    status: 'completed',
    dismissed: false,
    historyRevision: 0,
    createdAt: idx + 1,
    updatedAt: idx + 1,
    bytesTransferred: 17,
    bytesTotal: 17,
    itemsTotal: 1,
    itemsCompleted: 1,
    downloadKind: 'file',
    downloadName: 'payload.txt',
    items: [{ id: `item-${idx}`, path: 'payload.txt', kind: 'file', size: 17, status: 'completed', bytesTransferred: 17, committed: true }],
  }));

  const persistedIds = [];
  let bulkCalls = 0;
  const service = createTransferService({
    manager,
    initialTasks,
    persistTransfer: async record => { persistedIds.push(record.id); },
    persistTasks: async () => { bulkCalls += 1; },
  });
  t.after(async () => {
    await service.close();
    await manager.close();
    await rm(base, { recursive: true, force: true });
  });

  const task = await service.begin({ direction: 'download', rootId: grant.id, path: 'payload.txt' });
  const res = await service.handleDownload(new Request(`http://local/api/file-manager/v2/download?taskId=${task.id}`));
  assert.equal(res.status, 200);
  await res.arrayBuffer();

  assert.equal(bulkCalls, 0, 'bulk persistTasks must not be called when persistTransfer is supplied');
  assert.ok(persistedIds.length >= 2, 'begin and completion must persist the active transfer');
  assert.ok(persistedIds.every(id => id === task.id), `expected only ${task.id} to be persisted, got ${JSON.stringify(persistedIds)}`);
});

test('AC-005 (Host): prunes dismissed completed/cancelled history above 200 while preserving active, failed, and recovery-proof records', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'dsh-fm-prune-'));
  const root = path.join(base, 'root');
  await mkdir(root);
  await writeFile(path.join(root, 'src.txt'), 'data');

  const manager = createManager({ rootPath: root });
  const grant = manager.getRoot();
  const tableData = { tasks: new Map(), transfers: new Map() };
  const fakeTable = store => ({
    entries: () => store.entries(),
    put: async (key, value) => { store.set(key, structuredClone(value)); },
    delete: async key => store.delete(key),
  });
  const ctx = {
    storageDomain: {
      open: async () => ({
        global: { get: () => ({}), set: async () => {} },
        table: name => fakeTable(tableData[name]),
        close: async () => {},
      }),
    },
  };

  // Seed 205 dismissed completed transfers + 1 undismissed + 1 dismissed failed transfer.
  for (let i = 0; i < 205; i++) {
    tableData.transfers.set(`old-tr-${i}`, {
      id: `old-tr-${i}`, type: 'transfer', direction: 'download', rootId: grant.id, path: 'src.txt',
      status: 'completed', dismissed: true, historyRevision: 1, createdAt: i, updatedAt: i + 1,
      bytesTransferred: 4, bytesTotal: 4, itemsTotal: 1, itemsCompleted: 1,
      downloadKind: 'file', downloadName: 'src.txt',
      items: [{ id: `it-${i}`, path: 'src.txt', kind: 'file', size: 4, status: 'completed', bytesTransferred: 4, committed: true }],
    });
  }
  tableData.transfers.set('keep-visible', {
    id: 'keep-visible', type: 'transfer', direction: 'download', rootId: grant.id, path: 'src.txt',
    status: 'completed', dismissed: false, historyRevision: 0, createdAt: 0, updatedAt: 0,
    bytesTransferred: 4, bytesTotal: 4, itemsTotal: 1, itemsCompleted: 1,
    downloadKind: 'file', downloadName: 'src.txt',
    items: [{ id: 'it-vis', path: 'src.txt', kind: 'file', size: 4, status: 'completed', bytesTransferred: 4, committed: true }],
  });
  tableData.transfers.set('keep-failed', {
    id: 'keep-failed', type: 'transfer', direction: 'download', rootId: grant.id, path: 'src.txt',
    status: 'failed', dismissed: true, historyRevision: 1, createdAt: 0, updatedAt: 0,
    bytesTransferred: 0, bytesTotal: 4, itemsTotal: 1, itemsCompleted: 0,
    downloadKind: 'file', downloadName: 'src.txt',
    items: [{ id: 'it-fail', path: 'src.txt', kind: 'file', size: 4, status: 'failed', bytesTransferred: 0, committed: false }],
  });

  // Seed 205 dismissed completed tasks + 1 dismissed task carrying EXDEV recovery checkpoint.
  for (let i = 0; i < 205; i++) {
    tableData.tasks.set(`old-tk-${i}`, {
      id: `old-tk-${i}`, operation: 'copy', status: 'completed', dismissed: true, historyRevision: 1,
      createdAt: new Date(1000 + i * 1000).toISOString(), updatedAt: new Date(1000 + i * 1000).toISOString(),
      destination: { rootId: grant.id, path: '' }, conflict: 'skip',
      items: [{ id: `tki-${i}`, source: { rootId: grant.id, path: 'src.txt', expectedVersion: 'v1' }, destination: { rootId: grant.id, path: 'src.txt' }, status: 'completed', attempts: 1, conflict: 'skip', bytesTransferred: 4 }],
    });
  }
  tableData.tasks.set('keep-checkpoint', {
    id: 'keep-checkpoint', operation: 'move', status: 'completed', dismissed: true, historyRevision: 1,
    createdAt: new Date(500).toISOString(), updatedAt: new Date(500).toISOString(),
    destination: { rootId: grant.id, path: '' }, conflict: 'skip',
    items: [{ id: 'tki-cp', source: { rootId: grant.id, path: 'src.txt', expectedVersion: 'v1' }, destination: { rootId: grant.id, path: 'src.txt' }, status: 'completed', attempts: 1, conflict: 'skip', bytesTransferred: 4, checkpoint: { phase: 'published' } }],
  });

  const opState = await openOperationState(ctx);
  assert.equal(typeof opState.transferOptions.persistTransfer, 'function');
  assert.equal(typeof opState.transferOptions.deleteTransfer, 'function');
  assert.equal(typeof opState.taskOptions.deleteTask, 'function');

  const transfers = createTransferService({ ...opState.transferOptions, manager });
  const tasks = createTaskService({ ...opState.taskOptions, manager });
  t.after(async () => {
    await tasks.close();
    await transfers.close();
    await opState.close();
    await manager.close();
    await rm(base, { recursive: true, force: true });
  });

  // Trigger a new transfer & dismiss to invoke pruning.
  const fresh = await transfers.begin({ direction: 'download', rootId: grant.id, path: 'src.txt' });
  await transfers.cancel(fresh.id);
  await transfers.dismiss({ taskId: fresh.id, expectedHistoryRevision: transfers.get(fresh.id).historyRevision });

  // Exactly 200 dismissed completed/cancelled transfers remain, oldest 6 (old-tr-0..5) pruned.
  assert.equal(tableData.transfers.has('old-tr-0'), false, 'oldest dismissed transfer should be pruned from storage');
  assert.equal(tableData.transfers.has('old-tr-5'), false, '6th oldest dismissed transfer should be pruned');
  assert.equal(tableData.transfers.has('old-tr-6'), true, 'newest 200 dismissed transfers should remain');
  assert.equal(tableData.transfers.has('keep-visible'), true, 'undismissed transfer must never be pruned');
  assert.equal(tableData.transfers.has('keep-failed'), true, 'failed transfer must never be pruned');
  assert.equal(tableData.transfers.has(fresh.id), true);

  // Trigger a new task & dismiss to invoke task pruning.
  const stat = await manager.io.stat({ rootId: grant.id, path: 'src.txt' });
  const started = await tasks.start({
    operation: 'copy',
    destination: { rootId: grant.id, path: '' },
    conflict: 'rename',
    items: [{ rootId: grant.id, path: 'src.txt', expectedVersion: stat.version }],
  });
  let doneTask = started;
  for (let i = 0; i < 100 && !['completed', 'failed', 'partial', 'cancelled'].includes(doneTask.status); i++) {
    await new Promise(r => setTimeout(r, 15));
    doneTask = await tasks.get({ taskId: started.id });
  }
  assert.equal(doneTask.status, 'completed');
  await tasks.dismiss({ taskId: doneTask.id, expectedHistoryRevision: doneTask.historyRevision });

  assert.equal(tableData.tasks.has('old-tk-0'), false, 'oldest dismissed task should be pruned');
  assert.equal(tableData.tasks.has('old-tk-5'), false, '6th oldest dismissed task should be pruned');
  assert.equal(tableData.tasks.has('old-tk-6'), true, 'newest 200 dismissed tasks should remain');
  assert.equal(tableData.tasks.has('keep-checkpoint'), true, 'task carrying recovery checkpoint must never be pruned');
});

test('AC-006: watch avoids repeated full listings on idle large directory while still delivering watch events and root replacement', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'dsh-fm-watch-large-'));
  const root = path.join(base, 'root');
  await mkdir(root);
  await Promise.all(Array.from({ length: 240 }, (_, i) => writeFile(path.join(root, `f-${String(i).padStart(3, '0')}.txt`), 'x')));

  const manager = createManager({ rootPath: root });
  const grant = manager.getRoot();
  let listingCalls = 0;
  const wrappedManager = {
    ...manager,
    io: {
      ...manager.io,
      async acquireDirectory(ref) {
        const lease = await manager.io.acquireDirectory(ref);
        return {
          ...lease,
          listing() {
            listingCalls += 1;
            return lease.listing();
          },
        };
      },
    },
  };
  const service = createWatchService({ manager: wrappedManager, pollIntervalMs: 30, debounceMs: 5 });
  t.after(async () => {
    await service.close();
    await manager.close();
    await rm(base, { recursive: true, force: true });
  });

  const seen = [];
  const release = await service.subscribe([{ rootId: grant.id, path: '' }], event => seen.push(event));
  t.after(release);

  assert.equal(listingCalls, 1, 'initial subscribe performs one listing');
  // Wait through several 30ms poll intervals while the 240-entry directory is idle.
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(listingCalls, 1, 'idle large directory with healthy native watch must not re-run full listing every poll interval');

  // External file creation still triggers invalidation promptly via native watch.
  await writeFile(path.join(root, 'brand-new.txt'), 'hello');
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && seen.filter(e => e.kind === 'invalidate').length < 2) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(seen.filter(e => e.kind === 'invalidate').length >= 2, 'native watch must still invalidate on real change');

  // Replacing root still reports ROOT_CHANGED promptly via lightweight verify.
  await rename(root, `${root}-old`);
  await mkdir(root);
  const rootDeadline = Date.now() + 2000;
  while (Date.now() < rootDeadline && !seen.some(e => e.kind === 'watch-status' && e.status === 'unavailable' && e.code === 'ROOT_CHANGED')) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(seen.some(e => e.kind === 'watch-status' && e.status === 'unavailable' && e.code === 'ROOT_CHANGED'), true);
});

test('AC-007: saveText preserves BOM/CRLF and conflict guarantees without redundant pre-publish full text re-reads', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'dsh-fm-write-'));
  const root = path.join(base, 'root');
  await mkdir(root);
  const filePath = path.join(root, 'note.txt');
  await writeFile(filePath, '\ufeffalpha\r\nbeta\r\n', 'utf8');

  const manager = createManager({ rootPath: root });
  const grant = manager.getRoot();
  t.after(async () => {
    await manager.close();
    await rm(base, { recursive: true, force: true });
  });

  const opened = await manager.readText({ rootId: grant.id, path: 'note.txt' });
  assert.equal(opened.bom, true);
  assert.equal(opened.newline, 'crlf');

  const saved = await manager.saveText({
    rootId: grant.id,
    path: 'note.txt',
    text: 'alpha\ngamma\n',
    expectedVersion: opened.version,
  });
  assert.equal(saved.bom, true);
  assert.equal(saved.newline, 'crlf');
  assert.equal(saved.text, 'alpha\r\ngamma\r\n');
  assert.equal(await readFile(filePath, 'utf8'), '\ufeffalpha\r\ngamma\r\n');
  assert.match(saved.version, /:[0-9a-f]{64}$/);

  // External modification before save still fails with VERSION_CONFLICT.
  await writeFile(filePath, '\ufeffexternal\r\n', 'utf8');
  await assert.rejects(
    manager.saveText({ rootId: grant.id, path: 'note.txt', text: 'stale', expectedVersion: saved.version }),
    { code: 'VERSION_CONFLICT', status: 409 },
  );

  // Measure actual read bytes on a 512 KiB save: must not read the file 3 full times.
  const largePath = path.join(root, 'large.txt');
  const body = 'a'.repeat(512 * 1024);
  await writeFile(largePath, body, 'utf8');
  const largeOpened = await manager.readText({ rootId: grant.id, path: 'large.txt' });
  const rcharOf = async () => Number(/rchar:\s*(\d+)/.exec(await readFile('/proc/self/io', 'utf8'))?.[1] ?? 0);
  const before = await rcharOf();
  const largeSaved = await manager.saveText({
    rootId: grant.id,
    path: 'large.txt',
    text: `${body.slice(0, -1)}b`,
    expectedVersion: largeOpened.version,
  });
  const delta = (await rcharOf()) - before;
  assert.equal(largeSaved.bytes, 512 * 1024);
  assert.ok(delta < 512 * 1024 * 2.4, `saveText must not read the 512 KiB file 3 full times (observed rchar delta=${delta})`);
});
