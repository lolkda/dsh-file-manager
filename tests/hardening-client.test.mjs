import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { act, node, nodes, setup, textOf, uiBoundary } from './client-harness.mjs';

test('AC-003: closing DownloadDialog leaves a queued download recoverable from the task card with filename and skipped count intact', async t => {
  const view = await setup(t, {
    transfers: true,
    seed: async root => {
      await mkdir(path.join(root, 'pack'));
      await writeFile(path.join(root, 'pack', 'real.txt'), 'real bytes');
      await symlink(path.join(root, 'pack', 'real.txt'), path.join(root, 'pack', 'link.txt'));
    },
  });

  // Select the directory and click Download so DownloadDialog opens with skipped count = 1.
  const checkbox = node(view.renderer, { type: 'checkbox', 'aria-label': '选择: pack' });
  act(() => checkbox.props.onChange({ target: { checked: true } }));
  await view.click({ 'data-fm-action': 'download' });

  const openModal = () => view.renderer.root.findAllByType(uiBoundary.Modal).find(m => m.props.open);
  assert.ok(openModal(), 'DownloadDialog should open initially');
  const firstHref = node(view.renderer, { 'data-fm-download': true }).props.href;
  assert.ok(firstHref.includes('/api/file-manager/v2/download?taskId='));

  // User closes the download dialog before clicking the link.
  await view.click({ 'data-fm-action': 'download-close' });
  assert.equal(openModal(), undefined, 'DownloadDialog should be closed');

  // Open the Tasks panel and locate the queued download card.
  await view.click({ 'data-fm-action': 'show-tasks' });
  const card = node(view.renderer, { 'data-fm-transfer-status': 'queued' });
  assert.ok(card, 'queued download task card must be visible in task history');

  // Card must expose a recovery button to reopen DownloadDialog.
  const openDownloadBtn = card.findAll(item => item.props?.['data-fm-transfer-action'] === 'open-download')[0];
  assert.ok(openDownloadBtn, 'queued download card must expose an open-download action');
  await act(async () => { openDownloadBtn.props.onClick(); });

  assert.ok(openModal(), 'clicking open-download must reopen DownloadDialog');
  const reopenedLink = node(view.renderer, { 'data-fm-download': true });
  assert.equal(reopenedLink.props.href, firstHref, 'reopened dialog must target the same queued download task');
  assert.equal(reopenedLink.props.download, 'pack.zip', 'reopened dialog must preserve download filename');
  assert.ok(textOf(node(view.renderer, { 'data-fm-download-skipped': true })).includes('1'), 'reopened dialog must preserve skipped unsupported count');

  // Actually fetch the download URL to complete it, then refresh tasks and ensure open-download disappears.
  const response = await view.request(firstHref);
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  await view.click({ 'data-fm-action': 'download-close' });
  await view.click({ 'data-fm-action': 'refresh-tasks' });
  assert.equal(nodes(view.renderer, { 'data-fm-transfer-action': 'open-download' }).length, 0, 'completed download must no longer show open-download button');
});

