import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import {
  act, assertNoDomErrors, editorViewOf, flushDom, installDom,
  loadShippedClient, mountInto, readEditorText, setEditorText,
} from './editor-dom-harness.mjs';
import { setup as setupPanel, textOf } from './client-harness.mjs';

const visibleLineNumbers = container => [...container.querySelectorAll('.cm-lineNumbers .cm-gutterElement')]
  .filter(el => el.style.visibility !== 'hidden' && el.textContent.trim().length > 0)
  .map(el => el.textContent.trim());

async function mountEditor(t, initialProps = {}, { width = 800, panel = true } = {}) {
  const env = installDom({ raf: true });
  env.window.Range.prototype.getClientRects ??= () => [];
  env.window.Range.prototype.getBoundingClientRect ??= () => new env.window.DOMRect();
  let mount;
  t.after(async () => {
    try { await mount?.unmount(); assertNoDomErrors(env); }
    finally { env.restore(); }
  });
  const observers = [];
  env.window.ResizeObserver = class {
    constructor(callback) { this.callback = callback; this.disconnected = false; observers.push(this); }
    observe(target) { this.target = target; }
    disconnect() { this.disconnected = true; }
  };
  const container = env.document.createElement('div');
  container.className = panel ? 'dsh-fm' : 'standalone';
  env.body.append(container);
  let measured = width;
  Object.defineProperty(container, 'clientWidth', { get: () => measured });
  const client = await loadShippedClient(env.window);
  const changes = [];
  let props = {
    documentId: 'doc-1',
    path: 'app.ts',
    value: 'const a = 1;\nconst b = 2;',
    canWrite: true,
    languageHint: 'typescript',
    ariaLabel: 'Editor',
    t: key => key,
    onChange: text => changes.push(text),
    onSave: () => {},
    ...initialProps,
  };
  mount = await mountInto(container, React.createElement(client.CodeEditor, props));
  await flushDom();
  return {
    env,
    container,
    client,
    changes,
    async render(next) {
      props = { ...props, ...next };
      await mount.render(React.createElement(client.CodeEditor, props));
      await flushDom();
    },
    async resize(next) {
      measured = next;
      await act(async () => {
        for (const record of observers) {
          if (!record.disconnected) record.callback([{ target: record.target, contentRect: { width: next } }]);
        }
      });
      await flushDom();
    },
    async unmount() { await mount.unmount(); mount = null; },
  };
}

test('AC-001: renders real 1-based line numbers for empty, single-line, and multi-line documents without polluting content text', async t => {
  const empty = await mountEditor(t, { documentId: 'doc-empty', value: '' });
  assert.ok(empty.container.querySelector('.cm-gutters'), 'empty file must render .cm-gutters');
  assert.deepEqual(visibleLineNumbers(empty.container), ['1']);
  assert.equal(readEditorText(empty.container), '');

  await empty.render({ documentId: 'doc-single', value: 'hello world' });
  assert.deepEqual(visibleLineNumbers(empty.container), ['1']);
  assert.equal(readEditorText(empty.container), 'hello world');

  const five = 'a\nb\nc\nd\ne';
  await empty.render({ documentId: 'doc-five', value: five });
  assert.deepEqual(visibleLineNumbers(empty.container), ['1', '2', '3', '4', '5']);
  assert.equal(readEditorText(empty.container), five);
});

test('AC-002: line numbers update live on edits and stay present in read-only, plain, limited-budget, and switched documents', async t => {
  const state = await mountEditor(t, { documentId: 'doc-edit', value: 'line 1\nline 2', canWrite: true });
  assert.deepEqual(visibleLineNumbers(state.container), ['1', '2']);

  // Add a third line via real CodeMirror edit.
  const threeLines = 'line 1\nline 2\nline 3';
  await setEditorText(state.container, threeLines, state.env);
  await state.render({ value: threeLines });
  assert.deepEqual(visibleLineNumbers(state.container), ['1', '2', '3']);

  // Delete back to two lines.
  const twoLines = 'line 1\nline 3';
  await setEditorText(state.container, twoLines, state.env);
  await state.render({ value: twoLines });
  assert.deepEqual(visibleLineNumbers(state.container), ['1', '2']);

  // Read-only preview mode keeps line numbers.
  await state.render({ canWrite: false });
  assert.equal(state.container.querySelector('[data-fm-code]').getAttribute('data-fm-code-mode'), 'preview');
  assert.deepEqual(visibleLineNumbers(state.container), ['1', '2']);

  // Plain text (no language hint) keeps line numbers.
  await state.render({ documentId: 'doc-plain', path: 'notes.txt', languageHint: undefined, value: 'p1\np2\np3' });
  assert.equal(state.container.querySelector('[data-fm-code]').getAttribute('data-fm-code-highlight'), 'plain');
  assert.deepEqual(visibleLineNumbers(state.container), ['1', '2', '3']);

  // Over-budget limited mode (> 1 MiB) still mounts CodeMirror and shows line numbers.
  const oversized = `${'x'.repeat(20000)}\n`.repeat(53);
  await state.render({ documentId: 'doc-limited', path: 'big.ts', languageHint: 'typescript', value: oversized });
  assert.equal(state.container.querySelector('[data-fm-code]').getAttribute('data-fm-code-highlight'), 'limited');
  assert.ok(state.container.querySelector('.cm-lineNumbers'), 'limited highlight mode must retain line numbers');
  const limitedNumbers = visibleLineNumbers(state.container);
  assert.ok(limitedNumbers.length > 0 && limitedNumbers[0] === '1');
});

