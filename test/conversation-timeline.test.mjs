import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readConversationTimeline } from '../agy-capsule/sidecars/agy_capsule/conversation_db.mjs';
import { buildRuntimeBundle } from '../agy-capsule/sidecars/agy_capsule/deck_injector.mjs';
import { createTimelineRuntime } from '../agy-capsule/sidecars/agy_capsule/conversation_timeline.mjs';
import { DEFAULT_SETTINGS, normalizeSettings } from '../agy-capsule/sidecars/agy_capsule/settings.mjs';

function encodeVarint(n) {
  let v = BigInt(n);
  const out = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return Buffer.from(out);
}

function pbField(fieldNumber, wireType, payload) {
  const tag = encodeVarint((fieldNumber << 3) | wireType);
  if (wireType === 0) return Buffer.concat([tag, encodeVarint(payload)]);
  return Buffer.concat([tag, encodeVarint(payload.length), payload]);
}

function makeStepMeta(epochSec, nanos = 0) {
  const ts = Buffer.concat([
    pbField(1, 0, epochSec),
    ...(nanos ? [pbField(2, 0, nanos)] : []),
  ]);
  return pbField(1, 2, ts);
}

function makeStepPayload(text) {
  const userInput = pbField(2, 2, Buffer.from(text, 'utf8'));
  return pbField(19, 2, userInput);
}

