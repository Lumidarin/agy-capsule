import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { inspect } from 'node:util';

export const CLAUDE_MEM_DEFAULT_WORKER_URL = 'http://127.0.0.1:37777';
export const CLAUDE_MEM_USER_AGENT = 'claude-mem-agy-capsule/0.1.0';
export const CLAUDE_MEM_MAX_RESPONSE_BYTES = 1_048_576; // 1 MiB
export const CLAUDE_MEM_DEFAULT_TIMEOUT_MS = 5_000;
export const CLAUDE_MEM_SEMANTIC_MIN_CHARS = 20;
export const CLAUDE_MEM_MAX_JSON_DEPTH = 64;
export const CLAUDE_MEM_MAX_INT_DIGITS = 4300;
export const CLAUDE_MEM_DEFAULT_MAX_SCAN_CHARS = 200_000;
export const CLAUDE_MEM_DEFAULT_MAX_SCAN_OPS = CLAUDE_MEM_DEFAULT_MAX_SCAN_CHARS * 4 + 64;
export const CLAUDE_MEM_DEFAULT_MAX_SCAN_PASSES = 8;

export const CLAUDE_MEM_MCP_PACKAGE = 'claude-mem@17.18.1';
export const CLAUDE_MEM_MCP_COMMAND = 'npx -y claude-mem@17.18.1 mcp';
export const CLAUDE_MEM_HOSTED_MCP_URL = 'https://cmem.ai/api/mcp';
export const CLAUDE_MEM_HOSTED_OAUTH_REGISTER_URL = 'https://cmem.ai/oauth/register';

const FORBIDDEN_REQUEST_HEADERS = new Set(['origin', 'referer']);
const INSPECT_CUSTOM = inspect.custom;

const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi, '[REDACTED_PRIVATE_KEY]'],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/gi, '[REDACTED_PRIVATE_KEY]'],
  [/\bbearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]'],
  [/(?<![A-Za-z0-9])sk-(?:proj-|ant-[A-Za-z0-9_-]*|svcacct-|live-|test-)?[A-Za-z0-9_-]{8,}(?![A-Za-z0-9])/gi, '[REDACTED_KEY]'],
  [/(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{8,}(?![A-Za-z0-9])/gi, '[REDACTED_KEY]'],
  [/(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9_]{8,}(?![A-Za-z0-9])/gi, '[REDACTED_KEY]'],
  [/(?<![A-Za-z0-9])AIza[A-Za-z0-9_-]{8,}(?![A-Za-z0-9])/gi, '[REDACTED_KEY]'],
  [/(?<![A-Za-z0-9])AKIA[A-Z0-9]{12,}(?![A-Za-z0-9])/gi, '[REDACTED_KEY]'],
  [/(?<![A-Za-z0-9])xox[bpas]-[A-Za-z0-9-]{8,}(?![A-Za-z0-9])/gi, '[REDACTED_KEY]'],
];

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasControlChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function assertNoControlChars(value, field) {
  if (hasControlChars(value)) {
    throw new Error(`${field} contains invalid control or newline characters`);
  }
  return value;
}

function isAsciiWhitespace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f';
}

function envFlagEnabled(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return false;
  const norm = value.trim().toLowerCase();
  return norm === '1' || norm === 'true' || norm === 'yes' || norm === 'on';
}

function isIpv4Loopback(host) {
  return isIP(host) === 4 && host.startsWith('127.');
}

export function isLoopbackHostname(rawHost) {
  if (typeof rawHost !== 'string') return false;
  const host =
    rawHost.startsWith('[') && rawHost.endsWith(']')
      ? rawHost.slice(1, -1).toLowerCase()
      : rawHost.toLowerCase();

  if (host === 'localhost' || host === 'localhost.') return true;
  if (isIpv4Loopback(host)) return true;
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;

  if (host.startsWith('::ffff:')) {
    const mapped = host.slice('::ffff:'.length);
    if (isIpv4Loopback(mapped)) return true;
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1], 16);
      return ((hi >> 8) & 0xff) === 127;
    }
  }
  return false;
}

export function validateWorkerUrl(rawUrl, allowRemote = false, hasToken = false) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('claude-mem worker URL must be a non-empty string');
  }
  assertNoControlChars(rawUrl, 'worker URL');

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid claude-mem worker URL: ${rawUrl}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported claude-mem URL protocol: ${parsed.protocol}`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('claude-mem worker URL must not embed userinfo credentials');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new Error('claude-mem worker URL must not include query or fragment');
  }
  if (!parsed.hostname) {
    throw new Error('claude-mem worker URL must include a hostname');
  }

  const loopback = isLoopbackHostname(parsed.hostname);
  if (!loopback) {
    if (!allowRemote) {
      throw new Error(`Refusing non-loopback claude-mem worker URL "${parsed.hostname}" without allowRemote=true`);
    }
    if (parsed.protocol !== 'https:') {
      throw new Error(
        hasToken
          ? 'Credentialed remote claude-mem worker URLs must use https://'
          : 'Remote claude-mem worker URLs must use https://',
      );
    }
  }

  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.protocol}//${parsed.host}${pathname}`;
}

export function validateProject(project, field = 'project') {
  if (typeof project !== 'string') {
    throw new Error(`${field} must be a non-empty string`);
  }
  assertNoControlChars(project, field);
  const trimmed = project.trim();
  if (!trimmed) {
    throw new Error(`${field} must not be empty or whitespace`);
  }
  return trimmed;
}

export function deriveProjectId(workspaceDir) {
  const valid = validateProject(workspaceDir, 'workspaceDir');
  const base = basename(valid).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'workspace';
  const digest = createHash('sha256').update(valid).digest('hex').slice(0, 8);
  return `${base}-${digest}`;
}

export function resolveEffectiveProject(requestedProject, configuredProject, envProject) {
  if (envProject !== undefined) {
    const locked = validateProject(envProject, 'CLAUDE_MEM_PROJECT');
    if (configuredProject !== undefined) {
      const cfg = validateProject(configuredProject, 'project');
      if (cfg !== locked) {
        throw new Error(`Project mismatch: configured "${cfg}" does not match CLAUDE_MEM_PROJECT "${locked}"`);
      }
    }
    if (requestedProject !== undefined) {
      const req = validateProject(requestedProject, 'project');
      if (req !== locked) {
        throw new Error(`Project mismatch: requested "${req}" does not match locked "${locked}"`);
      }
    }
    return locked;
  }

  if (configuredProject !== undefined) {
    const locked = validateProject(configuredProject, 'project');
    if (requestedProject !== undefined) {
      const req = validateProject(requestedProject, 'project');
      if (req !== locked) {
        throw new Error(`Project mismatch: requested "${req}" does not match configured "${locked}"`);
      }
    }
    return locked;
  }

  if (requestedProject !== undefined) {
    return validateProject(requestedProject, 'project');
  }

  throw new Error('claude-mem requires a non-empty configured project');
}

function validateOptionalToken(rawToken) {
  if (rawToken === undefined || rawToken === null) return undefined;
  if (typeof rawToken !== 'string') {
    throw new Error('claude-mem token must be a string');
  }
  assertNoControlChars(rawToken, 'token');
  const trimmed = rawToken.trim();
  return trimmed || undefined;
}

