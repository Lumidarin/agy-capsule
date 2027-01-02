import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  readCloudTrajectory,
  readCloudConversationSnapshot,
  createCloudTelemetryStore,
} from '../agy-capsule/sidecars/agy_capsule/cloud_telemetry.mjs';
import { desktopPetTurnState } from '../agy-capsule/sidecars/agy_capsule/desktop_pet.mjs';
import { isLookupToolCall, isUserPromptToolCall } from '../agy-capsule/sidecars/agy_capsule/conversation_db.mjs';

const cloudId = 'timed-cloud';
const modelStep = { type: 15, status: 3, metadata: {
  executionId: 'request', modelUsage: { inputTokens: 1000, outputTokens: 90, responseOutputTokens: 90 },
  modelInfo: { maxTokens: 10000 }, createdAt: { seconds: 10 }, viewableAt: { seconds: 11 },
  finishedGeneratingAt: { seconds: 17 }, completedAt: { seconds: 17 },
} };
const userStep = { type: 14, status: 3, metadata: { createdAt: { seconds: 9 } } };
const toolStep = { type: 21, status: 3, metadata: { createdAt: { seconds: 17 } } };
const chatModel = (idx, overrides = {}) => ({ stepIndices: [idx], executionId: 'request', metadata: {
  case: 'chatModel', value: { timeToFirstToken: { seconds: 1n, nanos: 250_000_000 },
    streamingDuration: { seconds: '2', nanos: 250_000_000 }, ...overrides },
} });
const readFixture = (overrides = {}, includePetPhase = false) => {
  const trajectorySlice = { conversationId: cloudId, metadata: {}, totalStepsLength: 3,
    stepsInSlice: [userStep, modelStep, toolStep], totalGeneratorMetadataLength: 12,
    generatorMetadataSlice: { startIndex: -1 }, generatorMetadatasInSlice: [chatModel(1)], ...overrides };
  const root = { __reactContainer$fixture: { memoizedProps: { trajectorySlice } } };
  return vm.runInNewContext(`(${readCloudTrajectory.toString()})`, { document: { getElementById: () => root } })(cloudId, null, includePetPhase);
};

test('a remote composer supplies the exact request limit when step metadata omits it', () => {
  const read = vm.runInNewContext(`(${readCloudTrajectory.toString()})`, { document: { getElementById: () => null } });
  const state = {
    conversationId: cloudId,
    trajectorySlice: {
      conversationId: cloudId, metadata: {}, totalStepsLength: 2, totalGeneratorMetadataLength: 1,
      stepsInSlice: [userStep, { type: 15, status: 3, metadata: {
        modelUsage: { inputTokens: 1200, cacheReadTokens: 8800, outputTokens: 240 },
      } }],
    },
    contextWindowUsage: { generatorMetadataIndex: 0, lastStepIndex: 1, maxContextTokens: 50000, estimatedTokensUsed: 10240 },
  };
  const snapshot = readCloudConversationSnapshot(read(cloudId, state));
  assert.equal(snapshot.contextTokens, 10000);
  assert.equal(snapshot.cachedIn, 8800);
  assert.equal(snapshot.maxContextTokens, 50000);
  for (const change of [{ lastStepIndex: 0 }, { generatorMetadataIndex: 1 }, { estimatedAfterCompaction: true }, { maxContextTokens: -1 }]) {
    const raw = read(cloudId, { ...state, contextWindowUsage: { ...state.contextWindowUsage, ...change } });
    assert.equal(raw.steps.at(-1).maxContextTokens, 0);
  }
  assert.equal(read('other', state), null);
  assert.equal(read(cloudId, { ...state, conversationId: 'other' }), null);
  state.trajectorySlice.stepsInSlice[1].metadata.modelInfo = { maxTokens: 80000 };
  assert.equal(read(cloudId, state).steps.at(-1).maxContextTokens, 80000);
  state.trajectorySlice.metadata.parentConversationId = 'parent';
  assert.equal(read(cloudId, state), null);
});

