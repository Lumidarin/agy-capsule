import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeContextHistory } from '../agy-capsule/sidecars/agy_capsule/conversation_db.mjs';
import { createPresentation } from '../agy-capsule/sidecars/agy_capsule/ui.mjs';
import { DEFAULT_SETTINGS, normalizeSettings, validateSettings } from '../agy-capsule/sidecars/agy_capsule/settings.mjs';
import { readCloudConversationSnapshot } from '../agy-capsule/sidecars/agy_capsule/cloud_telemetry.mjs';
import { UI_HTML } from '../agy-capsule/sidecars/agy_capsule/server.mjs';

test('summarizeContextHistory returns empty shape for empty or zero-token turns', () => {
  const empty = { compactions: 0, confirmedCompactions: 0, inferredCompactions: 0, pendingCheckpoints: 0, peakTokens: 0, points: [], cycles: [] };
  assert.deepEqual(summarizeContextHistory([], []), empty);
  assert.deepEqual(summarizeContextHistory([{ contextTokens: 0, lastStepIndex: 1 }], []), empty);
});

test('summarizeContextHistory detects checkpoint and sharp-drop compactions without double counting', () => {
  const turns = [
    { lastStepIndex: 2, contextTokens: 20000 },
    { lastStepIndex: 5, contextTokens: 80000 },
    { lastStepIndex: 8, contextTokens: 160000 },
    // Checkpoint + drop happen on the same turn
    { lastStepIndex: 12, contextTokens: 32000 },
    { lastStepIndex: 16, contextTokens: 90000 },
    { lastStepIndex: 20, contextTokens: 195000 },
    // Drop-only compaction (< 0.7x)
    { lastStepIndex: 24, contextTokens: 40000 },
    // Checkpoint-only compaction (>= 0.7x)
    { lastStepIndex: 30, contextTokens: 35000 },
  ];
  const cpRows = [
    { idx: 10 }, // before turn at lastStepIndex 12
    { idx: 27 }, // before turn at lastStepIndex 30
  ];

  const summary = summarizeContextHistory(turns, cpRows);
  assert.equal(summary.compactions, 3);
  assert.equal(summary.confirmedCompactions, 2);
  assert.equal(summary.inferredCompactions, 1);
  assert.equal(summary.peakTokens, 195000);
  assert.equal(summary.points.length, 8);
  assert.deepEqual(
    summary.points.filter(p => p.compacted).map(p => [p.step, p.compactionSource]),
    [[4, 'confirmed'], [7, 'inferred'], [8, 'confirmed']],
  );
  assert.deepEqual(summary.cycles, [
    { from: 160000, to: 32000, source: 'confirmed', seq: 1, seqEnd: 1 },
    { from: 195000, to: 40000, source: 'inferred', seq: 2, seqEnd: 2 },
    { from: 40000, to: 35000, source: 'confirmed', seq: 3, seqEnd: 3 },
  ]);
});

test('summarizeContextHistory ignores stale late-arriving requests and unknown-order entries for drop inference', () => {
  const turns = [
    { lastStepIndex: 10, contextTokens: 120000 },
    { lastStepIndex: 20, contextTokens: 180000 },
    // Stale older request recorded late in gen_metadata
    { lastStepIndex: 10, contextTokens: 15000 },
    // Request with unknown step index
    { lastStepIndex: -1, contextTokens: 18000 },
    { lastStepIndex: 24, contextTokens: 190000 },
  ];
  const summary = summarizeContextHistory(turns, []);
  assert.equal(summary.compactions, 0);
  assert.equal(summary.peakTokens, 190000);
  assert.deepEqual(
    summary.points.map(p => p.used),
    [120000, 180000, 18000, 190000],
  );
  assert.equal(summary.points.every(p => p.compacted === false), true);
});