export function buildClaudeMemMcpConfig(options = {}) {
  const env = {};
  if (typeof options.project === 'string' && options.project.trim() && !hasControlChars(options.project)) {
    env.CLAUDE_MEM_PROJECT = options.project.trim();
  }
  return {
    stdio: {
      name: 'claude-mem',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', CLAUDE_MEM_MCP_PACKAGE, 'mcp'],
      installCommand: 'npx claude-mem install',
      requirements: 'Node ^20.19.0 || >=22.12.0 and Bun >=1.2.16',
      requiresApiKey: false,
      ...(Object.keys(env).length > 0 ? { env } : {}),
    },
    hosted: {
      name: 'claude-mem-hosted',
      transport: 'streamable-http',
      url: CLAUDE_MEM_HOSTED_MCP_URL,
      authMode: 'oauth2-pkce-dcr',
      oauthRegisterUrl: CLAUDE_MEM_HOSTED_OAUTH_REGISTER_URL,
      requiresStaticApiKey: false,
    },
  };
}

export const getClaudeMemMcpPresets = buildClaudeMemMcpConfig;

function matchesIgnoreCaseAt(input, index, lowerAscii) {
  if (index + lowerAscii.length > input.length) return false;
  for (let i = 0; i < lowerAscii.length; i += 1) {
    const code = input.charCodeAt(index + i);
    const lowerCode = code >= 65 && code <= 90 ? code + 32 : code;
    if (lowerCode !== lowerAscii.charCodeAt(i)) return false;
  }
  return true;
}

function isPrivateTokenAt(input, ltPos) {
  const len = input.length;
  if (ltPos + 1 >= len) return false;
  const nextCode = input.charCodeAt(ltPos + 1);
  if (nextCode === 47 && matchesIgnoreCaseAt(input, ltPos + 2, 'private')) {
    const after = ltPos + 9;
    const ch = after < len ? input[after] : '';
    return after === len || ch === '>' || isAsciiWhitespace(ch);
  }
  if ((nextCode === 112 || nextCode === 80) && matchesIgnoreCaseAt(input, ltPos + 1, 'private')) {
    const after = ltPos + 8;
    const ch = after < len ? input[after] : '';
    return after === len || ch === '>' || ch === '/' || isAsciiWhitespace(ch);
  }
  return false;
}

function scanTagEnd(input, startPos, opsRef, maxOps, allowSelfClosing, breakOnLt) {
  let pos = startPos;
  let quote = null;
  let prevNonSpace = '';
  while (pos < input.length) {
    if (++opsRef.count > maxOps) return { exceeded: true, pos };
    const ch = input[pos];
    if (quote !== null) {
      if (ch === quote) quote = null;
      pos += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      prevNonSpace = ch;
      pos += 1;
      continue;
    }
    if (ch === '>') {
      return { closed: true, pos: pos + 1, selfClosing: allowSelfClosing && prevNonSpace === '/' };
    }
    if (ch === '<' && (breakOnLt || isPrivateTokenAt(input, pos))) {
      return { closed: false, hitLt: true, pos };
    }
    if (!isAsciiWhitespace(ch)) prevNonSpace = ch;
    pos += 1;
  }
  return { closed: false, hitLt: false, pos };
}

function isReconstructedSpan(origIndex, start, endExclusive) {
  if (endExclusive <= start) return false;
  return origIndex[endExclusive - 1] - origIndex[start] !== endExclusive - 1 - start;
}

function appendRange(charsOut, idxOut, input, origIndex, start, end) {
  if (start < 0 || end <= start) return;
  for (let i = start; i < end; i += 1) {
    charsOut.push(input[i]);
    idxOut.push(origIndex[i]);
  }
}

function tryCloseFrame(state, lt, endPos, origIndex) {
  if (state.frameReconstructed.length === 0) {
    appendRange(state.charsOut, state.idxOut, state.input, origIndex, state.keepStart, lt);
    state.keepStart = endPos;
    state.removed = true;
    state.removedClosed = true;
    return;
  }
  const closerReconstructed = isReconstructedSpan(origIndex, lt, endPos);
  const topReconstructed = state.frameReconstructed[state.frameReconstructed.length - 1];
  // Never let a reconstructed </private> closer pop an original outer <private> frame.
  if (!topReconstructed && closerReconstructed) return;
  state.frameReconstructed.pop();
  if (state.frameReconstructed.length === 0) {
    state.keepStart = endPos;
    state.removed = true;
    state.removedClosed = true;
  }
}

function handleOpenPrivate(state, lt, tag, origIndex) {
  if (tag.closed) {
    if (state.frameReconstructed.length === 0) {
      appendRange(state.charsOut, state.idxOut, state.input, origIndex, state.keepStart, lt);
    }
    if (!tag.selfClosing) {
      state.frameReconstructed.push(isReconstructedSpan(origIndex, lt, tag.pos));
      state.keepStart = -1;
    } else if (state.frameReconstructed.length === 0) {
      state.keepStart = tag.pos;
      state.removedClosed = true;
    }
    state.removed = true;
    state.cursor = tag.pos;
    return;
  }
  if (tag.hitLt) {
    if (state.frameReconstructed.length === 0) {
      appendRange(state.charsOut, state.idxOut, state.input, origIndex, state.keepStart, lt);
    }
    state.frameReconstructed.push(isReconstructedSpan(origIndex, lt, tag.pos));
    state.keepStart = -1;
    state.removed = true;
    state.cursor = tag.pos;
    return;
  }
  if (state.frameReconstructed.length === 0) {
    appendRange(state.charsOut, state.idxOut, state.input, origIndex, state.keepStart, lt);
  }
  state.keepStart = -1;
  state.removed = true;
  state.cursor = state.input.length;
}

function runPrivateScrubPass(input, origIndex, opsRef, maxOps) {
  const len = input.length;
  const state = {
    input,
    charsOut: [],
    idxOut: [],
    keepStart: 0,
    frameReconstructed: [],
    cursor: 0,
    removed: false,
    removedClosed: false,
  };
  while (state.cursor < len) {
    if (++opsRef.count > maxOps) return { ok: false, truncated: true };
    const lt = input.indexOf('<', state.cursor);
    if (lt === -1) break;
    const nextCode = lt + 1 < len ? input.charCodeAt(lt + 1) : 0;
    if (nextCode === 47 && matchesIgnoreCaseAt(input, lt + 2, 'private')) {
      const nextCh = lt + 9 < len ? input[lt + 9] : '';
      if (nextCh === '>' || isAsciiWhitespace(nextCh)) {
        const tag = scanTagEnd(input, lt + 9, opsRef, maxOps, false, true);
        if (tag.exceeded) return { ok: false, truncated: true };
        if (tag.closed) tryCloseFrame(state, lt, tag.pos, origIndex);
        state.cursor = tag.pos;
        continue;
      }
    }
    if ((nextCode === 112 || nextCode === 80) && matchesIgnoreCaseAt(input, lt + 1, 'private')) {
      const after = lt + 8;
      const nextCh = after < len ? input[after] : '';
      if (after === len || nextCh === '>' || nextCh === '/' || isAsciiWhitespace(nextCh)) {
        const tag = scanTagEnd(input, after, opsRef, maxOps, true, false);
        if (tag.exceeded) return { ok: false, truncated: true };
        handleOpenPrivate(state, lt, tag, origIndex);
        continue;
      }
    }
    state.cursor = lt + 1;
  }
  if (state.frameReconstructed.length === 0 && state.keepStart !== -1) {
    appendRange(state.charsOut, state.idxOut, input, origIndex, state.keepStart, len);
  } else if (state.frameReconstructed.length > 0) {
    state.removed = true;
  }
  return {
    ok: true,
    removed: state.removed,
    removedClosed: state.removedClosed,
    text: state.charsOut.join(''),
    origIndex: Int32Array.from(state.idxOut),
  };
}

