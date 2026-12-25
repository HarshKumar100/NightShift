// Checkpointing. One JSON file per run, rewritten atomically after every issue,
// so a killed process resumes instead of restarting. No database.

import fs from 'node:fs';
import path from 'node:path';

export const CHECKPOINT_FILE = 'checkpoint.json';
export const CHECKPOINT_SCHEMA_VERSION = 1;

/** fixed / failed / blocked are terminal: the crew never retries them in a run. */
export const TERMINAL_STATUSES = Object.freeze(['fixed', 'failed', 'blocked']);
export const ISSUE_STATUSES = Object.freeze(['pending', ...TERMINAL_STATUSES, 'skipped']);

export class CheckpointError extends Error {
  constructor(message, details = []) {
    super(message);
    this.name = 'CheckpointError';
    this.details = details.filter(Boolean);
  }
}

function nowIso() {
  return new Date().toISOString();
}

/**
 * @param {{runId: string, runDir: string, config: object, resumedFrom?: string|null}} options
 */
export function newRunState(options) {
  const { runId, runDir, config } = options;
  const state = {
    schemaVersion: CHECKPOINT_SCHEMA_VERSION,
    runId,
    runDir,
    resumedFrom: options.resumedFrom ?? null,
    startedAt: nowIso(),
    updatedAt: nowIso(),
    finishedAt: null,
    status: 'running',
    stopReason: null,
    config: typeof config.summary === 'function' ? config.summary() : {},
    budget: {
      maxFixesPerRun: config.budgets.maxFixesPerRun,
      maxMinutesPerRun: config.budgets.maxMinutesPerRun,
      maxFilesPerFix: config.budgets.maxFilesPerFix,
      fixesUsed: 0,
      minutesUsed: 0,
    },
    counters: {
      fetched: 0,
      inScope: 0,
      planned: 0,
      attempted: 0,
      fixed: 0,
      failed: 0,
      blocked: 0,
      skipped: 0,
      reverted: 0,
    },
    issues: {},
    order: [],
    notes: [],
  };
  return state;
}

/** Write the checkpoint with a temp file + rename so a crash cannot corrupt it. */
export function saveCheckpoint(runDir, state) {
  state.updatedAt = nowIso();
  const file = path.join(runDir, CHECKPOINT_FILE);
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(temp, file);
  return file;
}

/**
 * Load a checkpoint from a run directory.
 *
 * @param {string} runDir
 * @returns {object} the run state
 */
export function loadCheckpoint(runDir) {
  const file = path.join(runDir, CHECKPOINT_FILE);
  if (!fs.existsSync(file)) {
    throw new CheckpointError(`No checkpoint at ${file}. Pass --resume with a runs/ directory that has one.`);
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new CheckpointError(`Checkpoint ${file} is not valid JSON: ${error.message}`);
  }

  const problems = [];
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    problems.push('the file does not contain a JSON object');
  } else {
    if (parsed.schemaVersion !== CHECKPOINT_SCHEMA_VERSION) {
      problems.push(`schemaVersion is ${parsed.schemaVersion}, expected ${CHECKPOINT_SCHEMA_VERSION}`);
    }
    if (typeof parsed.runId !== 'string' || parsed.runId === '') problems.push('runId is missing');
    if (parsed.issues === null || typeof parsed.issues !== 'object' || Array.isArray(parsed.issues)) {
      problems.push('issues is missing');
    }
  }
  if (problems.length > 0) {
    throw new CheckpointError(`Checkpoint ${file} is not usable.`, problems);
  }

  parsed.issues = parsed.issues || {};
  parsed.order = Array.isArray(parsed.order) ? parsed.order : [];
  parsed.notes = Array.isArray(parsed.notes) ? parsed.notes : [];
  return parsed;
}

/** Record the outcome of one issue. */
export function recordIssue(state, entry) {
  const existing = state.issues[entry.key] || { attempts: 0 };
  const merged = {
    ...existing,
    ...entry,
    attempts: Number.isFinite(entry.attempts) ? entry.attempts : (existing.attempts || 0) + 1,
    updatedAt: nowIso(),
  };
  state.issues[entry.key] = merged;
  if (!state.order.includes(entry.key)) state.order.push(entry.key);
  state.counters = recomputeCounters(state);
  return merged;
}

export function issueEntry(state, key) {
  return state.issues[key] || null;
}

/** Terminal statuses are done; retryable skips are not. */
export function isDone(entry) {
  if (!entry) return false;
  if (TERMINAL_STATUSES.includes(entry.status)) return true;
  if (entry.status === 'skipped' && entry.retryable === false) return true;
  return false;
}

export function nextAttemptNumber(state, key) {
  const entry = state.issues[key];
  return entry ? (entry.attempts || 0) + 1 : 1;
}

/** Counters are always derived from the issue map, so numbers cannot drift. */
export function recomputeCounters(state) {
  const counters = {
    fetched: state.counters?.fetched ?? 0,
    inScope: state.counters?.inScope ?? 0,
    planned: state.counters?.planned ?? 0,
    attempted: 0,
    fixed: 0,
    failed: 0,
    blocked: 0,
    skipped: 0,
    reverted: state.counters?.reverted ?? 0,
  };
  for (const entry of Object.values(state.issues)) {
    if (entry.status === 'fixed') counters.fixed += 1;
    else if (entry.status === 'failed') counters.failed += 1;
    else if (entry.status === 'blocked') counters.blocked += 1;
    else if (entry.status === 'skipped') counters.skipped += 1;
    if (entry.attempted) counters.attempted += 1;
  }
  return counters;
}

export function summarize(state) {
  const counters = recomputeCounters(state);
  const issues = Object.values(state.issues);
  return {
    runId: state.runId,
    status: state.status,
    stopReason: state.stopReason,
    counters,
    budget: state.budget,
    fixed: issues.filter((entry) => entry.status === 'fixed'),
    notFixed: issues.filter((entry) => entry.status === 'failed' || entry.status === 'blocked'),
    skipped: issues.filter((entry) => entry.status === 'skipped'),
    reverted: counters.reverted,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt,
  };
}
