// Metrics describe ONE model request, not a user turn or tool execution.
export function summarizeGeneration(raw = null) {
  const number = value => value !== null && value !== undefined && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;
  const ttft = number(raw?.ttft);
  const streaming = number(raw?.streaming);
  const duration = ttft !== null && streaming !== null ? ttft + streaming : null;
  const output = number(raw?.output);
  const reply = number(raw?.reply);
  const thinking = number(raw?.thinking);
  const splitMatches = output !== null && reply !== null && thinking !== null && output === reply + thinking;
  return {
    requestIndex: raw?.requestIndex ?? null,
    ttft, streaming, duration, output,
    reply: splitMatches ? reply : null,
    thinking: splitMatches ? thinking : null,
    tps: output !== null && output > 0 && duration !== null && duration > 0 ? output / duration : null,
  };
}

// Footer speed is the latest COMPLETED measured request in scope.
// Verified local enums: PLANNER_RESPONSE=15, DONE=3.
function latestMeasuredSpeed(requests, steps, userStepIndex = null) {
  const childExecution = userStepIndex === null;
  const stepMap = new Map(steps.map(step => [step.idx, step]));
  let generation = null;
  let completedAtMs = 0;
  for (const request of requests) {
    if ((!childExecution && request.lastStepIndex < userStepIndex) || request.requestError?.kind !== 'none') continue;
    const response = request.stepIndices?.map(idx => stepMap.get(idx)).find(step =>
      step?.step_type === 15 && (childExecution || step.idx > userStepIndex) && step.status === 3);
    if (!response) continue;
    const candidate = summarizeGeneration(request.generation);
    if (candidate.tps === null) continue;
    generation = candidate;
    completedAtMs = (childExecution ? response.recordedCompletedAtMs || response.terminalAtMs : response.completedAtMs) || 0;
  }
  return { generation, completedAtMs };
}

const ACTIVE_STEP_STATUSES = new Set([1, 2, 8, 9, 11]);

const LOOKUP_TOOLS = new Set([
  'read_file', 'view_file', 'view_file_outline', 'view_code_item',
  'grep_search', 'find_by_name', 'list_dir',
  'search_web', 'read_url_content', 'search_marketplace',
  'read_resource', 'list_resources', 'list_plugin_accounts',
]);