test('cloud timing uses the last linked generator request, with the SQLite TPS formula', () => {
  const raw = readFixture({ generatorMetadatasInSlice: [chatModel(1, { usage: {
    outputTokens: 140n, responseOutputTokens: 90n, thinkingOutputTokens: 50n,
  } })] });
  const snapshot = readCloudConversationSnapshot(raw);
  assert.equal(snapshot.requestTimingAvailable, true);
  assert.deepEqual(snapshot.generation, { requestIndex: 1, ttft: 1.25, streaming: 2.25,
    duration: 3.5, output: 140, reply: 90, thinking: 50, tps: 40 });
  assert.deepEqual(snapshot.turnSpeed.generation, snapshot.generation);
  assert.equal(snapshot.contextTokens, 1000);
  assert.equal(snapshot.turnMetrics.requestCount, 1);
  assert.equal(snapshot.turnMetrics.duration, null);
  assert.deepEqual(snapshot.turnQueue.waits, [1], 'request timing does not replace step-based turn accounting');

  const unavailable = [
    { generatorMetadatasInSlice: [{ stepIndices: [1], metadata: { case: undefined } }] },
    { generatorMetadatasInSlice: [chatModel(0)] },
    { generatorMetadataSlice: { startIndex: 0 } },
    { generatorMetadatasInSlice: [{ ...chatModel(1), executionId: 'other' }] },
    { generatorMetadataSlice: { startIndex: -2 }, generatorMetadatasInSlice: [chatModel(1), { stepIndices: [], metadata: {} }] },
    { stepsInSlice: [userStep, modelStep, { type: 15, status: 2 }], generatorMetadatasInSlice: [chatModel(1)] },
    { stepsInSlice: [userStep, modelStep, userStep], generatorMetadatasInSlice: [chatModel(1)] },
  ];
  for (const fixture of unavailable) {
    const data = readCloudConversationSnapshot(readFixture(fixture));
    assert.equal(data.requestTimingAvailable, false);
    assert.equal(data.generation.tps, null);
  }
});

test('cloud Duration accepts omitted zero components, not missing, zero or malformed timings', () => {
  for (const invalid of [undefined, {}, { seconds: 0, nanos: 0 }, { seconds: -1 }, { nanos: -1 },
    { seconds: 1, nanos: 1e9 }, { seconds: 'NaN', nanos: 1 }, { seconds: 0.5 }, { seconds: 86_400 }]) {
    for (const key of ['timeToFirstToken', 'streamingDuration']) {
      const read = readFixture({ generatorMetadatasInSlice: [chatModel(1, { [key]: invalid })] });
      const snapshot = readCloudConversationSnapshot(read);
      assert.equal(snapshot.requestTimingAvailable, false, key);
      assert.equal(snapshot.generation.ttft, null);
    }
  }
  const read = readFixture({ generatorMetadatasInSlice: [chatModel(1, {
    timeToFirstToken: { nanos: 500_000_000 }, streamingDuration: { seconds: '2' },
  })] });
  const snapshot = readCloudConversationSnapshot(read);
  assert.equal(snapshot.requestTimingAvailable, true);
  assert.equal(snapshot.generation.ttft, 0.5);
  assert.equal(snapshot.generation.streaming, 2);
  assert.equal(snapshot.generation.tps, 36);
});