export function scrubPrivateTags(input, opts = {}) {
  if (typeof input !== 'string') {
    return { text: '', truncated: false, failed: true, passExhausted: false };
  }
  if (input.length === 0) {
    return { text: '', truncated: false, failed: false, passExhausted: false };
  }
  const options = typeof opts === 'number' ? { maxOps: opts } : opts;
  const maxChars = options.maxChars ?? CLAUDE_MEM_DEFAULT_MAX_SCAN_CHARS;
  const maxOps =
    options.maxOps ?? Math.min(CLAUDE_MEM_DEFAULT_MAX_SCAN_OPS, Math.max(8192, input.length * 4 + 64));
  const maxPasses = options.maxPasses ?? CLAUDE_MEM_DEFAULT_MAX_SCAN_PASSES;

  if (maxChars < 1 || maxOps < 1 || maxPasses < 1 || input.length > maxChars) {
    return { text: '', truncated: true, failed: true, passExhausted: false };
  }

  const opsRef = { count: 0 };
  let current = input;
  let origIndex = new Int32Array(input.length);
  for (let i = 0; i < input.length; i += 1) origIndex[i] = i;

  for (let pass = 0; pass < maxPasses; pass += 1) {
    const res = runPrivateScrubPass(current, origIndex, opsRef, maxOps);
    if (!res.ok) {
      return { text: '', truncated: true, failed: true, passExhausted: false };
    }
    current = res.text;
    origIndex = res.origIndex;
    if (!current || !res.removedClosed) {
      return { text: current, truncated: false, failed: false, passExhausted: false };
    }
  }

  const finalCheck = runPrivateScrubPass(current, origIndex, opsRef, maxOps);
  if (!finalCheck.ok) {
    return { text: '', truncated: true, failed: true, passExhausted: false };
  }
  if (finalCheck.removedClosed) {
    return { text: '', truncated: false, failed: true, passExhausted: true };
  }
  return { text: finalCheck.text, truncated: false, failed: false, passExhausted: false };
}

export function tryRedactString(input, opts = {}) {
  if (opts.budgetRef) {
    if (typeof input !== 'string' || input.length > opts.budgetRef.remaining) {
      return { text: '', truncated: true, failed: true, passExhausted: false };
    }
    opts.budgetRef.remaining -= input.length;
  }
  const scrubbed = scrubPrivateTags(input, opts);
  if (scrubbed.failed) {
    return {
      text: '',
      truncated: scrubbed.truncated,
      failed: true,
      passExhausted: scrubbed.passExhausted,
    };
  }
  let out = scrubbed.text;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return { text: out, truncated: false, failed: false, passExhausted: false };
}

export function redactString(input) {
  return tryRedactString(input).text;
}

export function tryRedactSecrets(
  value,
  opts = {},
  depth = 0,
  seen = new WeakSet(),
  budgetRef = opts.budgetRef ?? { remaining: opts.maxChars ?? CLAUDE_MEM_DEFAULT_MAX_SCAN_CHARS },
) {
  if (depth > 32) {
    return { value: '[REDACTED_DEPTH_LIMIT]', truncated: false, failed: false, passExhausted: false };
  }
  if (typeof value === 'string') {
    const res = tryRedactString(value, { ...opts, budgetRef });
    return { value: res.text, truncated: res.truncated, failed: res.failed, passExhausted: res.passExhausted };
  }
  if (value === null || typeof value !== 'object') {
    return { value, truncated: false, failed: false, passExhausted: false };
  }
  if (seen.has(value)) {
    return { value: '[Circular]', truncated: false, failed: false, passExhausted: false };
  }
  seen.add(value);

  if (Array.isArray(value)) {
    const arr = [];
    for (const item of value) {
      const itemRes = tryRedactSecrets(item, opts, depth + 1, seen, budgetRef);
      if (itemRes.failed) {
        return { value: [], truncated: itemRes.truncated, failed: true, passExhausted: itemRes.passExhausted };
      }
      arr.push(itemRes.value);
    }
    return { value: arr, truncated: false, failed: false, passExhausted: false };
  }

  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    const cleanKey = tryRedactString(k, { ...opts, budgetRef });
    if (cleanKey.failed) {
      return { value: {}, truncated: cleanKey.truncated, failed: true, passExhausted: cleanKey.passExhausted };
    }
    const cleanVal = tryRedactSecrets(v, opts, depth + 1, seen, budgetRef);
    if (cleanVal.failed) {
      return { value: {}, truncated: cleanVal.truncated, failed: true, passExhausted: cleanVal.passExhausted };
    }
    out[cleanKey.text] = cleanVal.value;
  }
  return { value: out, truncated: false, failed: false, passExhausted: false };
}

export function filterRowsByProject(rows, expectedProject) {
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    if (typeof row.project === 'string' && row.project === expectedProject) {
      out.push(row);
    }
  }
  return out;
}