export function isLookupToolCall(name, argsText = '') {
  const n = String(name || '').toLowerCase();
  if (!n) return false;
  if (LOOKUP_TOOLS.has(n)) return true;
  if (/(^|_)(read|view|grep|find|search|list|fetch|query|lookup)($|_)/.test(n)) return true;
  if (n === 'invoke_subagent') {
    try {
      const parsed = JSON.parse(argsText);
      return /^(research|browser)$/i.test(String(parsed?.TypeName || ''));
    } catch { return false; }
  }
  if (n === 'call_mcp_tool') {
    try {
      const parsed = JSON.parse(argsText);
      return /^(read_text|query|snapshot|fetch|navigate|search|list_databases|reference)$/i.test(String(parsed?.ToolName || ''));
    } catch { return false; }
  }
  if (n === 'run_command') {
    let cmd = '';
    try {
      const parsed = JSON.parse(argsText);
      cmd = String(parsed?.CommandLine ?? parsed?.command ?? parsed?.cmd ?? '');
    } catch { return false; }
    if (!cmd || /[;&|><`\r\n]|\$?\(/.test(cmd)) return false;
    return /^\s*(rg|fd|grep|findstr|dir|ls|cat|type|head|tail|Get-Content|Get-ChildItem|Select-String|where\.exe|git\s+(status|log|diff|show|branch))\b/i.test(cmd);
  }
  return false;
}

export function isUserPromptToolCall(name, argsText = '') {
  const n = String(name || '').toLowerCase();
  if (!n) return false;
  if (n === 'ask_question') return true;
  if (n === 'notify_user' || n === 'write_file' || n === 'edit_file') {
    try {
      const parsed = JSON.parse(argsText);
      if (!parsed || typeof parsed !== 'object') return false;
      if (n === 'notify_user') return parsed.BlockedOnUser === true;
      return parsed.ArtifactMetadata?.RequestFeedback === true || parsed.RequestFeedback === true;
    } catch { return false; }
  }
  return false;
}

export function summarizeTurnSpeed(requests, steps, userStepIndex) {
  if (!Number.isInteger(userStepIndex)) return null;
  return {
    userStepIndex, ...latestMeasuredSpeed(requests, steps, userStepIndex),
    hasActiveStep: steps.some(step => step.idx > userStepIndex && step.step_type !== 14 && ACTIVE_STEP_STATUSES.has(step.status)),
  };
}

export function summarizeConversationSpeed(requests = []) {
  let totalOutput = 0;
  let totalDuration = 0;
  let measuredRequests = 0;
  const tpsValues = [];
  for (const request of requests) {
    if (request?.requestError?.kind && request.requestError.kind !== 'none') continue;
    const gen = summarizeGeneration(request?.generation);
    if (gen.tps === null || !(gen.output > 0) || !(gen.duration > 0)) continue;
    totalOutput += gen.output;
    totalDuration += gen.duration;
    measuredRequests++;
    tpsValues.push(gen.tps);
  }
  let tpsStdDev = null;
  if (tpsValues.length >= 2) {
    const mean = tpsValues.reduce((sum, val) => sum + val, 0) / tpsValues.length;
    const variance = tpsValues.reduce((sum, val) => sum + (val - mean) ** 2, 0) / tpsValues.length;
    tpsStdDev = Math.sqrt(variance);
  }
  return {
    avgTps: totalDuration > 0 ? totalOutput / totalDuration : null,
    tpsStdDev,
    measuredRequests,
  };
}

export function summarizeSubagentTurnSpeed(requests, steps, execution) {
  return {
    executionId: execution.executionId, ...latestMeasuredSpeed(requests, steps),
    hasActiveStep: execution.state === 'running' || execution.state === 'queued',
  };
}

// Reported TTFTs and local step-based estimates have different timing boundaries.
const validEpoch = value => Number.isFinite(value) && value > 0 ? value : null;

export function summarizeTurnQueue(requests, steps, userStepIndex, executors = [], childExecution = false) {
  if (!Number.isInteger(userStepIndex)) return null;
  // An older request can create its response step after the next input.
  const priorPlannerLinks = new Set();
  const currentPlannerLinks = new Set();
  for (const request of childExecution ? [] : requests) {
    const input = request.lastStepIndex;
    if (!Number.isInteger(input) || input < 0) continue;
    const links = input < userStepIndex ? priorPlannerLinks : currentPlannerLinks;
    for (const idx of request.stepIndices || []) {
      if (idx > userStepIndex) links.add(idx);
    }
  }
  const isPriorLink = idx => priorPlannerLinks.has(idx) && !currentPlannerLinks.has(idx);
  const isPriorPlanner = step => step.step_type === 15 && isPriorLink(step.idx);
  const scope = steps.filter(step => step.idx >= userStepIndex && !isPriorPlanner(step));
  const user = scope.find(step => step.idx === userStepIndex && step.step_type === 14);
  if (!user && !childExecution) return null;

  const active = scope.some(step => step.step_type !== 14 && ACTIVE_STEP_STATUSES.has(step.status));
  const executor = executors.filter(item => item.lastStepIndex >= userStepIndex).at(-1);
  const finalStep = executor && scope.find(step => step.idx === executor.lastStepIndex);
  const laterExecution = executor && scope.some(step => step.idx > executor.lastStepIndex && ![14, 101, 17].includes(step.step_type));
  const executionMatches = finalStep && (!executor.executionId || !finalStep.executionId || executor.executionId === finalStep.executionId);
  const executorEnded = Boolean(executor && executionMatches && !laterExecution && ![0, 7, 12].includes(executor.reason));
  const turnTerminal = childExecution ? executorEnded : !active && (
    executorEnded || ([6, 12].includes(user?.status) && scope.every(step => step.step_type === 14))
  );

  const plannerIndices = new Set(scope.filter(step => step.step_type === 15).map(step => step.idx));
  const coveredSteps = new Set();
  const waits = [];
  for (const request of requests) {
    const input = request.lastStepIndex;
    const links = request.stepIndices || [];
    // Child requests have already been scoped by execution, not by input.
    if (!childExecution) {
      if (Number.isInteger(input) && input >= 0) {
        if (input < userStepIndex) continue;
      } else if (!links.some(idx => plannerIndices.has(idx)) ||
          links.some(idx => idx <= userStepIndex || isPriorLink(idx))) {
        // A generated step can identify the wait when the request has no input index.
        continue;
      }
    }
    const ttft = request.generation?.ttft;
    if (ttft !== null && ttft !== undefined && Number.isFinite(ttft) && ttft >= 0) {
      waits.push(ttft);
      for (const idx of links) coveredSteps.add(idx);
    }
  }
  for (const step of scope) {
    if (step.step_type !== 15 || coveredSteps.has(step.idx)) continue;
    const created = validEpoch(step.createdAtMs);
    const generating = validEpoch(step.generatingAtMs);
    if (created && generating && generating >= created) {
      waits.push((generating - created) / 1000);
    }
  }

  const activeTools = scope.filter(step => step.step_type !== 14 && step.step_type !== 15 && ACTIVE_STEP_STATUSES.has(step.status));
  const hasApprovalWait = scope.some(step => step.step_type !== 14 && step.status === 9);
  const hasActiveTool = activeTools.length > 0;
  const hasActiveLookupTool = hasActiveTool && activeTools.every(step => step.isLookupTool);
  const streamingPlanners = scope.filter(step => step.step_type === 15 && step.status === 8);
  const hasStreamingPlanner = streamingPlanners.length > 0;
  const hasThinkingPlanner = hasStreamingPlanner && streamingPlanners.every(step => step.isThinkingOnly);
  // An older planner is not counted here, but may still be keeping the composer in Working.
  const hasPriorActivePlanner = steps.some(step => isPriorPlanner(step) && ACTIVE_STEP_STATUSES.has(step.status));
  const pendingPlanner = scope.findLast(step => step.step_type === 15 && [1, 2].includes(step.status));
  // Status and timing records can arrive in different snapshots.
  const waitingPendingPlanner = Boolean(pendingPlanner && !coveredSteps.has(pendingPlanner.idx) && !validEpoch(pendingPlanner.generatingAtMs));
  let waitingSinceMs = null;
  let pendingToolSinceMs = null;
  let hasPromptToolWait = false;
  if (!turnTerminal && !hasActiveTool && !hasStreamingPlanner) {
    if (pendingPlanner) {
      if (waitingPendingPlanner) {
        waitingSinceMs = validEpoch(pendingPlanner.createdAtMs);
      }
    } else if (!childExecution && !hasPriorActivePlanner) {
      const relevant = scope.filter(step => !(step.step_type === 14 && step.status === 11) && ![101, 17].includes(step.step_type));
      const last = relevant.at(-1);
      if (last) {
        if (last.step_type === 14) {
          waitingSinceMs = validEpoch(last.inputStartedAtMs);
        } else if (last.step_type !== 15 || last.status === 3) {
          waitingSinceMs = validEpoch(last.recordedCompletedAtMs) || validEpoch(last.terminalAtMs);
          if (last.step_type === 15 && last.status === 3) {
            if (last.hasUserPromptTool) hasPromptToolWait = true;
            if (last.hasPendingToolCalls) pendingToolSinceMs = waitingSinceMs;
          }
        }
      }
    }
  }

  return {
    userStepIndex,
    waits,
    waitingSinceMs,
    pendingToolSinceMs,
    hasApprovalWait: hasApprovalWait || hasPromptToolWait,
    hasPendingPlanner: waitingPendingPlanner,
    hasStreamingPlanner,
    hasThinkingPlanner,
    hasActiveTool,
    hasActiveLookupTool,
    turnTerminal,
  };
}