test('a truncated step tail with linked timing exposes the request, never a whole turn', () => {
  const tail = { totalStepsLength: 10, stepsSlice: { startIndex: -2 }, stepsInSlice: [modelStep, toolStep] };
  const snapshot = readCloudConversationSnapshot(readFixture({ ...tail, generatorMetadatasInSlice: [chatModel(8)] }));
  assert.equal(snapshot.requestTimingAvailable, true);
  assert.equal(snapshot.generation.requestIndex, 8);
  assert.equal(snapshot.turnSpeed.generation.duration, 3.5);
  assert.equal(snapshot.turnMetrics, null);
  assert.equal(snapshot.turnQueue, null);
  assert.equal(snapshot.contextTokens, undefined);
  const unmeasured = readCloudConversationSnapshot(readFixture({ ...tail, generatorMetadatasInSlice: [chatModel(7)] }));
  assert.equal(unmeasured.requestTimingAvailable, false, 'no unrelated timing');
  assert.equal(unmeasured.turnSpeed, null);
  assert.equal(unmeasured.turnMetrics, null);
  assert.equal(readFixture({ ...tail, stepsSlice: { startIndex: 0 }, generatorMetadatasInSlice: [chatModel(1)] }), null,
    'a retained prefix does not prove the latest request');
});

test('a known cloud conversation stays timing-hidden before the first measured request', () => {
  const raw = readFixture({ stepsInSlice: [userStep, { type: 15, status: 2 }, toolStep] });
  const snapshot = readCloudConversationSnapshot(raw);
  assert.equal(snapshot.requestTimingAvailable, false);
  assert.equal(snapshot.generation.requestIndex, null);
});

test('readCloudTrajectory extracts matching trajectorySlice from React fiber and ignores other conversations', () => {
  const convId = 'fdeb3371-3973-474c-9765-b789e9a2aa18';
  const matching = {
    conversationId: convId, metadata: {}, totalStepsLength: 2, stepsSlice: { startIndex: -50 },
    stepsInSlice: [
      {
        type: 14, status: 3,
        metadata: {
          executionId: 'exec-1',
          createdAt: { seconds: '1795177897', nanos: 283102310 },
          sourceTrajectoryStepInfo: { stepIndex: 55 },
        },
      },
      {
        type: 15, status: 3,
        metadata: {
          executionId: 'exec-1',
          createdAt: { seconds: '1795177915', nanos: 710358978 },
          viewableAt: { seconds: '1795177918', nanos: 991327900 },
          finishedGeneratingAt: { seconds: '1795177919', nanos: 145412754 },
          completedAt: { seconds: '1795177919', nanos: 145412754 },
          modelUsage: {
            inputTokens: '16822', outputTokens: '57', thinkingOutputTokens: '54',
            responseOutputTokens: '3', cacheReadTokens: '0',
          },
          modelInfo: { maxTokens: 1048576 },
          sourceTrajectoryStepInfo: { stepIndex: 57 },
          retryInfos: [{ error: 'HTTP 429 rate limit exceeded' }, { error: '' }],
        },
      },
    ],
  };
  const fiber = (trajectorySlice, sibling) => ({ memoizedProps: { trajectorySlice }, sibling });
  const unidentified = { ...matching, conversationId: '' };
  const other = { ...matching, conversationId: 'other-conv-id' };
  const current = { child: fiber(other, fiber(unidentified, fiber(matching))) };
  const rootEl = { __reactContainer$abc: { stateNode: { current } } };

  const sandbox = {
    document: { getElementById: id => (id === 'root' ? rootEl : null), body: null },
  };
  const fn = vm.runInNewContext(`(${readCloudTrajectory.toString()})`, sandbox);

  assert.equal(fn('non-existent-id'), null);
  const extracted = fn(convId);
  assert.ok(extracted);
  assert.equal(extracted.conversationId, convId);
  assert.equal(extracted.steps.length, 2);
  assert.equal(extracted.steps[0].idx, 0);
  assert.equal(extracted.steps[1].idx, 1);
  assert.equal(extracted.steps[1].inputTokens, 16822);
  assert.equal(extracted.steps[1].thinkingTokens, 54);
  assert.equal(extracted.steps[1].replyTokens, 3);
  assert.equal(extracted.steps[1].maxContextTokens, 1048576);
  assert.deepEqual(Array.from(extracted.steps[1].retryErrors), ['HTTP 429 rate limit exceeded', '']);
  const retried = readCloudConversationSnapshot(extracted);
  assert.equal(retried.requestError.kind, 'none', 'the final successful retry clears the earlier error');
  assert.equal(retried.turnMetrics.requestCount, 2);
  assert.equal(retried.turnMetrics.missingUsageRequests, 1);
  assert.equal(retried.turnMetrics.read, null, 'the earlier retry has no observed usage');
  matching.metadata.parentConversationId = 'parent';
  assert.equal(fn(convId), null, 'do not use a child trajectory even in Full View');
  delete matching.metadata.parentConversationId;
  matching.totalStepsLength = 4;
  assert.equal(fn(convId), null, 'do not present an incomplete trajectory as full');
});