test('readConversationTimeline extracts user step timestamps and summaries in order and ignores non-user steps', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-timeline-'));
  const dbPath = join(dir, 'conv.db');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB)');
    const insert = db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)');
    insert.run(0, 14, 3, makeStepMeta(1764480000, 500_000_000), makeStepPayload('\n  第一行问题\n第二行补充'));
    insert.run(1, 15, 3, makeStepMeta(1764480005), Buffer.alloc(0));
    insert.run(2, 14, 3, makeStepMeta(1764480120), makeStepPayload('Second turn question'));
    insert.run(3, 14, 3, Buffer.alloc(0), Buffer.alloc(0));
    db.close();

    const timeline = readConversationTimeline(dbPath);
    assert.deepEqual(timeline, [
      { idx: 0, createdAtMs: 1764480000500, summary: '第一行问题' },
      { idx: 2, createdAtMs: 1764480120000, summary: 'Second turn question' },
      { idx: 3, createdAtMs: 0, summary: '' },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('showTimeline setting defaults to true and validates booleans', () => {
  assert.equal(DEFAULT_SETTINGS.showTimeline, true);
  assert.equal(normalizeSettings({ showTimeline: false }).showTimeline, false);
  assert.equal(normalizeSettings({ showTimeline: 'yes' }).showTimeline, true);
});

test('runtime bundle includes conversation timeline runtime and valid syntax', () => {
  const { code, hash } = buildRuntimeBundle(12345);
  assert.ok(hash && hash.length === 16);
  assert.ok(code.includes('createTimelineRuntime'));
  assert.ok(code.includes('TIMELINE_CSS'));
  assert.ok(code.includes('applyTimeline'));
  assert.doesNotThrow(() => new Function(code));
});

test('timeline observer ignores streaming assistant nodes and syncs on user-message or color mutations', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevMO = globalThis.MutationObserver;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;

  let moCallback = null;
  let queryCount = 0;
  let rafQueue = [];

  globalThis.document = {
    body: { appendChild() {} },
    head: { appendChild() {} },
    getElementById: () => null,
    createElement: () => ({ id: '', textContent: '', style: { setProperty() {}, removeProperty() {} }, remove() {} }),
    querySelectorAll: (sel) => {
      if (sel === '[data-testid="conversation-view"][data-cascade-id]') queryCount++;
      return [];
    },
  };
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.MutationObserver = class {
    constructor(cb) { moCallback = cb; }
    observe() {}
    disconnect() { moCallback = null; }
  };
  globalThis.requestAnimationFrame = (fn) => {
    rafQueue.push(fn);
    return rafQueue.length;
  };
  globalThis.cancelAnimationFrame = () => { rafQueue = []; };

  const makeEl = (testId, cls = '') => ({
    nodeType: 1,
    matches: (sel) => (testId && sel.includes(`"${testId}"`)) || (cls && sel.includes(cls)),
    closest: (sel) => (testId && sel.includes(`"${testId}"`)) || (cls && sel.includes(cls)) ? {} : null,
    querySelector: () => null,
  });

  try {
    const rt = createTimelineRuntime();
    rt.applyServerTimeline('11111111-1111-1111-1111-111111111111', [], true, '#3b82f6');
    queryCount = 0;

    // Unrelated streaming mutations should not schedule sync.
    moCallback([
      { type: 'childList', target: makeEl('assistant-message'), addedNodes: [{ nodeType: 3 }], removedNodes: [] },
      { type: 'childList', target: makeEl('assistant-message'), addedNodes: [makeEl('markdown-chunk')], removedNodes: [] },
    ]);
    assert.equal(rafQueue.length, 0);
    assert.equal(queryCount, 0);

    // Manual bubble mark attribute update should trigger sync.
    moCallback([
      { type: 'attributes', attributeName: 'data-agy-turn-mark', target: makeEl('turn-wrap'), addedNodes: [], removedNodes: [] },
    ]);
    assert.equal(rafQueue.length, 1);
    rafQueue.shift()();
    assert.equal(queryCount, 1);

    rt.dispose();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.MutationObserver = prevMO;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  }
});

test('timeline rail adapts to right gutter and enters compact mode on narrow viewports', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevInnerHeight = globalThis.innerHeight;
  const prevInnerWidth = globalThis.innerWidth;
  const prevRO = globalThis.ResizeObserver;
  const prevIO = globalThis.IntersectionObserver;
  const prevMO = globalThis.MutationObserver;

  const makeMockNode = (tag) => {
    const attrs = new Map();
    const listeners = new Map();
    const children = [];
    const node = {
      tagName: tag.toUpperCase(),
      className: '',
      id: '',
      textContent: '',
      isConnected: true,
      style: {
        setProperty(k, v) { this[k] = v; },
        removeProperty(k) { delete this[k]; },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      hasAttribute(k) { return attrs.has(k); },
      removeAttribute(k) { attrs.delete(k); },
      appendChild(child) {
        if (child && child._isFrag) {
          for (const c of child.children) children.push(c);
        } else {
          children.push(child);
        }
        return child;
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatch(ev, payload = { preventDefault() {}, stopPropagation() {} }) {
        for (const fn of listeners.get(ev) || []) fn(payload);
      },
      getBoundingClientRect: () => ({ top: 120, bottom: 130, left: 780, right: 800, width: 20, height: 10 }),
      remove() { node.isConnected = false; },
      children,
    };
    return node;
  };

  let viewRect = { top: 0, bottom: 800, left: 0, right: 1000, width: 1000, height: 800 };
  let composerRect = { top: 700, bottom: 780, left: 120, right: 880, width: 760, height: 80 };

  const userMsg = {
    isConnected: true,
    parentElement: { getAttribute: () => '' },
    querySelector: () => ({ innerText: 'First question' }),
    getBoundingClientRect: () => composerRect,
  };
  const view = {
    isConnected: true,
    getAttribute: (k) => (k === 'data-cascade-id' ? '11111111-1111-1111-1111-111111111111' : null),
    checkVisibility: () => true,
    getBoundingClientRect: () => viewRect,
    querySelector: (sel) => (sel === '[data-testid="agent-input-box"]' ? { getBoundingClientRect: () => composerRect } : null),
    querySelectorAll: (sel) => (sel === '[data-testid="user-message"]' ? [userMsg] : []),
  };

  const bodyChildren = [];
  globalThis.innerHeight = 800;
  globalThis.innerWidth = 1000;
  globalThis.document = {
    body: {
      appendChild(n) { bodyChildren.push(n); return n; },
    },
    head: { appendChild() {} },
    getElementById: () => null,
    createElement: (tag) => makeMockNode(tag),
    createDocumentFragment: () => ({ _isFrag: true, children: [], appendChild(c) { this.children.push(c); } }),
    querySelectorAll: (sel) => (sel === '[data-testid="conversation-view"][data-cascade-id]' ? [view] : []),
  };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.ResizeObserver = undefined;
  globalThis.IntersectionObserver = undefined;
  globalThis.MutationObserver = undefined;

  try {
    const rt = createTimelineRuntime();
    rt.applyServerTimeline('11111111-1111-1111-1111-111111111111', [{ idx: 0, createdAtMs: 0, summary: 'First question' }], true, '#3b82f6');
    const rail = bodyChildren.find((n) => n.className === 'agy-tl-rail');
    assert.ok(rail, 'timeline rail should be mounted');

    // Wide viewport (gutter = 120px): keep default r.right - 42 without compact mode.
    assert.equal(rail.hasAttribute('data-compact'), false);
    assert.equal(rail.style.left, '958px');

    // Medium viewport (gutter = 48px): stays non-compact and avoids overlapping composerRect.right.
    viewRect = { top: 0, bottom: 800, left: 0, right: 800, width: 800, height: 800 };
    composerRect = { top: 700, bottom: 780, left: 48, right: 752, width: 704, height: 80 };
    rt.sync();
    assert.equal(rail.hasAttribute('data-compact'), false);
    const mediumLeft = Number.parseInt(rail.style.left, 10);
    assert.ok(mediumLeft >= composerRect.right + 8 && mediumLeft <= viewRect.right - 34, `expected mediumLeft (${mediumLeft}) inside right gutter`);

    // Narrow viewport (gutter = 16px < 36px): switch to compact edge-docked mode.
    viewRect = { top: 0, bottom: 800, left: 0, right: 600, width: 600, height: 800 };
    composerRect = { top: 700, bottom: 780, left: 16, right: 584, width: 568, height: 80 };
    rt.sync();
    assert.equal(rail.getAttribute('data-compact'), 'true');
    assert.equal(rail.style.left, '580px');

    rt.dispose();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.innerHeight = prevInnerHeight;
    globalThis.innerWidth = prevInnerWidth;
    globalThis.ResizeObserver = prevRO;
    globalThis.IntersectionObserver = prevIO;
    globalThis.MutationObserver = prevMO;
  }
});