const USER_PROMPT_HEADING_RE = /^(?:#{1,6}\s*)?(?:\*\*)?\s*User\s+Prompt\s*#\d+\b/i;
const MARKDOWN_HEADING_OR_HR_RE = /^(?:#{1,6}\s+|---+\s*$|\|\s*(?:ID|#)\s*\|)/i;
const STRUCTURAL_OBS_ID_PATTERNS = [
  /^\|\s*\[?#?(\d+)\]?\s*(?:\||$)/,
  /^(?:[-*]\s+)\[?(?:\*\*)?#(\d+)(?:\*\*)?\]?(?=\s|$|:|—|-|\|)/,
  /^#{1,6}\s+\[?(?:\*\*)?#(\d+)(?:\*\*)?\]?(?=\s|$|:|—|-|\|)/,
  /^(?:[-*]\s+)?(?:\*\*)?(?:Observation\s+#?|obs_id\s*:\s*#?)(\d+)(?:\*\*)?\b/i,
];

function matchStructuralObsId(trimmedLine) {
  for (const re of STRUCTURAL_OBS_ID_PATTERNS) {
    const m = re.exec(trimmedLine);
    if (m) {
      const num = Number(m[1]);
      if (Number.isSafeInteger(num) && num > 0) return num;
    }
  }
  return undefined;
}

export function extractTimelineObservationIds(payload, expectedProject) {
  const ids = [];
  const seen = new Set();
  const excludedIds = new Set();
  const observations = [];
  const items = [];

  const markExcluded = (id) => {
    if (typeof id === 'number' && Number.isSafeInteger(id)) excludedIds.add(String(id));
    else if (typeof id === 'string' && id.trim() !== '') excludedIds.add(id.trim());
  };

  const pushId = (id) => {
    if (typeof id === 'number' && Number.isSafeInteger(id)) {
      const key = String(id);
      if (!excludedIds.has(key) && !seen.has(key)) {
        seen.add(key);
        ids.push(id);
      }
    } else if (typeof id === 'string' && id.trim() !== '') {
      const trimmed = id.trim();
      if (!excludedIds.has(trimmed) && !seen.has(trimmed)) {
        seen.add(trimmed);
        ids.push(trimmed);
      }
    }
  };

  const collectStructured = (rows, target) => {
    for (const row of rows) {
      if (!isRecord(row)) continue;
      if (typeof row.project !== 'string' || row.project !== expectedProject) {
        markExcluded(row.id);
        continue;
      }
      if (typeof row.title === 'string' && USER_PROMPT_HEADING_RE.test(row.title.trim())) continue;
      if (typeof row.type === 'string' && row.type.toLowerCase() === 'user_prompt') continue;
      target.push({ ...row });
      pushId(row.id);
    }
  };

  const inspectText = (text) => {
    let inUserPromptBlock = false;
    for (const rawLine of text.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (USER_PROMPT_HEADING_RE.test(trimmed)) {
        inUserPromptBlock = true;
        continue;
      }
      if (inUserPromptBlock) {
        if (MARKDOWN_HEADING_OR_HR_RE.test(trimmed)) {
          inUserPromptBlock = false;
        } else {
          continue;
        }
      }
      const num = matchStructuralObsId(trimmed);
      if (num !== undefined) pushId(num);
    }
  };

  if (Array.isArray(payload)) {
    collectStructured(payload, observations);
    return { observationIds: ids, observations, items, raw: payload };
  }

  if (!isRecord(payload)) {
    if (typeof payload === 'string') inspectText(payload);
    return { observationIds: ids, observations, items, raw: payload };
  }

  if (Array.isArray(payload.observations)) {
    collectStructured(payload.observations, observations);
  }
  if (Array.isArray(payload.items)) {
    collectStructured(payload.items, items);
  }
  if (typeof payload.timeline === 'string') {
    if (typeof payload.project !== 'string' || payload.project === expectedProject) {
      inspectText(payload.timeline);
    }
  }
  if (typeof payload.markdown === 'string') {
    if (typeof payload.project !== 'string' || payload.project === expectedProject) {
      inspectText(payload.markdown);
    }
  }
  if (Array.isArray(payload.content)) {
    for (const block of payload.content) {
      if (!isRecord(block) || typeof block.text !== 'string') continue;
      if (typeof block.project === 'string' && block.project !== expectedProject) continue;
      inspectText(block.text);
    }
  }
  if (typeof payload.text === 'string') {
    if (typeof payload.project !== 'string' || payload.project === expectedProject) {
      inspectText(payload.text);
    }
  }

  return { observationIds: ids, observations, items, raw: payload };
}

function normalizeRecord(row) {
  // Preserve obs_type vs type distinctly.
  return { ...row };
}

function isPayloadRefusal(data) {
  if (!isRecord(data)) return false;
  return data.isError === true || data.ok === false || data.success === false;
}

function normalizeSearchData(payload, expectedProject, usedSemantic, extra = {}) {
  if (Array.isArray(payload)) {
    const observations = filterRowsByProject(payload, expectedProject).map(normalizeRecord);
    return {
      observations,
      sessions: [],
      prompts: [],
      results: observations,
      totalResults: observations.length,
      usedSemantic,
      ...extra,
    };
  }
  if (!isRecord(payload)) {
    return {
      observations: [],
      sessions: [],
      prompts: [],
      results: [],
      totalResults: 0,
      usedSemantic,
      ...extra,
    };
  }

  const rawObs = Array.isArray(payload.observations)
    ? payload.observations
    : Array.isArray(payload.results)
      ? payload.results
      : [];
  const rawSessions = Array.isArray(payload.sessions) ? payload.sessions : [];
  const rawPrompts = Array.isArray(payload.prompts) ? payload.prompts : [];

  const observations = filterRowsByProject(rawObs, expectedProject).map(normalizeRecord);
  const sessions = filterRowsByProject(rawSessions, expectedProject).map(normalizeRecord);
  const prompts = filterRowsByProject(rawPrompts, expectedProject).map(normalizeRecord);
  const results = Array.isArray(payload.results)
    ? filterRowsByProject(payload.results, expectedProject).map(normalizeRecord)
    : [...observations, ...sessions, ...prompts];

  const context = typeof payload.context === 'string' ? payload.context : undefined;
  const count = typeof payload.count === 'number' && Number.isFinite(payload.count) ? payload.count : undefined;
  const structuredTotal = observations.length + sessions.length + prompts.length;
  const totalResults = structuredTotal > 0 ? structuredTotal : (count ?? results.length);

  return {
    ...(context !== undefined ? { context } : {}),
    ...(count !== undefined ? { count } : {}),
    observations,
    sessions,
    prompts,
    results,
    totalResults,
    usedSemantic,
    ...extra,
  };
}

function parseTimelineAnchor(anchor) {
  if (anchor === undefined || anchor === null) {
    return { provided: false, valid: false };
  }
  if (typeof anchor === 'boolean') {
    return { provided: true, valid: false, error: 'timeline anchor must be a positive integer, not boolean' };
  }
  if (typeof anchor === 'number') {
    if (!Number.isSafeInteger(anchor) || anchor <= 0) {
      return { provided: true, valid: false, error: 'timeline anchor must be a positive integer' };
    }
    return { provided: true, valid: true, value: String(anchor) };
  }
  if (typeof anchor === 'string') {
    if (hasControlChars(anchor)) {
      return { provided: true, valid: false, error: 'timeline anchor contains invalid control characters' };
    }
    const trimmed = anchor.trim();
    if (!trimmed || !/^0*[1-9]\d*$/.test(trimmed)) {
      return { provided: true, valid: false, error: 'timeline anchor must be a positive integer' };
    }
    const normalized = trimmed.replace(/^0+/, '');
    const num = Number(normalized);
    if (!Number.isSafeInteger(num) || num <= 0) {
      return { provided: true, valid: false, error: 'timeline anchor exceeds safe positive integer range' };
    }
    return { provided: true, valid: true, value: String(num) };
  }
  return { provided: true, valid: false, error: 'timeline anchor must be a positive integer' };
}

export function parseSafeJson(
  rawText,
  { maxDepth = CLAUDE_MEM_MAX_JSON_DEPTH, maxIntDigits = CLAUDE_MEM_MAX_INT_DIGITS } = {},
) {
  if (typeof rawText !== 'string') {
    return { ok: false, error: 'Malformed JSON payload' };
  }
  if (!rawText.trim()) {
    return { ok: false, error: 'Empty JSON response' };
  }

  let depth = 0;
  let inString = false;
  let escaped = false;
  let inNumber = false;
  let seenDec = false;
  let digits = 0;

  for (let i = 0; i < rawText.length; i += 1) {
    const ch = rawText[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      inNumber = false;
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      if (!inNumber) {
        inNumber = true;
        seenDec = false;
        digits = 1;
      } else if (!seenDec && ++digits > maxIntDigits) {
        return { ok: false, error: `JSON integer exceeded ${maxIntDigits} digit limit` };
      }
      continue;
    }
    if (inNumber && (ch === '.' || ch === 'e' || ch === 'E')) {
      seenDec = true;
      continue;
    }
    inNumber = false;
    if (ch === '{' || ch === '[') {
      if (++depth > maxDepth) {
        return { ok: false, error: `JSON exceeded max depth (${maxDepth})` };
      }
    } else if (ch === '}' || ch === ']') {
      depth = Math.max(0, depth - 1);
    }
  }

  try {
    return { ok: true, value: JSON.parse(rawText) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function parseContentLengthHeader(rawLen, maxBytes = CLAUDE_MEM_MAX_RESPONSE_BYTES) {
  if (rawLen === undefined || rawLen === null) {
    return { valid: true, value: null, securityError: false };
  }
  const values = Array.isArray(rawLen) ? rawLen : [rawLen];
  if (values.length === 0) {
    return { valid: true, value: null, securityError: false };
  }

  let normalizedValue = null;
  for (const part of values) {
    if (typeof part !== 'string') {
      return { valid: false, value: null, securityError: true, error: 'Invalid Content-Length header' };
    }
    const trimmed = part.trim();
    if (!/^\d+$/.test(trimmed)) {
      return { valid: false, value: null, securityError: true, error: 'Invalid Content-Length header' };
    }
    const normalized = trimmed.replace(/^0+/, '') || '0';
    if (normalized.length > 20) {
      return { valid: false, value: null, securityError: true, error: 'Content-Length exceeds 20-digit limit' };
    }
    if (normalizedValue !== null && normalized !== normalizedValue) {
      return { valid: false, value: null, securityError: true, error: 'Conflicting Content-Length headers' };
    }
    normalizedValue = normalized;
  }

  const parsedBig = BigInt(normalizedValue);
  if (parsedBig > BigInt(maxBytes)) {
    return {
      valid: false,
      value: null,
      securityError: true,
      error: `Response Content-Length exceeds ${maxBytes} byte cap`,
    };
  }
  return { valid: true, value: Number(parsedBig), securityError: false };
}

function buildSafeHeaders({ includeAuth, token, hasBody }) {
  const headers = {
    'User-Agent': CLAUDE_MEM_USER_AGENT,
    Accept: 'application/json',
  };
  if (hasBody) {
    headers['Content-Type'] = 'application/json';
  }
  if (includeAuth && token) {
    headers['X-Claude-Mem-Token'] = token;
    headers.Authorization = `Bearer ${token}`;
  }
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (FORBIDDEN_REQUEST_HEADERS.has(lower) || lower.startsWith('sec-fetch-')) {
      delete headers[key];
    }
  }
  return headers;
}

export function claudeMemConfigFromEnv(env = process.env) {
  const enabled = envFlagEnabled(env.CLAUDE_MEM_ENABLED);
  const workerUrl = typeof env.CLAUDE_MEM_URL === 'string' && env.CLAUDE_MEM_URL.trim()
    ? env.CLAUDE_MEM_URL.trim()
    : CLAUDE_MEM_DEFAULT_WORKER_URL;
  const project = env.CLAUDE_MEM_PROJECT;
  const token = env.CLAUDE_MEM_TOKEN;
  const allowSave = envFlagEnabled(env.CLAUDE_MEM_ALLOW_SAVE);
  const allowRemote = envFlagEnabled(env.CLAUDE_MEM_ALLOW_REMOTE);
  const timeoutRaw = env.CLAUDE_MEM_TIMEOUT_MS ? Number(env.CLAUDE_MEM_TIMEOUT_MS) : undefined;
  const timeoutMs = timeoutRaw && Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : undefined;
  return {
    enabled,
    workerUrl,
    ...(project !== undefined ? { project } : {}),
    ...(token !== undefined ? { token } : {}),
    allowSave,
    allowRemote,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    env,
  };
}

export function readClaudeMemConfigFile(filePath = join(homedir(), '.gemini', 'config', 'agy-capsule', 'claude-mem.json')) {
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!isRecord(raw)) return { enabled: false, allowSave: false, allowRemote: false };
    return {
      enabled: raw.enabled === true,
      allowSave: raw.allowSave === true,
      allowRemote: raw.allowRemote === true,
      ...(typeof raw.workerUrl === 'string' ? { workerUrl: raw.workerUrl } : {}),
      ...(typeof raw.project === 'string' ? { project: raw.project } : {}),
      ...(typeof raw.token === 'string' ? { token: raw.token } : {}),
      ...(typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0
        ? { timeoutMs: raw.timeoutMs }
        : {}),
    };
  } catch {
    return { enabled: false, allowSave: false, allowRemote: false };
  }
}

const CLIENT_INTERNAL = new WeakMap();

export class ClaudeMemClient {
  constructor(configOrGetter = {}) {
    CLIENT_INTERNAL.set(this, { configOrGetter });
  }

  #getRawConfig() {
    const raw = CLIENT_INTERNAL.get(this)?.configOrGetter;
    const resolved = typeof raw === 'function' ? raw() : raw;
    return isRecord(resolved) ? resolved : {};
  }

  #summary() {
    const cfg = this.#getRawConfig();
    const liveEnv = cfg.env ?? process.env;
    const hasToken = Boolean(
      typeof cfg.getToken === 'function'
        ? cfg.getToken()
        : cfg.token !== undefined
          ? cfg.token
          : liveEnv?.CLAUDE_MEM_TOKEN,
    );
    return {
      enabled: cfg.enabled === true,
      allowSave: cfg.allowSave === true,
      allowRemote: cfg.allowRemote === true,
      workerUrl: cfg.workerUrl ?? cfg.baseUrl ?? CLAUDE_MEM_DEFAULT_WORKER_URL,
      ...(cfg.project !== undefined ? { project: cfg.project } : {}),
      ...(hasToken ? { token: '[REDACTED]' } : {}),
    };
  }

  get config() {
    return this.#summary();
  }

  get enabled() {
    return this.#getRawConfig().enabled === true;
  }

  get allowSave() {
    return this.#getRawConfig().allowSave === true;
  }

  toJSON() {
    return this.#summary();
  }

  [INSPECT_CUSTOM]() {
    return `ClaudeMemClient ${inspect(this.#summary())}`;
  }

  #resolveLiveToken(cfg) {
    const liveEnv = cfg.env ?? process.env;
    const raw =
      typeof cfg.getToken === 'function'
        ? cfg.getToken()
        : cfg.token !== undefined
          ? cfg.token
          : liveEnv?.CLAUDE_MEM_TOKEN;
    return validateOptionalToken(raw);
  }

  #resolveLiveBaseUrl(cfg, hasToken) {
    const rawUrl = cfg.workerUrl ?? cfg.baseUrl ?? CLAUDE_MEM_DEFAULT_WORKER_URL;
    return validateWorkerUrl(rawUrl, cfg.allowRemote === true, hasToken);
  }

  #resolveLiveProject(cfg, requestedProject) {
    const liveEnv = cfg.env ?? process.env;
    return resolveEffectiveProject(requestedProject, cfg.project, liveEnv?.CLAUDE_MEM_PROJECT);
  }

  #maxResponseBytes(cfg) {
    const configured = cfg.maxResponseBytes ?? CLAUDE_MEM_MAX_RESPONSE_BYTES;
    if (!Number.isFinite(configured) || configured <= 0) return CLAUDE_MEM_MAX_RESPONSE_BYTES;
    return Math.min(Math.floor(configured), CLAUDE_MEM_MAX_RESPONSE_BYTES);
  }

  #timeoutMs(cfg) {
    const configured = cfg.timeoutMs ?? CLAUDE_MEM_DEFAULT_TIMEOUT_MS;
    return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : CLAUDE_MEM_DEFAULT_TIMEOUT_MS;
  }

  async #requestJson(method, pathAndQuery, { includeAuth, body } = {}) {
    const cfg = this.#getRawConfig();
    if (cfg.enabled !== true) {
      return {
        ok: false,
        offline: false,
        disabled: true,
        refused: true,
        error: 'claude-mem integration is disabled by default',
      };
    }

    let token;
    let baseUrl;
    try {
      token = this.#resolveLiveToken(cfg);
      baseUrl = this.#resolveLiveBaseUrl(cfg, Boolean(token));
    } catch (err) {
      return {
        ok: false,
        offline: false,
        refused: true,
        securityError: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    let urlObj;
    try {
      urlObj = new URL(`${baseUrl}${pathAndQuery}`);
    } catch (err) {
      return {
        ok: false,
        offline: false,
        refused: true,
        securityError: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const bodyText = body !== undefined ? JSON.stringify(body) : undefined;
    const headers = buildSafeHeaders({ includeAuth: Boolean(includeAuth), token, hasBody: bodyText !== undefined });
    if (bodyText !== undefined && !cfg.fetch) {
      headers['Content-Length'] = String(Buffer.byteLength(bodyText, 'utf8'));
    }

    const maxBytes = this.#maxResponseBytes(cfg);
    const timeoutMs = this.#timeoutMs(cfg);

    if (typeof cfg.fetch === 'function') {
      return this.#requestViaCustomFetch(cfg.fetch, urlObj, method, headers, bodyText, maxBytes, timeoutMs);
    }
    return this.#requestViaNodeHttp(urlObj, method, headers, bodyText, maxBytes, timeoutMs);
  }

  async #requestViaCustomFetch(fetchFn, urlObj, method, headers, bodyText, maxBytes, timeoutMs) {
    let response;
    try {
      response = await fetchFn(urlObj.toString(), {
        method,
        headers,
        ...(bodyText !== undefined ? { body: bodyText } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      return {
        ok: false,
        offline: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const status = response.status ?? 0;
    if (status >= 300 && status < 400) {
      await response.body?.cancel?.().catch(() => undefined);
      return {
        ok: false,
        offline: false,
        status,
        refused: true,
        securityError: true,
        error: `HTTP redirect (${status}) refused`,
      };
    }

    const cl = parseContentLengthHeader(response.headers?.get?.('content-length'), maxBytes);
    if (!cl.valid) {
      await response.body?.cancel?.().catch(() => undefined);
      return {
        ok: false,
        offline: false,
        status,
        refused: true,
        securityError: true,
        error: cl.error,
      };
    }
    const expectedLength = cl.value;

    let rawBody = '';
    let totalBytes = 0;
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks = [];
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunkBuf = Buffer.from(value);
          totalBytes += chunkBuf.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => undefined);
            return {
              ok: false,
              offline: false,
              status,
              refused: true,
              securityError: true,
              error: `Response exceeded ${maxBytes} byte cap`,
            };
          }
          chunks.push(chunkBuf);
        }
      } catch {
        await reader.cancel().catch(() => undefined);
        return {
          ok: false,
          offline: false,
          status,
          refused: true,
          securityError: true,
          error: 'Response stream interrupted',
        };
      } finally {
        reader.releaseLock();
      }
      if (expectedLength !== null && totalBytes !== expectedLength) {
        return {
          ok: false,
          offline: false,
          status,
          refused: true,
          securityError: true,
          error: `Incomplete response body (${totalBytes} of ${expectedLength} bytes)`,
        };
      }
      rawBody = Buffer.concat(chunks).toString('utf8');
    } else {
      rawBody = await response.text();
      totalBytes = Buffer.byteLength(rawBody, 'utf8');
      if (totalBytes > maxBytes) {
        return {
          ok: false,
          offline: false,
          status,
          refused: true,
          securityError: true,
          error: `Response exceeded ${maxBytes} byte cap`,
        };
      }
      if (expectedLength !== null && totalBytes !== expectedLength) {
        return {
          ok: false,
          offline: false,
          status,
          refused: true,
          securityError: true,
          error: `Incomplete response body (${totalBytes} of ${expectedLength} bytes)`,
        };
      }
    }

    if (status < 200 || status >= 300) {
      return { ok: false, offline: false, status, error: `HTTP ${status}` };
    }

    const parsed = parseSafeJson(rawBody);
    if (!parsed.ok) {
      return {
        ok: false,
        offline: false,
        status,
        refused: true,
        securityError: true,
        error: `Invalid JSON response: ${parsed.error}`,
      };
    }

    return { ok: true, offline: false, status, data: parsed.value };
  }

  #requestViaNodeHttp(urlObj, method, headers, bodyText, maxBytes, timeoutMs) {
    const transport = urlObj.protocol === 'https:' ? https : http;

    return new Promise((resolvePromise) => {
      let settled = false;
      let receivedStatus = 0;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        resolvePromise(result);
      };

      const req = transport.request(
        {
          protocol: urlObj.protocol,
          hostname: urlObj.hostname,
          port: urlObj.port || undefined,
          path: `${urlObj.pathname}${urlObj.search}`,
          method,
          headers,
          agent: false,
          timeout: timeoutMs,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          receivedStatus = status;

          if (status >= 300 && status < 400) {
            res.destroy();
            finish({
              ok: false,
              offline: false,
              status,
              refused: true,
              securityError: true,
              error: `HTTP redirect (${status}) refused`,
            });
            return;
          }

          const cl = parseContentLengthHeader(res.headers['content-length'], maxBytes);
          if (!cl.valid) {
            req.destroy();
            finish({
              ok: false,
              offline: false,
              status,
              refused: true,
              securityError: true,
              error: cl.error,
            });
            return;
          }
          const expectedLength = cl.value;

          const chunks = [];
          let totalBytes = 0;
          let ended = false;

          res.on('data', (chunk) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.length;
            if (totalBytes > maxBytes) {
              req.destroy();
              finish({
                ok: false,
                offline: false,
                status,
                refused: true,
                securityError: true,
                error: `Response exceeded ${maxBytes} byte cap`,
              });
              return;
            }
            chunks.push(buf);
          });

          res.on('error', (err) => {
            finish({
              ok: false,
              offline: false,
              status,
              refused: true,
              securityError: true,
              error: err instanceof Error ? err.message : String(err),
            });
          });

          res.on('aborted', () => {
            finish({
              ok: false,
              offline: false,
              status,
              refused: true,
              securityError: true,
              error: 'Response stream aborted',
            });
          });

          res.on('close', () => {
            if (!ended || !res.complete) {
              finish({
                ok: false,
                offline: false,
                status,
                refused: true,
                securityError: true,
                error: 'Response stream closed before completion',
              });
            }
          });

          res.on('end', () => {
            ended = true;
            if (!res.complete) {
              finish({
                ok: false,
                offline: false,
                status,
                refused: true,
                securityError: true,
                error: 'Incomplete response stream',
              });
              return;
            }
            if (expectedLength !== null && totalBytes !== expectedLength) {
              finish({
                ok: false,
                offline: false,
                status,
                refused: true,
                securityError: true,
                error: `Incomplete response body (${totalBytes} of ${expectedLength} bytes)`,
              });
              return;
            }

            const rawBody = Buffer.concat(chunks).toString('utf8');
            if (status < 200 || status >= 300) {
              finish({ ok: false, offline: false, status, error: `HTTP ${status}` });
              return;
            }

            const parsed = parseSafeJson(rawBody);
            if (!parsed.ok) {
              finish({
                ok: false,
                offline: false,
                status,
                refused: true,
                securityError: true,
                error: `Invalid JSON response: ${parsed.error}`,
              });
              return;
            }

            finish({ ok: true, offline: false, status, data: parsed.value });
          });
        },
      );

      req.on('timeout', () => {
        req.destroy(new Error('Request timeout'));
      });

      req.on('error', (err) => {
        if (receivedStatus > 0) {
          finish({
            ok: false,
            offline: false,
            status: receivedStatus,
            refused: true,
            securityError: true,
            error: err instanceof Error ? err.message : String(err),
          });
          return;
        }
        finish({
          ok: false,
          offline: true,
          error: err instanceof Error ? err.message : String(err),
        });
      });

      if (bodyText !== undefined) {
        req.write(bodyText);
      }
      req.end();
    });
  }

  async health() {
    // GET /api/health MUST send zero auth headers even when a token is configured.
    const res = await this.#requestJson('GET', '/api/health', { includeAuth: false });
    if (!res.ok) return res;
    if (!isRecord(res.data) || isPayloadRefusal(res.data)) {
      return {
        ok: false,
        offline: false,
        status: res.status,
        refused: true,
        error: 'Worker health endpoint returned refusal or non-object JSON payload',
        data: res.data,
      };
    }
    return res;
  }

  async search(params = {}) {
    const cfg = this.#getRawConfig();
    if (cfg.enabled !== true) {
      return {
        ok: false,
        offline: false,
        disabled: true,
        refused: true,
        error: 'claude-mem integration is disabled by default',
      };
    }

    let project;
    try {
      project = this.#resolveLiveProject(cfg, params.project);
    } catch (err) {
      return {
        ok: false,
        offline: false,
        refused: true,
        securityError: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const trimmed = typeof params.query === 'string' ? params.query.trim() : '';
    if (!trimmed) {
      return {
        ok: true,
        offline: false,
        skipped: true,
        data: { observations: [], sessions: [], prompts: [], results: [], totalResults: 0, usedSemantic: false },
      };
    }

    const qs = new URLSearchParams();
    qs.set('format', 'json');
    qs.set('project', project);
    qs.set('query', trimmed);
    if (params.obsType) qs.set('obs_type', params.obsType);
    const kind = params.kind ?? params.resultType;
    if (kind) qs.set('type', kind);
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    if (params.offset !== undefined) qs.set('offset', String(params.offset));

    const res = await this.#requestJson('GET', `/api/search?${qs.toString()}`, { includeAuth: true });
    if (!res.ok) return res;

    if (isPayloadRefusal(res.data) || (!Array.isArray(res.data) && !isRecord(res.data))) {
      return {
        ok: false,
        offline: false,
        status: res.status,
        refused: true,
        error: 'Search returned refusal or malformed JSON payload',
      };
    }

    return {
      ok: true,
      offline: false,
      status: res.status,
      data: normalizeSearchData(res.data, project, false),
    };
  }

  async semanticContext(params = {}) {
    const cfg = this.#getRawConfig();
    if (cfg.enabled !== true) {
      return {
        ok: false,
        offline: false,
        disabled: true,
        refused: true,
        error: 'claude-mem integration is disabled by default',
      };
    }

    let project;
    try {
      project = this.#resolveLiveProject(cfg, params.project);
    } catch (err) {
      return {
        ok: false,
        offline: false,
        refused: true,
        securityError: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const trimmed = typeof params.query === 'string' ? params.query.trim() : '';
    if (!trimmed) {
      return {
        ok: true,
        offline: false,
        skipped: true,
        data: {
          context: '',
          count: 0,
          observations: [],
          sessions: [],
          prompts: [],
          results: [],
          totalResults: 0,
          usedSemantic: false,
          fallback: false,
        },
      };
    }

    if ([...trimmed].length < CLAUDE_MEM_SEMANTIC_MIN_CHARS) {
      const fallbackRes = await this.search({ query: trimmed, project, limit: params.limit });
      if (!fallbackRes.ok) return fallbackRes;
      return {
        ...fallbackRes,
        data: {
          ...fallbackRes.data,
          fallback: true,
          fallbackReason: 'query_too_short',
          disclosure: 'Fell back to lexical /api/search?format=json because query is shorter than 20 Unicode code points.',
        },
      };
    }

    const body = { q: trimmed, project };
    if (params.limit !== undefined) body.limit = params.limit;

    const res = await this.#requestJson('POST', '/api/context/semantic', { includeAuth: true, body });
    if (!res.ok) {
      // NEVER fall back on security refusals (302, >1 MiB, URL/header/JSON validation errors, stream truncation).
      if (res.securityError || res.refused) {
        return res;
      }
      const fallbackRes = await this.search({ query: trimmed, project, limit: params.limit });
      if (!fallbackRes.ok) return fallbackRes;
      return {
        ...fallbackRes,
        data: {
          ...fallbackRes.data,
          fallback: true,
          fallbackReason: 'semantic_unavailable',
          disclosure: `Fell back to lexical /api/search?format=json after semantic context failure (${res.error ?? 'error'}).`,
        },
      };
    }

    if (isPayloadRefusal(res.data) || !isRecord(res.data)) {
      const fallbackRes = await this.search({ query: trimmed, project, limit: params.limit });
      if (!fallbackRes.ok) return fallbackRes;
      return {
        ...fallbackRes,
        data: {
          ...fallbackRes.data,
          fallback: true,
          fallbackReason: 'semantic_refused',
          disclosure: 'Fell back to lexical /api/search?format=json after semantic context returned a non-security error.',
        },
      };
    }

    return {
      ok: true,
      offline: false,
      status: res.status,
      data: normalizeSearchData(res.data, project, true, { fallback: false }),
    };
  }

  async timeline(params = {}) {
    const cfg = this.#getRawConfig();
    if (cfg.enabled !== true) {
      return {
        ok: false,
        offline: false,
        disabled: true,
        refused: true,
        error: 'claude-mem integration is disabled by default',
      };
    }

    let project;
    try {
      project = this.#resolveLiveProject(cfg, params.project);
    } catch (err) {
      return {
        ok: false,
        offline: false,
        refused: true,
        securityError: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const anchorInfo = parseTimelineAnchor(params.anchor);
    if (anchorInfo.provided && !anchorInfo.valid) {
      return {
        ok: false,
        offline: false,
        refused: true,
        error: anchorInfo.error,
      };
    }
    const hasAnchor = anchorInfo.provided && anchorInfo.valid;
    const hasQuery = typeof params.query === 'string' && params.query.trim() !== '';
    if (hasAnchor === hasQuery) {
      return {
        ok: false,
        offline: false,
        refused: true,
        error: 'timeline requires exactly one of anchor or query (anchor XOR query)',
      };
    }

    const qs = new URLSearchParams();
    qs.set('project', project);
    if (hasAnchor) qs.set('anchor', anchorInfo.value);
    if (hasQuery) qs.set('query', params.query.trim());
    if (params.depthBefore !== undefined) qs.set('depth_before', String(params.depthBefore));
    if (params.depthAfter !== undefined) qs.set('depth_after', String(params.depthAfter));

    const res = await this.#requestJson('GET', `/api/timeline?${qs.toString()}`, { includeAuth: true });
    if (!res.ok) return res;

    if (
      isPayloadRefusal(res.data) ||
      (!Array.isArray(res.data) && !isRecord(res.data) && typeof res.data !== 'string')
    ) {
      return {
        ok: false,
        offline: false,
        status: res.status,
        refused: true,
        error: 'Timeline request returned refusal or malformed payload',
      };
    }

    return {
      ok: true,
      offline: false,
      status: res.status,
      data: extractTimelineObservationIds(res.data, project),
    };
  }

  async getObservationsBatch(params = {}) {
    const cfg = this.#getRawConfig();
    if (cfg.enabled !== true) {
      return {
        ok: false,
        offline: false,
        disabled: true,
        refused: true,
        error: 'claude-mem integration is disabled by default',
      };
    }

    let project;
    try {
      project = this.#resolveLiveProject(cfg, params.project);
    } catch (err) {
      return {
        ok: false,
        offline: false,
        refused: true,
        securityError: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (!Array.isArray(params.ids) || params.ids.length === 0) {
      return { ok: true, offline: false, data: { observations: [], returnedIds: [] } };
    }

    const res = await this.#requestJson('POST', '/api/observations/batch', {
      includeAuth: true,
      body: { ids: params.ids, project, countAccess: false },
    });
    if (!res.ok) return res;

    if (isPayloadRefusal(res.data) || (!Array.isArray(res.data) && !isRecord(res.data))) {
      return {
        ok: false,
        offline: false,
        status: res.status,
        refused: true,
        error: 'Observations batch returned refusal or malformed payload',
      };
    }

    const rawList = Array.isArray(res.data)
      ? res.data
      : Array.isArray(res.data.observations)
        ? res.data.observations
        : [];
    const observations = filterRowsByProject(rawList, project).map(normalizeRecord);
    const requestedSet = new Set(params.ids.map(String));
    const returnedIds = [];
    for (const row of observations) {
      if (row.id !== undefined && row.id !== null && requestedSet.has(String(row.id))) {
        returnedIds.push(row.id);
      }
    }

    return {
      ok: true,
      offline: false,
      status: res.status,
      data: { observations, returnedIds },
    };
  }

  async recall(params = {}) {
    const cfg = this.#getRawConfig();
    if (cfg.enabled !== true) {
      return {
        ok: false,
        offline: false,
        disabled: true,
        refused: true,
        usedSemantic: false,
        search: { observations: [], sessions: [], prompts: [], results: [], totalResults: 0, usedSemantic: false },
        observationIds: [],
        observations: [],
        error: 'claude-mem integration is disabled by default',
      };
    }

    const step1 = await this.semanticContext({ query: params.query, project: params.project, limit: params.limit });
    if (!step1.ok || !step1.data) {
      return {
        ok: false,
        offline: Boolean(step1.offline),
        ...(step1.refused ? { refused: true } : {}),
        ...(step1.securityError ? { securityError: true } : {}),
        usedSemantic: false,
        search: { observations: [], sessions: [], prompts: [], results: [], totalResults: 0, usedSemantic: false },
        observationIds: [],
        observations: [],
        error: step1.error,
      };
    }

    const searchData = step1.data;
    const firstValidId = searchData.observations
      .map((o) => o.id)
      .find((id) => parseTimelineAnchor(id).valid);
    const trimmed = typeof params.query === 'string' ? params.query.trim() : '';
    let observationIds = [];

    if (firstValidId !== undefined) {
      const step2 = await this.timeline({
        anchor: firstValidId,
        project: params.project,
        depthBefore: params.depthBefore,
        depthAfter: params.depthAfter,
      });
      if (step2.ok && step2.data) {
        observationIds = step2.data.observationIds;
      }
    } else if (trimmed) {
      const step2 = await this.timeline({
        query: trimmed,
        project: params.project,
        depthBefore: params.depthBefore,
        depthAfter: params.depthAfter,
      });
      if (step2.ok && step2.data) {
        observationIds = step2.data.observationIds;
      }
    }

    for (const o of searchData.observations) {
      if (o.id !== undefined && !observationIds.includes(o.id)) {
        observationIds.push(o.id);
      }
    }

    let observations = searchData.observations;
    if (observationIds.length > 0) {
      const step3 = await this.getObservationsBatch({ ids: observationIds, project: params.project });
      if (step3.ok && step3.data) {
        observations = step3.data.observations;
      }
    }

    return {
      ok: true,
      offline: false,
      usedSemantic: Boolean(searchData.usedSemantic),
      fallback: Boolean(searchData.fallback),
      ...(searchData.fallbackReason ? { fallbackReason: searchData.fallbackReason } : {}),
      ...(searchData.disclosure ? { disclosure: searchData.disclosure } : {}),
      ...(searchData.context !== undefined ? { context: searchData.context } : {}),
      ...(searchData.count !== undefined ? { count: searchData.count } : {}),
      search: searchData,
      observationIds,
      observations,
    };
  }

  async saveMemory(params = {}) {
    const cfg = this.#getRawConfig();
    if (cfg.enabled !== true) {
      return {
        ok: false,
        offline: false,
        disabled: true,
        saved: false,
        refused: true,
        error: 'claude-mem integration is disabled by default',
      };
    }

    if (cfg.allowSave !== true) {
      return {
        ok: false,
        offline: false,
        saved: false,
        refused: true,
        error: 'Memory save is disabled by default (allowSave=false)',
      };
    }

    let project;
    try {
      project = this.#resolveLiveProject(cfg, params.project);
    } catch (err) {
      return {
        ok: false,
        offline: false,
        saved: false,
        refused: true,
        securityError: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const scrubOpts = params._scrubOptions ?? {};
    const textRedacted = tryRedactString(params.text ?? '', scrubOpts);
    if (textRedacted.failed) {
      return {
        ok: false,
        offline: false,
        saved: false,
        truncated: textRedacted.truncated,
        passExhausted: textRedacted.passExhausted,
        refused: true,
        error: 'Refused save: private-tag scrubbing failed closed',
      };
    }

    const cleanText = textRedacted.text.trim();
    if (!cleanText) {
      return {
        ok: false,
        offline: false,
        saved: false,
        refused: true,
        error: 'Refused save: text is empty after redaction',
      };
    }

    const body = {
      text: cleanText,
      project,
    };
    if (params.title !== undefined) {
      const titleRedacted = tryRedactString(params.title, scrubOpts);
      if (titleRedacted.failed) {
        return {
          ok: false,
          offline: false,
          saved: false,
          truncated: titleRedacted.truncated,
          passExhausted: titleRedacted.passExhausted,
          refused: true,
          error: 'Refused save: title private-tag scrubbing failed closed',
        };
      }
      body.title = titleRedacted.text.trim();
    }
    if (params.type !== undefined) {
      body.type = params.type;
    }
    if (params.metadata !== undefined) {
      const metaRedacted = tryRedactSecrets(params.metadata, scrubOpts);
      if (metaRedacted.failed) {
        return {
          ok: false,
          offline: false,
          saved: false,
          truncated: metaRedacted.truncated,
          passExhausted: metaRedacted.passExhausted,
          refused: true,
          error: 'Refused save: metadata private-tag scrubbing failed closed',
        };
      }
      body.metadata = metaRedacted.value;
    }

    const res = await this.#requestJson('POST', '/api/memory/save', { includeAuth: true, body });
    if (!res.ok) {
      return { ...res, saved: false };
    }

    if (!isRecord(res.data) || isPayloadRefusal(res.data) || res.data.saved === false) {
      return {
        ok: false,
        offline: false,
        status: res.status,
        saved: false,
        refused: true,
        error: 'Worker refused memory save',
        data: res.data,
      };
    }

    return { ...res, saved: true };
  }
}

export function createClaudeMemClient(configOrGetter = {}) {
  return new ClaudeMemClient(configOrGetter);
}

export function createClaudeMemSidecarBridge({ getConfig, env = process.env, configPath } = {}) {
  const resolveConfig = () => {
    if (typeof getConfig === 'function') return getConfig();
    const fileCfg = configPath !== undefined ? readClaudeMemConfigFile(configPath) : readClaudeMemConfigFile();
    const envCfg = claudeMemConfigFromEnv(env);
    return {
      ...fileCfg,
      ...envCfg,
      enabled: env.CLAUDE_MEM_ENABLED !== undefined ? envCfg.enabled : fileCfg.enabled === true,
      allowSave: env.CLAUDE_MEM_ALLOW_SAVE !== undefined ? envCfg.allowSave : fileCfg.allowSave === true,
      allowRemote: env.CLAUDE_MEM_ALLOW_REMOTE !== undefined ? envCfg.allowRemote : fileCfg.allowRemote === true,
      workerUrl: env.CLAUDE_MEM_URL?.trim() || fileCfg.workerUrl || CLAUDE_MEM_DEFAULT_WORKER_URL,
      ...(fileCfg.project !== undefined
        ? { project: fileCfg.project }
        : env.CLAUDE_MEM_PROJECT !== undefined
          ? { project: env.CLAUDE_MEM_PROJECT }
          : {}),
      ...(env.CLAUDE_MEM_TOKEN !== undefined
        ? { token: env.CLAUDE_MEM_TOKEN }
        : fileCfg.token !== undefined
          ? { token: fileCfg.token }
          : {}),
      env,
    };
  };

  const client = createClaudeMemClient(resolveConfig);

  async function handleAction(data = {}) {
    const action = typeof data?.action === 'string' ? data.action : 'health';
    if (action === 'mcpPresets') {
      return { ok: true, presets: buildClaudeMemMcpConfig({ project: data?.project }) };
    }
    if (!client.enabled) {
      return {
        ok: false,
        offline: false,
        disabled: true,
        refused: true,
        error: 'claude-mem integration is disabled by default',
      };
    }
    switch (action) {
      case 'health':
        return client.health();
      case 'search':
        return client.search(data);
      case 'semantic':
        return client.semanticContext(data);
      case 'timeline':
        return client.timeline(data);
      case 'batch':
        return client.getObservationsBatch(data);
      case 'recall':
        return client.recall(data);
      case 'save':
        return client.saveMemory(data);
      default:
        return { ok: false, offline: false, refused: true, error: `Unknown claude-mem action: ${action}` };
    }
  }

  return { client, handleAction };
}
