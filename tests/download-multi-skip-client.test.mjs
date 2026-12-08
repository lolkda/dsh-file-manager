import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import yauzl from 'yauzl';
import { act, node, nodes, setup, textOf } from './client-harness.mjs';
import { loadClientModule } from './client-module-loader.mjs';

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

test('AC-006: i18n error.UNSUPPORTED_ENTRY no longer claims text-opening in either language and exposes downloadSkipped', async () => {
  const { en, zh, errorMessage } = await loadClientModule('i18n');
  assert.equal(zh['error.UNSUPPORTED_ENTRY'].includes('作为文本打开'), false);
  assert.equal(en['error.UNSUPPORTED_ENTRY'].includes('opened as text'), false);
  assert.ok(zh.downloadSkipped && zh.downloadSkipped.includes('{count}'));
  assert.ok(en.downloadSkipped && en.downloadSkipped.includes('{count}'));
  assert.ok(zh['error.UNSUPPORTED_ENTRY_DOWNLOAD'] && en['error.UNSUPPORTED_ENTRY_DOWNLOAD']);
  assert.ok(zh['error.UNSUPPORTED_ENTRY_TEXT'] && en['error.UNSUPPORTED_ENTRY_TEXT']);
  const translateZh = key => zh[key] ?? key;
  assert.equal(errorMessage(translateZh, { code: 'UNSUPPORTED_ENTRY' }).includes('作为文本打开'), false);
});

test('AC-004: multi-selection enables Download, sends targets, and names the flat ZIP after the current directory or root', async t => {
  const view = await setup(t, { transfers: true });
  await mkdir(path.join(view.root, 'workspace/sub'), { recursive: true });
  await writeFile(path.join(view.root, 'workspace/a.txt'), 'alpha');
  await writeFile(path.join(view.root, 'workspace/sub/b.txt'), 'beta');
  await writeFile(path.join(view.root, 'workspace/skip-unselected.txt'), 'ignored');
  await writeFile(path.join(view.root, 'root-a.txt'), 'ra');
  await writeFile(path.join(view.root, 'root-b.txt'), 'rb');

  // Refresh root so new entries appear.
  await view.click({ 'data-fm-action': 'refresh' });

  // Multi-select at root -> root.zip
  await view.select('root-a.txt');
  await view.select('root-b.txt');
  const rootBtn = node(view.renderer, { 'data-fm-action': 'download' });
  assert.equal(rootBtn.props.disabled, false, 'download must be enabled when 2 entries are selected');
  await view.click({ 'data-fm-action': 'download' });

  const rootLink = node(view.renderer, { 'data-fm-download': true });
  assert.equal(rootLink.props.download, `${path.basename(view.root)}.zip`);
  assert.equal(nodes(view.renderer, { 'data-fm-download-skipped': true }).length, 0, 'no skipped banner when count is 0');
  const rootResponse = await view.transfers.handleDownload(new Request(`http://local${rootLink.props.href}`));
  const rootZip = await unzip(Buffer.from(await rootResponse.arrayBuffer()));
  assert.deepEqual([...rootZip.keys()], ['root-a.txt', 'root-b.txt']);

  // Close dialog, open workspace, multi-select a.txt + sub -> workspace.zip
  await view.click({ 'data-fm-action': 'download-close' });
  await view.click({ 'data-fm-entry': 'directory', 'data-fm-path': 'workspace' });
  await view.select('a.txt');
  await view.select('sub');
  const nestedBtn = node(view.renderer, { 'data-fm-action': 'download' });
  assert.equal(nestedBtn.props.disabled, false);
  const beforeCount = view.requests.length;
  await view.click({ 'data-fm-action': 'download' });

  const beginReq = view.requests
    .slice(beforeCount)
    .map(item => (typeof item.init.body === 'string' ? JSON.parse(item.init.body) : null))
    .find(body => body?.op === 'transfers.begin');
  assert.ok(beginReq, 'multi-selection download must issue transfers.begin');
  assert.equal(beginReq.path, 'workspace');
  assert.deepEqual(beginReq.targets, [{ path: 'workspace/sub' }, { path: 'workspace/a.txt' }]);

  const nestedLink = node(view.renderer, { 'data-fm-download': true });
  assert.equal(nestedLink.props.download, 'workspace.zip');
  const nestedResponse = await view.transfers.handleDownload(new Request(`http://local${nestedLink.props.href}`));
  const nestedZip = await unzip(Buffer.from(await nestedResponse.arrayBuffer()));
  assert.deepEqual([...nestedZip.keys()], ['sub/', 'sub/b.txt', 'a.txt']);
});