test('cloud snapshots report measured context and usage, not model timing or an unconfirmed turn end', () => {
  const raw = {
    conversationId: 'cloud-1',
    steps: [
      {
        idx: 0, stepType: 14, status: 3,
        createdAtMs: 1_700_000_000_000, viewableAtMs: 0, finishedGeneratingAtMs: 0, completedAtMs: 0,
        executionId: 'e1', hasUsage: false, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0,
        thinkingTokens: 0, replyTokens: 0, maxContextTokens: 0, retryErrors: [],
      },
      {
        idx: 1, stepType: 15, status: 3,
        createdAtMs: 1_700_000_001_000, viewableAtMs: 1_700_000_003_000,
        finishedGeneratingAtMs: 1_700_000_004_000, completedAtMs: 1_700_000_004_000,
        executionId: 'e1', hasUsage: true, inputTokens: 16822, cacheReadTokens: 0, outputTokens: 60,
        thinkingTokens: 50, replyTokens: 10, maxContextTokens: 1048576, retryErrors: [],
      },
      {
        idx: 2, stepType: 14, status: 3,
        createdAtMs: 1_700_000_010_000, viewableAtMs: 0, finishedGeneratingAtMs: 0, completedAtMs: 0,
        executionId: 'e2', hasUsage: false, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0,
        thinkingTokens: 0, replyTokens: 0, maxContextTokens: 0, retryErrors: [],
      },
      {
        idx: 3, stepType: 15, status: 3,
        createdAtMs: 1_700_000_011_000, viewableAtMs: 1_700_000_012_000,
        finishedGeneratingAtMs: 1_700_000_014_000, completedAtMs: 1_700_000_014_000,
        executionId: 'e2', hasUsage: true, inputTokens: 2000, cacheReadTokens: 16000, outputTokens: 90,
        thinkingTokens: 60, replyTokens: 30, maxContextTokens: 1048576, retryErrors: [],
      },
    ],
    executors: [],
    lastStepError: '',
  };
  const snapshot = readCloudConversationSnapshot(raw);

  assert.equal(snapshot.contextTokens, 18000);
  assert.equal(snapshot.cachedIn, 16000);
  assert.equal(snapshot.uncachedIn, 2000);
  assert.equal(snapshot.maxContextTokens, 1048576);
  assert.equal(snapshot.turn0Tokens, 16822);
  assert.equal(snapshot.totalThinkingTokens, 50);
  assert.equal(snapshot.totalOutputTokens, 10);
  assert.equal(snapshot.generation.output, 90);
  assert.equal(snapshot.generation.ttft, null);
  assert.equal(snapshot.generation.streaming, null);
  assert.equal(snapshot.generation.tps, null);
  assert.equal(snapshot.turnSpeed.generation, null);
  assert.equal(snapshot.turnMetrics.state, 'unknown');
  assert.equal(snapshot.turnMetrics.duration, null);
  assert.equal(snapshot.turnQueue.waitingSinceMs, null);
  const confirmed = readCloudConversationSnapshot({ ...raw, executors: [{ reason: 4, lastStepIndex: 3, executionId: 'e2' }] });
  assert.equal(confirmed.turnMetrics.state, 'completed');
  assert.equal(confirmed.turnMetrics.duration, 4);
  assert.equal(snapshot.requestError.kind, 'none');
});

