// Ranking is the one piece of pure logic the whole night depends on, so it is
// tested hardest: ordering, tie-breaks, effort parsing and the promise that it
// never mutates the input it was handed.

import test from 'node:test';
import assert from 'node:assert/strict';

import { rankIssues, parseEffort, UNKNOWN_EFFORT_MINUTES, rankReason } from '../src/rank.mjs';

function issue(overrides) {
  return {
    key: 'K',
    rule: 'javascript:S0000',
    severity: 'MINOR',
    effortMinutes: 5,
    ...overrides,
  };
}

test('parseEffort reads the documented SonarQube effort units', () => {
  assert.equal(parseEffort('1min'), 1);
  assert.equal(parseEffort('5min'), 5);
  assert.equal(parseEffort('1h'), 60);
  assert.equal(parseEffort('2h30min'), 150);
  assert.equal(parseEffort('1d'), 480);
  assert.equal(parseEffort('3d2h15min'), 3 * 480 + 2 * 60 + 15);
});

test('parseEffort falls back to a pessimistic default when effort is missing or unreadable', () => {
  assert.equal(parseEffort(''), UNKNOWN_EFFORT_MINUTES);
  assert.equal(parseEffort(undefined), UNKNOWN_EFFORT_MINUTES);
  assert.equal(parseEffort('whenever'), UNKNOWN_EFFORT_MINUTES);
});

test('rankIssues orders by severity first, then by effort', () => {
  const ranked = rankIssues([
    issue({ key: 'minor-cheap', severity: 'MINOR', effortMinutes: 1 }),
    issue({ key: 'major-expensive', severity: 'MAJOR', effortMinutes: 60 }),
    issue({ key: 'major-cheap', severity: 'MAJOR', effortMinutes: 5 }),
    issue({ key: 'critical', severity: 'CRITICAL', effortMinutes: 600 }),
  ]);
  assert.deepEqual(
    ranked.map((entry) => entry.key),
    ['critical', 'major-cheap', 'major-expensive', 'minor-cheap'],
  );
});

test('rankIssues breaks ties by rule then key, so the order is stable', () => {
  const ranked = rankIssues([
    issue({ key: 'b', rule: 'javascript:S3504', severity: 'MAJOR', effortMinutes: 5 }),
    issue({ key: 'a', rule: 'javascript:S3504', severity: 'MAJOR', effortMinutes: 5 }),
    issue({ key: 'z', rule: 'javascript:S1000', severity: 'MAJOR', effortMinutes: 5 }),
  ]);
  assert.deepEqual(ranked.map((entry) => entry.key), ['z', 'a', 'b']);
});

test('rankIssues honours the limit without changing the order', () => {
  const ranked = rankIssues(
    [
      issue({ key: 'a', severity: 'MINOR', effortMinutes: 1 }),
      issue({ key: 'b', severity: 'MAJOR', effortMinutes: 1 }),
      issue({ key: 'c', severity: 'BLOCKER', effortMinutes: 1 }),
    ],
    { limit: 2 },
  );
  assert.deepEqual(ranked.map((entry) => entry.key), ['c', 'b']);
});

test('rankIssues never mutates its input', () => {
  const input = [
    issue({ key: 'low', severity: 'MINOR', effortMinutes: 1 }),
    issue({ key: 'high', severity: 'BLOCKER', effortMinutes: 1 }),
  ];
  const snapshot = input.map((entry) => entry.key);
  rankIssues(input);
  assert.deepEqual(input.map((entry) => entry.key), snapshot);
});

test('rankIssues tolerates an empty or missing list', () => {
  assert.deepEqual(rankIssues([]), []);
  assert.deepEqual(rankIssues(undefined), []);
});

test('rankReason names the severity and the effort', () => {
  const reason = rankReason(issue({ severity: 'MAJOR', effortMinutes: 12 }), 0);
  assert.match(reason, /rank #1/);
  assert.match(reason, /MAJOR/);
  assert.match(reason, /12min/);
});