test('AC-003: narrow-screen soft wrap and wide-screen toggle keep logical line numbers without rebuilding the view', async t => {
  const longLine = 'const veryLongIdentifier = "' + 'abcde '.repeat(60) + '";';
  const value = `${longLine}\nsecond line\nthird line`;
  const state = await mountEditor(t, { documentId: 'doc-wrap', value }, { width: 390 });
  const initialView = editorViewOf(state.container);

  assert.equal(state.container.querySelector('[data-fm-code]').getAttribute('data-fm-code-wrap'), 'true');
  assert.deepEqual(visibleLineNumbers(state.container), ['1', '2', '3']);

  await state.resize(900);
  assert.equal(editorViewOf(state.container), initialView, 'resizing across 600px must not rebuild CodeMirror');
  assert.equal(state.container.querySelector('[data-fm-code]').getAttribute('data-fm-code-wrap'), 'false');
  assert.deepEqual(visibleLineNumbers(state.container), ['1', '2', '3']);

  await state.resize(390);
  assert.equal(editorViewOf(state.container), initialView);
  assert.equal(state.container.querySelector('[data-fm-code]').getAttribute('data-fm-code-wrap'), 'true');
  assert.deepEqual(visibleLineNumbers(state.container), ['1', '2', '3']);
});

test('AC-004a: stylesheet gutter rules use host theme tokens only and keep narrow-screen compact padding', async t => {
  const view = await setupPanel(t);
  const css = textOf(view.renderer.root.findAll(candidate => candidate.type === 'style')[0]);
  const gutterRule = css.match(/\.dsh-fm \[data-fm-code\] \.cm-gutters\{[^}]+\}/)?.[0] ?? '';
  assert.ok(gutterRule, 'shipped stylesheet must declare .cm-gutters rules');
  assert.match(gutterRule, /var\(--dsw-alias-bg-base\)/, 'gutter must use opaque host background token to prevent horizontal scroll overlap');
  assert.match(gutterRule, /var\(--dsw-alias-label-secondary\)/, 'gutter must use secondary label token');
  assert.match(gutterRule, /var\(--dsw-alias-border-l1\)/, 'gutter must use host border token');
  assert.match(gutterRule, /user-select:none/, 'gutter must not be selectable with code text');
  assert.equal(/#[0-9a-f]{3,8}|rgba?\(|hsla?\(/i.test(gutterRule), false, 'gutter must not introduce literal colours');
  assert.match(css, /\.dsh-fm \[data-fm-code\] \.cm-lineNumbers[^}]*tabular-nums/, 'line numbers must declare tabular-nums alignment');
  assert.match(css, /\.dsh-fm \[data-fm-code-wrap=true\] \.cm-lineNumbers \.cm-gutterElement\{[^}]+\}/, 'narrow soft-wrap mode must declare compact line-number padding');
});

test('AC-004b: error fallback omits CodeMirror gutters and keeps native textarea editable', async t => {
  const env = installDom({ raf: false });
  let mount;
  t.after(async () => {
    try { await mount?.unmount(); assertNoDomErrors(env); }
    finally { env.restore(); }
  });
  const container = env.document.createElement('div');
  env.body.append(container);
  const client = await loadShippedClient(env.window);
  mount = await mountInto(container, React.createElement(client.CodeEditor, {
    documentId: 'doc-err',
    path: 'a.ts',
    value: 'one\ntwo',
    canWrite: true,
    languageHint: 'typescript',
    ariaLabel: 'Editor',
    t: key => key,
    onChange: () => {},
    onSave: () => {},
  }));
  await flushDom();
  assert.equal(container.querySelector('[data-fm-code]').getAttribute('data-fm-code-highlight'), 'error');
  assert.equal(container.querySelector('.cm-gutters'), null);
  assert.ok(container.querySelector('textarea.fm-editor'));
});