test('summarizeContextHistory counts each checkpoint separately including trailing checkpoints', () => {
  const turns = [
    { lastStepIndex: 2, contextTokens: 80000 },
    { lastStepIndex: 10, contextTokens: 20000 },
    { lastStepIndex: 14, contextTokens: 90000 },
  ];
  // Two checkpoints between step 2 and 10, plus one trailing checkpoint after step 14
  const summary = summarizeContextHistory(turns, [{ idx: 4 }, { idx: 7 }, { idx: 18 }]);
  assert.equal(summary.confirmedCompactions, 3);
  assert.equal(summary.inferredCompactions, 0);
  assert.equal(summary.compactions, 3);
  assert.equal(summary.pendingCheckpoints, 1);

  const p = createPresentation();
  const view = p.contextHistoryView(summary, p.dictionaries['zh-CN']);
  assert.equal(view.visible, true);
  assert.equal(view.hasCompactions, true);
  assert.equal(view.badgeText, '已压缩 3 次 · 待实测');
  assert.equal(view.cycleTitle, '#1-2 80.0K → 20.0K');

  // Checkpoint before first measured sample (or only preceded by unknown-order samples) counts without creating a bogus cycle
  const leading = summarizeContextHistory(
    [{ lastStepIndex: 10, contextTokens: 30000 }, { lastStepIndex: 14, contextTokens: 60000 }],
    [{ idx: 5 }],
  );
  assert.equal(leading.confirmedCompactions, 1);
  assert.equal(leading.points.every(pt => pt.compacted === false), true);
  assert.equal(p.contextHistoryView(leading, p.dictionaries.en).badgeText, 'Compacted 1×');

  const unanchoredBefore = summarizeContextHistory(
    [{ lastStepIndex: -1, contextTokens: 180000 }, { lastStepIndex: 10, contextTokens: 30000 }],
    [{ idx: 5 }],
  );
  assert.equal(unanchoredBefore.confirmedCompactions, 1);
  assert.deepEqual(unanchoredBefore.cycles, []);
  assert.equal(unanchoredBefore.points.every(pt => pt.compacted === false), true);
});

test('summarizeContextHistory preserves complete compaction pairs when downsampling many cycles', () => {
  const turns = [];
  for (let i = 0; i < 70; i++) {
    turns.push({
      lastStepIndex: i * 2 + 1,
      contextTokens: i % 2 === 0 ? 100000 : 20000,
    });
  }
  const summary = summarizeContextHistory(turns, []);
  assert.equal(summary.compactions, 35);
  assert.ok(summary.points.length <= 36);
  const compactedPositions = summary.points
    .map((p, idx) => (p.compacted ? idx : -1))
    .filter(idx => idx >= 0);
  assert.ok(compactedPositions.length >= 16);
  for (const pos of compactedPositions) {
    assert.ok(pos > 0);
    assert.equal(summary.points[pos - 1].used, 100000);
    assert.equal(summary.points[pos - 1].step, summary.points[pos].step - 1);
  }

  // Early peak on a compaction boundary keeps its predecessor pair intact even when later pairs fill budget
  const peakBoundaryTurns = [
    { lastStepIndex: 1, contextTokens: 50000 },
    { lastStepIndex: 3, contextTokens: 200000 }, // peak right after a checkpoint
  ];
  for (let i = 2; i < 70; i++) {
    peakBoundaryTurns.push({
      lastStepIndex: i * 2 + 1,
      contextTokens: i % 2 === 0 ? 100000 : 20000,
    });
  }
  const peakSummary = summarizeContextHistory(peakBoundaryTurns, [{ idx: 2 }]);
  const peakPointIdx = peakSummary.points.findIndex(p => p.used === 200000);
  assert.ok(peakPointIdx > 0);
  assert.equal(peakSummary.points[peakPointIdx].compacted, true);
  assert.equal(peakSummary.points[peakPointIdx - 1].step, peakSummary.points[peakPointIdx].step - 1);
});