test('readCloudConversationSnapshot classifies retry errors and lastStepError and respects compaction checkpoints', () => {
  const snapshot = readCloudConversationSnapshot({
    conversationId: 'cloud-2',
    steps: [
      {
        idx: 0, stepType: 14, status: 3, createdAtMs: 1000, viewableAtMs: 0, finishedGeneratingAtMs: 0, completedAtMs: 0,
        executionId: 'e1', hasUsage: false, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, replyTokens: 0, maxContextTokens: 0, retryErrors: [],
      },
      {
        idx: 1, stepType: 15, status: 3, createdAtMs: 2000, viewableAtMs: 0, finishedGeneratingAtMs: 0, completedAtMs: 3000,
        executionId: 'e1', hasUsage: true, inputTokens: 50000, cacheReadTokens: 0, outputTokens: 2000, thinkingTokens: 1500, replyTokens: 500, maxContextTokens: 200000, retryErrors: [],
      },
      {
        idx: 2, stepType: 23, status: 3, createdAtMs: 4000, viewableAtMs: 0, finishedGeneratingAtMs: 0, completedAtMs: 4000,
        executionId: 'e1', hasUsage: false, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, replyTokens: 0, maxContextTokens: 0, retryErrors: [],
      },
      {
        idx: 3, stepType: 14, status: 3, createdAtMs: 5000, viewableAtMs: 0, finishedGeneratingAtMs: 0, completedAtMs: 0,
        executionId: 'e2', hasUsage: false, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, replyTokens: 0, maxContextTokens: 0, retryErrors: [],
      },
      {
        idx: 4, stepType: 15, status: 7, createdAtMs: 6000, viewableAtMs: 0, finishedGeneratingAtMs: 0, completedAtMs: 7000,
        executionId: 'e2', hasUsage: true, inputTokens: 10000, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, replyTokens: 0, maxContextTokens: 200000,
        retryErrors: ['HTTP 429 rate limit exceeded, retry in 15s'],
      },
    ],
    executors: [],
    lastStepError: '',
  }, false);

  assert.equal(snapshot.contextTokens, 10000);
  assert.equal(snapshot.turn0Tokens, 10000);
  assert.equal(snapshot.totalOutputTokens, 0);
  assert.equal(snapshot.totalThinkingTokens, 0);
  assert.equal(snapshot.requestError.kind, 'rate_limited');
  assert.equal(snapshot.requestError.requestIndex, 4, 'a cloud failure is identified by its own response step');
  assert.equal(snapshot.requestError.retryAfterSec, 15);
  assert.equal(snapshot.turnMetrics, null);
});

test('cloud telemetry stays bound to its exact ID and is cleared, evicted or expired', () => {
  let now = 0;
  const store = createCloudTelemetryStore(2, () => now);
  const mk = (conversationId, tokens) => ({
    conversationId,
    steps: [{
      idx: 0, stepType: 15, status: 3, createdAtMs: 1000, viewableAtMs: 0, finishedGeneratingAtMs: 0, completedAtMs: 2000,
      executionId: '', hasUsage: true, inputTokens: tokens, cacheReadTokens: 0, outputTokens: 10, thinkingTokens: 5, replyTokens: 5, maxContextTokens: 100000, retryErrors: [],
    }],
  });
  store.set('c1', mk('c1', 100));
  store.set('c2', mk('c2', 200));
  store.set('c3', mk('c3', 300));
  assert.equal(store.read('c1'), null);
  store.set('c2', mk('some-other-conversation', 444));
  assert.equal(store.read('c2').contextTokens, 200);
  assert.equal(store.read('c3').contextTokens, 300);
  store.set('c2', null);
  assert.equal(store.read('c2'), null);
  now += 10_000;
  assert.equal(store.read('c3'), null);
});

