// The report is what the customer actually reads in the morning. These tests
// pin the things that must never regress: failures and skips are shown with
// reasons, numbers come straight from the state, and the HTML is self-contained
// and safe to open.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildReport, renderHtml, renderMarkdown, writeReport, REPORT_HTML, REPORT_MARKDOWN } from '../src/report.mjs';

function sampleState() {
  return {
    schemaVersion: 1,
    runId: 'test-run-1',
    status: 'stopped',
    stopReason: 'budget',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:10:00.000Z',
    budget: { maxFixesPerRun: 3, maxMinutesPerRun: 20, maxFilesPerFix: 1, fixesUsed: 2, minutesUsed: 5.5 },
    counters: {
      fetched: 4,
      inScope: 3,
      planned: 3,
      attempted: 3,
      fixed: 2,
      failed: 1,
      blocked: 0,
      skipped: 1,
      reverted: 1,
    },
    order: ['A', 'B', 'C', 'D'],
    issues: {
      A: { key: 'A', rule: 'javascript:S3504', severity: 'MAJOR', file: 'a.mjs', line: 3, message: 'var', status: 'fixed', verified: true, durationMs: 1200, summary: 'replaced var' },
      B: { key: 'B', rule: 'javascript:S1481', severity: 'MINOR', file: 'b.mjs', line: 4, message: 'unused', status: 'fixed', verified: true, durationMs: 900 },
      C: { key: 'C', rule: 'javascript:S3776', severity: 'CRITICAL', file: 'c.mjs', line: 5, message: 'too complex', status: 'failed', code: 'tests-failed', reason: 'the customer test command exited 1', durationMs: 5000 },
      D: { key: 'D', rule: 'javascript:S2068', severity: 'BLOCKER', file: 'd.mjs', line: 6, message: '<script>alert(1)</script>', status: 'skipped', code: 'severity-not-allowed', reason: 'BLOCKER is outside ALLOWED_SEVERITIES', retryable: false },
    },
    config: {
      demo: true,
      dryRun: false,
      sonar: {},
      filters: { severityFloor: 'MINOR', allowedSeverities: ['MINOR', 'MAJOR'], issueTypes: ['BUG', 'CODE_SMELL'] },
      verify: { command: 'node --test sample-target/test' },
      models: { primary: 'gemini-3.5-flash-lite', fallback: 'qwen2.5-coder:7b' },
    },
    notes: [],
  };
}

test('buildReport derives every number from the run state, never inflating', () => {
  const report = buildReport(sampleState());
  assert.equal(report.counters.fixed, 2);
  assert.equal(report.counters.failed, 1);
  assert.equal(report.counters.skipped, 1);
  assert.equal(report.fixed.length, 2);
  assert.equal(report.failed.length, 1);
  assert.equal(report.skipped.length, 1);
  assert.equal(report.pending.length, 0);
  assert.equal(report.budget.fixesUsed, 2);
  assert.equal(report.stopReason, 'budget');
});

test('buildReport always produces at least one recommendation', () => {
  const report = buildReport(sampleState());
  assert.ok(Array.isArray(report.recommendation));
  assert.ok(report.recommendation.length > 0);
});

test('buildReport tolerates a nearly empty state', () => {
  const report = buildReport({ runId: 'r', issues: {}, order: [], counters: {}, budget: {}, config: {} });
  assert.equal(report.counters.fixed ?? 0, 0);
  assert.equal(report.fixed.length, 0);
  assert.ok(report.recommendation.length > 0);
});

test('renderMarkdown shows fixed, failed and separated skipped sections, with reasons', () => {
  const markdown = renderMarkdown(buildReport(sampleState()));
  assert.match(markdown, /# Tech Debt Night Crew/);
  assert.match(markdown, /## Fixed/);
  assert.match(markdown, /## Failed or reverted \(with reasons\)/);
  assert.match(markdown, /## Skipped by excluded-rule policy/);
  assert.match(markdown, /## Skipped by budget/);
  assert.match(markdown, /## Other skipped \(with reasons\)/);
  assert.match(markdown, /test-run-1/);
  assert.match(markdown, /the customer test command exited 1/);
  assert.match(markdown, /BLOCKER is outside ALLOWED_SEVERITIES/);
});

test('report separates excluded-rule skips from budget-waiting skips', () => {
 const state = sampleState();
 state.order = ['E', 'BUDGET'];
 state.issues = {
   E: {
     key: 'E',
     rule: 'javascript:S8786',
     severity: 'MAJOR',
     file: 'src/index.mjs',
     line: 489,
     status: 'skipped',
     code: 'excluded-rule',
     reason: 'rule excluded by policy (javascript:S8786); regex rewrite can change behaviour; needs manual review',
     retryable: false,
   },
   BUDGET: {
     key: 'BUDGET',
     rule: 'javascript:S3504',
     severity: 'MAJOR',
     file: 'src/index.mjs',
     line: 20,
     status: 'skipped',
     code: 'budget',
     reason: 'the fix budget of 3 was reached',
     retryable: true,
   },
 };
 const report = buildReport(state);
 assert.equal(report.excluded.length, 1);
 assert.equal(report.budgetWaiting.length, 1);
 assert.equal(report.otherSkipped.length, 0);
 const markdown = renderMarkdown(report);
 assert.match(markdown, /## Skipped by excluded-rule policy/);
 assert.match(markdown, /regex rewrite can change behaviour/);
 assert.match(markdown, /## Skipped by budget/);
 assert.match(markdown, /fix budget/);
});

test('renderHtml is self-contained, safe, and escapes issue text', () => {
  const html = renderHtml(buildReport(sampleState()));
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<style>/);
  assert.match(html, /test-run-1/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /https?:\/\//);
  assert.doesNotMatch(html, /<script src=/);
});

test('writeReport writes non-empty report.md and report.html', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightcrew-report-'));
  try {
    const { markdownPath, htmlPath } = writeReport(dir, buildReport(sampleState()));
    assert.equal(path.basename(markdownPath), REPORT_MARKDOWN);
    assert.equal(path.basename(htmlPath), REPORT_HTML);
    assert.ok(fs.statSync(markdownPath).size > 0);
    assert.ok(fs.statSync(htmlPath).size > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