test('summarizeContextHistory caps points at 36 while preserving peak, endpoints, and recent 4 cycles', () => {
  const turns = [];
  let step = 1;
  for (let cycle = 0; cycle < 6; cycle++) {
    for (let i = 0; i < 10; i++) {
      const base = (i + 1) * 15000 + (cycle === 2 && i === 9 ? 50000 : 0);
      turns.push({ lastStepIndex: step, contextTokens: base });
      step += 2;
    }
  }
  const summary = summarizeContextHistory(turns, []);
  assert.equal(summary.compactions, 5);
  assert.equal(summary.cycles.length, 4);
  assert.ok(summary.points.length <= 36);
  assert.equal(summary.points[0].step, 1);
  assert.equal(summary.points[summary.points.length - 1].step, 60);
  assert.ok(summary.points.some(p => p.used === summary.peakTokens));
  assert.equal(summary.points.filter(p => p.compacted).length, 5);
});

test('ui.contextHistoryView formats bilingual badges, peak, and cycle summary', () => {
  const p = createPresentation();
  const emptyView = p.contextHistoryView({ compactions: 0, peakTokens: 5000, points: [{ step: 1, used: 5000, compacted: false }], cycles: [] }, p.dictionaries.en);
  assert.equal(emptyView.visible, false);

  const history = {
    compactions: 2,
    peakTokens: 184000,
    points: [
      { step: 1, used: 12000, compacted: false },
      { step: 2, used: 184000, compacted: false },
      { step: 3, used: 28000, compacted: true },
    ],
    cycles: [
      { from: 120000, to: 22000 },
      { from: 184000, to: 28000 },
    ],
  };

  const enView = p.contextHistoryView(history, p.dictionaries.en);
  assert.equal(enView.visible, true);
  assert.equal(enView.badgeText, 'Compacted 2×');
  assert.equal(enView.peakText, 'Peak 184K');
  assert.equal(enView.cycleSummary, 'Last: 184K → 28.0K');
  assert.equal(enView.cycleTitle, '#1 120K → 22.0K · #2 184K → 28.0K');

  const zhView = p.contextHistoryView(history, p.dictionaries['zh-CN']);
  assert.equal(zhView.badgeText, '已压缩 2 次');
  assert.equal(zhView.peakText, '峰值 184K');
  assert.equal(zhView.cycleSummary, '最近：184K → 28.0K');

  const offsetView = p.contextHistoryView({
    compactions: 6,
    peakTokens: 200000,
    points: history.points,
    cycles: [
      { from: 140000, to: 20000 },
      { from: 160000, to: 24000 },
      { from: 180000, to: 26000 },
      { from: 200000, to: 30000 },
    ],
  }, p.dictionaries.en);
  assert.equal(
    offsetView.cycleTitle,
    '#3 140K → 20.0K · #4 160K → 24.0K · #5 180K → 26.0K · #6 200K → 30.0K',
  );

  const pendingZero = p.contextHistoryView({
    compactions: 0,
    peakTokens: 160000,
    points: [
      { step: 1, used: 40000, compacted: false },
      { step: 2, used: 160000, compacted: false },
    ],
    cycles: [],
  }, p.dictionaries['zh-CN'], { pendingCompaction: true });
  assert.equal(pendingZero.visible, true);
  assert.equal(pendingZero.hasCompactions, true);
  assert.equal(pendingZero.badgeText, '已压缩 · 待实测');
  assert.equal(pendingZero.points.length, 2);

  const pendingMore = p.contextHistoryView(history, p.dictionaries.en, { pendingCompaction: true });
  assert.equal(pendingMore.badgeText, 'Compacted 2+×');

  const inferredOnly = p.contextHistoryView({
    compactions: 1,
    confirmedCompactions: 0,
    inferredCompactions: 1,
    peakTokens: 195000,
    points: history.points,
    cycles: [{ from: 195000, to: 40000, source: 'inferred' }],
  }, p.dictionaries['zh-CN']);
  assert.equal(inferredOnly.badgeText, '疑似压缩 1 次');
  assert.equal(inferredOnly.cycleSummary, '最近骤降：195K → 40.0K');

  const mixed = p.contextHistoryView({
    compactions: 3,
    confirmedCompactions: 2,
    inferredCompactions: 1,
    peakTokens: 195000,
    points: history.points,
    cycles: [{ from: 195000, to: 40000, source: 'inferred' }],
  }, p.dictionaries.en);
  assert.equal(mixed.badgeText, 'Compacted 2× · 1 drop');

  // Even with zero measured points, pending compaction estimate still shows the badge row
  const estimateNoPoints = p.contextHistoryView({
    compactions: 0,
    confirmedCompactions: 0,
    inferredCompactions: 0,
    pendingCheckpoints: 0,
    peakTokens: 0,
    points: [],
    cycles: [],
  }, p.dictionaries['zh-CN'], { pendingCompaction: true });
  assert.equal(estimateNoPoints.visible, true);
  assert.equal(estimateNoPoints.hasCompactions, true);
  assert.equal(estimateNoPoints.badgeText, '已压缩 · 待实测');
  assert.deepEqual(estimateNoPoints.points, []);
});