test('cloud snapshots classify pet phases inside the renderer only when opt-in, without leaking commands or payloads', () => {
  const secretToken = 'SECRET_BEARER_TOKEN_9911';
  const hugeBody = 'x'.repeat(20_000);

  // 1. Default includePetPhase=false skips all pet-only classification.
  const disabledRaw = readFixture({
    totalStepsLength: 3,
    stepsInSlice: [
      userStep,
      modelStep,
      { type: 21, status: 8, metadata: { createdAt: { seconds: 18 }, toolCall: { name: 'read_file', argumentsJson: JSON.stringify({ Path: '/a.txt' }) } } },
    ],
  }, false);
  assert.equal(disabledRaw.steps[2].isLookupTool, undefined);
  assert.equal(disabledRaw.steps[2].toolName, undefined);
  assert.equal(disabledRaw.steps[2].toolArgs, undefined);

  // 2. With includePetPhase=true, lookup commands and write_file payloads are classified in-page and never serialized.
  const lookupRaw = readFixture({
    totalStepsLength: 3,
    stepsInSlice: [
      userStep,
      modelStep,
      { type: 21, status: 8, metadata: { createdAt: { seconds: 18 }, toolCall: { name: 'run_command', argumentsJson: JSON.stringify({ CommandLine: `rg ${secretToken} src/` }) } } },
    ],
  }, true);
  assert.equal(lookupRaw.steps[2].isLookupTool, true);
  assert.equal(JSON.stringify(lookupRaw).includes(secretToken), false, 'CommandLine must never leave the renderer');
  assert.equal(lookupRaw.steps[2].toolName, undefined);
  assert.equal(lookupRaw.steps[2].toolArgs, undefined);
  const lookupSnap = readCloudConversationSnapshot(lookupRaw);
  assert.equal(lookupSnap.turnQueue.hasActiveLookupTool, true);
  assert.equal(desktopPetTurnState(cloudId, lookupSnap), 'thinking');

  const mixedRaw = readFixture({
    totalStepsLength: 4,
    stepsInSlice: [
      userStep,
      modelStep,
      { type: 21, status: 8, metadata: { createdAt: { seconds: 18 }, toolCall: { name: 'read_file' } } },
      { type: 22, status: 8, metadata: { createdAt: { seconds: 18 }, toolCall: { name: 'write_file', argumentsJson: JSON.stringify({ Path: '/a.txt', Content: hugeBody }) } } },
    ],
  }, true);
  assert.equal(JSON.stringify(mixedRaw).includes(hugeBody.slice(0, 64)), false);
  const mixedSnap = readCloudConversationSnapshot(mixedRaw);
  assert.equal(mixedSnap.turnQueue.hasActiveLookupTool, false);
  assert.equal(mixedSnap.turnQueue.hasActiveTool, true);
  assert.equal(desktopPetTurnState(cloudId, mixedSnap), 'running');

  // 3. Streaming planner thinking-only vs visible reply (protobuf-es oneof).
  const thinkingRaw = readFixture({
    totalStepsLength: 3,
    stepsInSlice: [
      userStep,
      modelStep,
      {
        type: 15, status: 8,
        metadata: { createdAt: { seconds: 18 } },
        step: { case: 'plannerResponse', value: { thinking: `internal ${secretToken}`, response: '' } },
      },
    ],
  }, true);
  assert.equal(thinkingRaw.steps[2].isThinkingOnly, true);
  assert.equal(JSON.stringify(thinkingRaw).includes(secretToken), false);
  const thinkingSnap = readCloudConversationSnapshot(thinkingRaw);
  assert.equal(thinkingSnap.turnQueue.hasThinkingPlanner, true);
  assert.equal(desktopPetTurnState(cloudId, thinkingSnap), 'thinking');

  const replyingRaw = readFixture({
    totalStepsLength: 3,
    stepsInSlice: [
      userStep,
      modelStep,
      {
        type: 15, status: 8,
        metadata: { createdAt: { seconds: 18 } },
        step: { case: 'plannerResponse', value: { thinking: 'done', response: 'Here is the fix' } },
      },
    ],
  }, true);
  const replyingSnap = readCloudConversationSnapshot(replyingRaw);
  assert.equal(replyingSnap.turnQueue.hasThinkingPlanner, false);
  assert.equal(desktopPetTurnState(cloudId, replyingSnap), 'streaming');

  // 4. Explicit prompt tool (write_file with ArtifactMetadata.RequestFeedback) triggers approval without leaking file content.
  const feedbackRaw = readFixture({
    totalStepsLength: 2,
    stepsInSlice: [
      userStep,
      {
        ...modelStep,
        plannerResponse: {
          toolCalls: [{
            name: 'write_file',
            argumentsJson: JSON.stringify({ Path: '/plan.md', Content: hugeBody, ArtifactMetadata: { RequestFeedback: true } }),
          }],
        },
      },
    ],
  }, true);
  assert.equal(feedbackRaw.steps[1].hasUserPromptTool, true);
  assert.equal(JSON.stringify(feedbackRaw).includes(hugeBody.slice(0, 64)), false);
  const feedbackSnap = readCloudConversationSnapshot(feedbackRaw);
  assert.equal(feedbackSnap.turnQueue.hasApprovalWait, true);
  assert.equal(desktopPetTurnState(cloudId, feedbackSnap), 'approval');
  const endedFeedbackSnap = readCloudConversationSnapshot({
    ...feedbackRaw,
    executors: [{ reason: 4, lastStepIndex: 1, executionId: 'request' }],
  });
  assert.equal(desktopPetTurnState(cloudId, endedFeedbackSnap), 'completed');

  // 5. Partial tail planner calling read_file without approval signals must NOT trigger approval.
  const tailReadFile = readCloudConversationSnapshot(readFixture({
    totalStepsLength: 10,
    stepsSlice: { startIndex: -1 },
    stepsInSlice: [{
      type: 15, status: 3, metadata: { completedAt: { seconds: 50 } },
      step: { case: 'plannerResponse', value: { toolCalls: [{ name: 'read_file', argumentsJson: '{"Path":"/a"}' }] } },
    }],
  }, true));
  assert.equal(tailReadFile.turnQueue, null);
  assert.equal(tailReadFile.petPhase, null);
  assert.notEqual(desktopPetTurnState(cloudId, tailReadFile), 'approval');

  // 6. Partial tail explicit signals: status=9, lookup, thinking-only, and buffered ask_question.
  const partialThinking = readCloudConversationSnapshot(readFixture({
    totalStepsLength: 10,
    stepsSlice: { startIndex: -1 },
    stepsInSlice: [{ type: 15, status: 8, step: { case: 'plannerResponse', value: { thinking: 'checking...' } } }],
  }, true));
  assert.equal(desktopPetTurnState(cloudId, partialThinking), 'thinking');

  const partialLookup = readCloudConversationSnapshot(readFixture({
    totalStepsLength: 10,
    stepsSlice: { startIndex: -1 },
    stepsInSlice: [{ type: 21, status: 8, metadata: { toolCall: { name: 'grep_search' } } }],
  }, true));
  assert.equal(desktopPetTurnState(cloudId, partialLookup), 'thinking');

  const partialWaiting = readCloudConversationSnapshot(readFixture({
    totalStepsLength: 10,
    stepsSlice: { startIndex: -1 },
    stepsInSlice: [{ type: 21, status: 9, metadata: { toolCall: { name: 'run_command' } } }],
  }, false));
  assert.equal(desktopPetTurnState(cloudId, partialWaiting), 'approval');

  const partialAsk = readCloudConversationSnapshot(readFixture({
    totalStepsLength: 10,
    stepsSlice: { startIndex: -1 },
    stepsInSlice: [{
      type: 15, status: 3, metadata: { completedAt: { seconds: 50 } },
      step: { case: 'plannerResponse', value: { toolCalls: [{ name: 'ask_question', argumentsJson: '{}' }] } },
    }],
  }, true));
  assert.equal(desktopPetTurnState(cloudId, partialAsk), 'approval');

  const partialAskAnswered = readCloudConversationSnapshot(readFixture({
    totalStepsLength: 10,
    stepsSlice: { startIndex: -2 },
    stepsInSlice: [
      {
        type: 15, status: 3, metadata: { completedAt: { seconds: 50 } },
        step: { case: 'plannerResponse', value: { toolCalls: [{ name: 'ask_question', argumentsJson: '{}' }] } },
      },
      { type: 14, status: 11, metadata: { createdAt: { seconds: 51 } } },
    ],
  }, true));
  assert.equal(partialAskAnswered.petPhase, 'queued');
  assert.equal(desktopPetTurnState(cloudId, partialAskAnswered), 'queued');

  const queuedOnly = readCloudConversationSnapshot(readFixture({
    totalStepsLength: 10,
    stepsSlice: { startIndex: -1 },
    stepsInSlice: [{ type: 14, status: 11, metadata: { createdAt: { seconds: 51 } } }],
  }, true));
  assert.equal(desktopPetTurnState(cloudId, queuedOnly), 'queued');

  // 7. In-renderer classifiers match conversation_db classifiers across lookup and prompt boundary cases.
  for (const [command, lookup] of [
    ['git branch', true], ['git branch --show-current', true], ['git branch --list', true],
    ['git branch -D topic', false], ['git branch -d topic', false], ['git branch new-topic', false],
    ['git diff --stat', true], ['git diff --output=report', false], ['git log --output report', false],
  ]) {
    const args = JSON.stringify({ CommandLine: command });
    assert.equal(isLookupToolCall('run_command', args), lookup, command);
    const raw = readFixture({
      totalStepsLength: 10, stepsSlice: { startIndex: -1 },
      stepsInSlice: [{ type: 21, status: 8, metadata: { toolCall: { name: 'run_command', argumentsJson: args } } }],
    }, true);
    assert.equal(desktopPetTurnState(cloudId, readCloudConversationSnapshot(raw)), lookup ? 'thinking' : 'running', command);
  }
  const lookupMatrix = [
    ['read_file', '{}'],
    ['write_file', '{}'],
    ['invoke_subagent', JSON.stringify({ TypeName: 'research' })],
    ['invoke_subagent', JSON.stringify({ TypeName: 'self' })],
    ['call_mcp_tool', JSON.stringify({ ToolName: 'snapshot' })],
    ['call_mcp_tool', JSON.stringify({ ToolName: 'click' })],
    ['run_command', JSON.stringify({ CommandLine: 'rg foo && rm -rf /' })],
    ['run_command', JSON.stringify({ CommandLine: 'npm test' })],
  ];
  for (const [name, args] of lookupMatrix) {
    const raw = readFixture({
      totalStepsLength: 1,
      stepsInSlice: [{ type: 21, status: 8, metadata: { toolCall: { name, argumentsJson: args } } }],
    }, true);
    assert.equal(Boolean(raw.steps[0].isLookupTool), isLookupToolCall(name, args), `lookup parity: ${name} ${args}`);
  }
  const promptMatrix = [
    ['ask_question', '{}'],
    ['notify_user', JSON.stringify({ BlockedOnUser: true })],
    ['notify_user', JSON.stringify({ BlockedOnUser: false })],
    ['write_file', JSON.stringify({ ArtifactMetadata: { RequestFeedback: true } })],
    ['write_file', JSON.stringify({ Content: '"RequestFeedback": true' })],
    ['edit_file', JSON.stringify({ RequestFeedback: true })],
    ['run_command', JSON.stringify({ CommandLine: 'echo hi' })],
  ];
  for (const [name, args] of promptMatrix) {
    const raw = readFixture({
      totalStepsLength: 1,
      stepsInSlice: [{ type: 15, status: 3, plannerResponse: { toolCalls: [{ name, argumentsJson: args }] } }],
    }, true);
    assert.equal(Boolean(raw.steps[0].hasUserPromptTool), isUserPromptToolCall(name, args), `prompt parity: ${name} ${args}`);
  }
});