test('AC-005 (Client): large task and transfer cards default to 20 items prioritizing failures and toggle expand/collapse', async t => {
  const largeTransfer = {
    id: 'tr-big',
    type: 'transfer',
    direction: 'upload',
    rootId: 'r1',
    path: '',
    status: 'partial',
    dismissed: false,
    historyRevision: 0,
    createdAt: 1000,
    updatedAt: 2000,
    bytesTransferred: 440,
    bytesTotal: 450,
    itemsTotal: 45,
    itemsCompleted: 44,
    items: Array.from({ length: 45 }, (_, i) => ({
      id: `tri-${i + 1}`,
      path: `dir/file-${String(i + 1).padStart(2, '0')}.txt`,
      kind: 'file',
      size: 10,
      status: i === 39 ? 'failed' : 'completed',
      bytesTransferred: i === 39 ? 0 : 10,
      committed: i !== 39,
      ...(i === 39 ? { error: { code: 'IO_ERROR', message: 'disk full' } } : {}),
    })),
  };
  const largeTask = {
    id: 'tk-big',
    operation: 'copy',
    status: 'partial',
    dismissed: false,
    historyRevision: 0,
    createdAt: new Date(1000).toISOString(),
    updatedAt: new Date(2000).toISOString(),
    destination: { rootId: 'r1', path: 'dest' },
    conflict: 'skip',
    progress: { total: 30, completed: 29, failed: 1, skipped: 0, cancelled: 0, bytes: 290, totalBytes: 300 },
    items: Array.from({ length: 30 }, (_, i) => ({
      id: `tki-${i + 1}`,
      source: { rootId: 'r1', path: `src/item-${String(i + 1).padStart(2, '0')}.txt` },
      destination: { rootId: 'r1', path: `dest/item-${String(i + 1).padStart(2, '0')}.txt` },
      status: i === 24 ? 'failed' : 'completed',
      ...(i === 24 ? { error: { code: 'PERMISSION_DENIED', message: 'denied' } } : {}),
    })),
  };

  const view = await setup(t, {
    tasks: true,
    transfers: true,
    intercept: async (url, init, next) => {
      if (String(url).endsWith('/api/file-manager/v2/control') && init?.body) {
        const body = JSON.parse(String(init.body));
        if (body.op === 'transfers.list') return new Response(JSON.stringify({ ok: true, value: [largeTransfer] }), { headers: { 'content-type': 'application/json' } });
        if (body.op === 'tasks.list') return new Response(JSON.stringify({ ok: true, value: [largeTask] }), { headers: { 'content-type': 'application/json' } });
      }
      return next(url, init);
    },
  });

  await view.click({ 'data-fm-action': 'show-tasks' });

  // Transfer card: collapsed to 20 rows, item #40 (failed) MUST be among the initial 20.
  const transferCard = () => node(view.renderer, { 'data-fm-transfer-id': 'tr-big', 'data-fm-transfer-status': 'partial' });
  const initialTransferRows = transferCard().findAllByProps({ 'data-fm-activity-item': true });
  assert.equal(initialTransferRows.length, 20, 'large transfer card should render at most 20 items by default');
  assert.ok(
    initialTransferRows.some(row => textOf(row).includes('dir/file-40.txt')),
    'failed transfer item #40 must be prioritized into the initial 20 visible items',
  );

  // Expand to all 45 items, then collapse back to 20.
  const toggleTransfer = transferCard().findAll(item => item.props?.['data-fm-action'] === 'toggle-activity-items')[0];
  assert.ok(toggleTransfer, 'collapsed transfer card must show an expand toggle button');
  assert.ok(textOf(toggleTransfer).includes('25'), 'expand button should indicate 25 hidden items');
  await act(async () => { toggleTransfer.props.onClick(); });
  assert.equal(
    transferCard().findAllByProps({ 'data-fm-activity-item': true }).length,
    45,
    'expanding transfer card must render all 45 items',
  );
  const collapseTransfer = transferCard().findAll(item => item.props?.['data-fm-action'] === 'toggle-activity-items')[0];
  await act(async () => { collapseTransfer.props.onClick(); });
  assert.equal(
    transferCard().findAllByProps({ 'data-fm-activity-item': true }).length,
    20,
    'collapsing transfer card must return to 20 items',
  );

  // Copy/move task card: collapsed to 20 rows, item #25 (failed) MUST be prioritized into initial 20.
  const taskCard = () => node(view.renderer, { 'data-fm-task-id': 'tk-big', 'data-fm-task-status': 'partial' });
  const initialTaskRows = taskCard().findAllByProps({ 'data-fm-activity-item': true });
  assert.equal(initialTaskRows.length, 20, 'large task card should render at most 20 items by default');
  assert.ok(
    initialTaskRows.some(row => textOf(row).includes('src/item-25.txt')),
    'failed task item #25 must be prioritized into the initial 20 visible items',
  );
  const toggleTask = taskCard().findAll(item => item.props?.['data-fm-action'] === 'toggle-activity-items')[0];
  await act(async () => { toggleTask.props.onClick(); });
  assert.equal(
    taskCard().findAllByProps({ 'data-fm-activity-item': true }).length,
    30,
    'expanding task card must render all 30 items',
  );
});