test('cloud telemetry builds contextHistory for complete snapshots and keeps partial tails empty', () => {
  const full = readCloudConversationSnapshot({
    conversationId: 'cloud-1',
    totalStepsLength: 4,
    steps: [
      { idx: 0, stepType: 14, status: 3 },
      { idx: 1, stepType: 15, status: 3, hasUsage: true, inputTokens: 80000, cacheReadTokens: 100000 },
      { idx: 2, stepType: 23, status: 3 },
      { idx: 3, stepType: 15, status: 3, hasUsage: true, inputTokens: 10000, cacheReadTokens: 20000 },
    ],
  });
  assert.equal(full.contextHistory.compactions, 1);
  assert.equal(full.contextHistory.peakTokens, 180000);
  assert.deepEqual(full.contextHistory.cycles, [{ from: 180000, to: 30000, source: 'confirmed', seq: 1, seqEnd: 1 }]);

  // Complete cloud snapshot with a checkpoint but no usage/retry requests yet still preserves confirmed checkpoint
  const cpOnly = readCloudConversationSnapshot({
    conversationId: 'cloud-cp-only',
    totalStepsLength: 2,
    steps: [
      { idx: 0, stepType: 14, status: 3 },
      { idx: 1, stepType: 23, status: 3 },
    ],
  });
  assert.equal(cpOnly.contextHistory.confirmedCompactions, 1);
  assert.equal(cpOnly.contextHistory.compactions, 1);
  assert.equal(cpOnly.contextHistory.pendingCheckpoints, 1);

  const truncated = readCloudConversationSnapshot({
    conversationId: 'cloud-2',
    totalStepsLength: 20,
    steps: [
      { idx: 18, stepType: 14, status: 3 },
      { idx: 19, stepType: 15, status: 3, hasUsage: true, inputTokens: 20000, cacheReadTokens: 40000 },
    ],
  });
  assert.equal(truncated.contextHistory.compactions, 0);
  assert.deepEqual(truncated.contextHistory.points, []);
});

test('showContextHistory setting and UI markup are wired cleanly with accessible step-scaled chart', () => {
  assert.equal(DEFAULT_SETTINGS.showContextHistory, true);
  assert.deepEqual(validateSettings({ showContextHistory: false }), { showContextHistory: false });
  assert.equal(normalizeSettings({ showContextHistory: false }).showContextHistory, false);
  assert.equal(createPresentation().appearance({ showContextHistory: false }).showContextHistory, 'false');
  assert.match(UI_HTML, /id="ctx-history-box"/);
  assert.match(UI_HTML, /id="ctx-hist-svg"[^>]*role="img"[^>]*tabindex="0"/);
  assert.doesNotMatch(UI_HTML, /id="ctx-hist-svg"[^>]*aria-hidden="true"/);
  assert.match(UI_HTML, /\.ctx-hist-chart\[hidden\] \{ display: none; \}/);
  assert.match(UI_HTML, /toggleAttribute\('hidden', true\)/);
  assert.match(UI_HTML, /ctxHistorySelectedStep/);
  assert.match(UI_HTML, /useStepScale/);
  assert.match(UI_HTML, /@media \(prefers-reduced-motion: reduce\) \{ \.pv-ctx-history \{ transition: none; \} \}/);
  assert.match(UI_HTML, /id="setting-show-context-history"/);
});
