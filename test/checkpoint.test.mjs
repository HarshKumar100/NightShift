// Checkpointing is what makes the crew safe to kill at 3am. These tests cover
// the state shape, the derived counters, the resume rules and the atomic
// save/load round trip.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CHECKPOINT_FILE,
  CheckpointError,
  isDone,
  loadCheckpoint,
  newRunState,
  recordIssue,
  saveCheckpoint,
  summarize,
} from '../src/checkpoint.mjs';

function fakeConfig() {
  return {
    budgets: { maxFixesPerRun: 3, maxMinutesPerRun: 20, maxFilesPerFix: 1 },
    summary: () => ({ demo: true, filters: { severityFloor: 'MINOR' } }),
  };
}

function freshState() {
  return newRunState({ runId: 'run-test', runDir: 'ignored', config: fakeConfig() });
}

test('newRunState carries the budget and an empty issue map', () => {
  const state = freshState();
  assert.equal(state.runId, 'run-test');
  assert.equal(state.status, 'running');
  assert.equal(state.budget.maxFixesPerRun, 3);
  assert.deepEqual(state.issues, {});
  assert.deepEqual(state.order, []);
  assert.equal(state.counters.fixed, 0);
});

test('recordIssue creates an entry, tracks order and derives counters', () => {
  const state = freshState();
  recordIssue(state, { key: 'A', status: 'fixed', attempted: true });
  recordIssue(state, { key: 'B', status: 'failed', attempted: true });
  recordIssue(state, { key: 'C', status: 'skipped', retryable: false });

  assert.deepEqual(state.order, ['A', 'B', 'C']);
  assert.equal(state.issues.A.attempts, 1);
  assert.equal(state.counters.fixed, 1);
  assert.equal(state.counters.failed, 1);
  assert.equal(state.counters.skipped, 1);
  assert.equal(state.counters.attempted, 2);
});

test('recordIssue increments attempts when the same issue is seen again', () => {
  const state = freshState();
  recordIssue(state, { key: 'A', status: 'skipped', retryable: true });
  recordIssue(state, { key: 'A', status: 'fixed', attempted: true });
  assert.equal(state.issues.A.attempts, 2);
  assert.equal(state.issues.A.status, 'fixed');
  assert.equal(state.counters.fixed, 1);
  assert.equal(state.counters.skipped, 0);
});

test('isDone treats terminal statuses as done and retryable skips as not done', () => {
  assert.equal(isDone(null), false);
  assert.equal(isDone(undefined), false);
  assert.equal(isDone({ status: 'pending' }), false);
  assert.equal(isDone({ status: 'fixed' }), true);
  assert.equal(isDone({ status: 'failed' }), true);
  assert.equal(isDone({ status: 'blocked' }), true);
  assert.equal(isDone({ status: 'skipped', retryable: false }), true);
  assert.equal(isDone({ status: 'skipped', retryable: true }), false);
});

test('saveCheckpoint then loadCheckpoint round-trips through a real file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightcrew-checkpoint-'));
  try {
    const state = freshState();
    recordIssue(state, { key: 'A', status: 'fixed', attempted: true });
    saveCheckpoint(dir, state);

    assert.ok(fs.existsSync(path.join(dir, CHECKPOINT_FILE)));
    const loaded = loadCheckpoint(dir);
    assert.equal(loaded.runId, 'run-test');
    assert.equal(loaded.issues.A.status, 'fixed');
    assert.equal(loaded.counters.fixed, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadCheckpoint fails loudly when there is no checkpoint', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightcrew-checkpoint-empty-'));
  try {
    assert.throws(() => loadCheckpoint(dir), CheckpointError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadCheckpoint refuses a checkpoint from an unknown schema version', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightcrew-checkpoint-bad-'));
  try {
    fs.writeFileSync(path.join(dir, CHECKPOINT_FILE), JSON.stringify({ schemaVersion: 99, runId: 'x', issues: {} }));
    assert.throws(() => loadCheckpoint(dir), CheckpointError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('summarize splits issues into fixed, not-fixed and skipped', () => {
  const state = freshState();
  recordIssue(state, { key: 'A', status: 'fixed', attempted: true });
  recordIssue(state, { key: 'B', status: 'failed', attempted: true });
  recordIssue(state, { key: 'C', status: 'skipped', retryable: false });

  const summary = summarize(state);
  assert.equal(summary.fixed.length, 1);
  assert.equal(summary.notFixed.length, 1);
  assert.equal(summary.skipped.length, 1);
});