test('AC-005 & AC-006: skipped symlinks appear in DownloadDialog, task card across reload, and terminal notification', async t => {
  const view = await setup(t, { transfers: true });
  await mkdir(path.join(view.root, 'mix/nested'), { recursive: true });
  await writeFile(path.join(view.root, 'mix/keep.txt'), 'keep');
  await writeFile(path.join(view.root, 'mix/nested/ok.txt'), 'ok');
  await symlink(path.join(view.root, 'mix/keep.txt'), path.join(view.root, 'mix/top-link'));
  await symlink('/nonexistent/target', path.join(view.root, 'mix/nested/inner-link'));

  await view.click({ 'data-fm-action': 'refresh' });
  await view.click({ 'data-fm-entry': 'directory', 'data-fm-path': 'mix' });
  await view.select('keep.txt');
  await view.select('nested');
  await view.select('top-link');
  await view.click({ 'data-fm-action': 'download' });

  // DownloadDialog displays the skipped count (top-link + nested/inner-link = 2).
  const dialogSkip = node(view.renderer, { 'data-fm-download-skipped': true });
  assert.ok(textOf(dialogSkip).includes('2'), `expected skipped count 2 in dialog, got: ${textOf(dialogSkip)}`);
  const link = node(view.renderer, { 'data-fm-download': true });
  assert.equal(link.props.download, 'mix.zip');

  // Stream the download to completion and refresh task state so notification observer fires.
  const response = await view.transfers.handleDownload(new Request(`http://local${link.props.href}`));
  assert.equal(response.status, 200);
  const entries = await unzip(Buffer.from(await response.arrayBuffer()));
  assert.deepEqual([...entries.keys()], ['nested/', 'nested/ok.txt', 'keep.txt']);

  await view.click({ 'data-fm-action': 'download-close' });
  await view.click({ 'data-fm-action': 'show-tasks' });
  await view.click({ 'data-fm-action': 'refresh-tasks' });

  const cardSkip = node(view.renderer, { 'data-fm-transfer-skipped': true });
  assert.ok(textOf(cardSkip).includes('2'), `expected skipped count 2 in task card, got: ${textOf(cardSkip)}`);

  // Terminal notification must include the skipped message.
  const notice = view.notifications.getSnapshot().entries.find(entry => entry.title.includes('下载') && entry.message);
  assert.ok(notice, 'expected a terminal download notification with skipped message');
  assert.ok(notice.message.includes('2'), `expected skipped count 2 in notification message, got: ${notice.message}`);

  // Reloading the client keeps the skipped notice in task history.
  await view.reloadClient();
  await view.click({ 'data-fm-action': 'show-tasks' });
  const reloadedCardSkip = node(view.renderer, { 'data-fm-transfer-skipped': true });
  assert.ok(textOf(reloadedCardSkip).includes('2'));
});

test('AC-002 & AC-006: downloading only symlinks fails with download-specific error wording and never mentions text opening', async t => {
  const view = await setup(t, { transfers: true });
  await symlink('/nonexistent/a', path.join(view.root, 'only-link-1'));
  await symlink('/nonexistent/b', path.join(view.root, 'only-link-2'));

  await view.click({ 'data-fm-action': 'refresh' });
  await view.select('only-link-1');
  await view.click({ 'data-fm-action': 'download' });

  assert.equal(nodes(view.renderer, { 'data-fm-download': true }).length, 0);
  const singleNotice = view.notifications.getSnapshot().entries[0];
  assert.ok(singleNotice, 'expected failure notification for single symlink download');
  assert.equal(singleNotice.code, 'UNSUPPORTED_ENTRY');
  assert.equal(singleNotice.title.includes('作为文本打开'), false, `must not say text-opening, got: ${singleNotice.title}`);
  assert.ok(singleNotice.title.includes('下载'), `expected download-specific message, got: ${singleNotice.title}`);

  // Multi-select only symlinks -> also rejected without text-opening wording.
  await view.select('only-link-2');
  await view.click({ 'data-fm-action': 'download' });
  assert.equal(nodes(view.renderer, { 'data-fm-download': true }).length, 0);
  const multiNotice = view.notifications.getSnapshot().entries[0];
  assert.equal(multiNotice.code, 'UNSUPPORTED_ENTRY');
  assert.equal(multiNotice.title.includes('作为文本打开'), false);
  assert.ok(multiNotice.title.includes('下载'));
});
