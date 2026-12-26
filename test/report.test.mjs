// The report is what the customer actually reads in the morning. These tests
// pin the things that must never regress: failures and skips are shown with
// reasons, numbers come straight from the state, and the HTML is self-contained
// and safe to open.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildReport,
  renderHtml,
  renderMarkdown,
  renderRootMarkdown,
  stateFromAudit,
  writeReport,
  writeRootReport,
  REPORT_HTML,
  REPORT_MARKDOWN,
  ROOT_REPORT_MARKDOWN,
} from '../src/report.mjs';
import { generateReportForRun } from '../src/index.mjs';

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

test('writeRootReport writes and overwrites Report.md in project root', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightcrew-root-report-'));
  try {
    const first = sampleState();
    first.runId = 'run-first';
    const path1 = writeRootReport(rootDir, buildReport(first));
    assert.equal(path.basename(path1), ROOT_REPORT_MARKDOWN);
    const content1 = fs.readFileSync(path1, 'utf8');
    assert.match(content1, /# NightShift Morning Report/);
    assert.match(content1, /runs\/run-first\/report\.md/);
    assert.doesNotMatch(content1, /\| Issue \| Rule \|/);

    const second = sampleState();
    second.runId = 'run-second';
    second.status = 'completed';
    second.stopReason = 'completed';
    const path2 = writeRootReport(rootDir, buildReport(second));
    assert.equal(path2, path1);
    const content2 = fs.readFileSync(path2, 'utf8');
    assert.match(content2, /runs\/run-second\/report\.md/);
    assert.doesNotMatch(content2, /run-first/);
    assert.match(content2, /finished/);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('renderRootMarkdown lists skipped issues with reasons in Needs you and handles empty Needs you', () => {
  const state = sampleState();
  state.order = ['A', 'E', 'D'];
  state.issues = {
    A: { key: 'A', rule: 'javascript:S3504', severity: 'MAJOR', file: 'src/a.mjs', status: 'fixed', summary: 'replaced var with const' },
    E: {
      key: 'E',
      rule: 'javascript:S8786',
      severity: 'MAJOR',
      file: 'src/rank.mjs',
      status: 'skipped',
      code: 'excluded-rule',
      reason: 'rule excluded by policy (javascript:S8786); regex rewrite can change behaviour; needs manual review',
    },
    D: {
      key: 'D',
      rule: 'javascript:S2068',
      severity: 'BLOCKER',
      file: 'src/auth.mjs',
      status: 'skipped',
      code: 'severity-not-allowed',
      reason: 'BLOCKER is outside ALLOWED_SEVERITIES',
    },
  };
  const md = renderRootMarkdown(buildReport(state));
  assert.match(md, /## What happened/);
  assert.match(md, /## Fixed for you/);
  assert.match(md, /`src\/a\.mjs` — replaced var with const/);
  assert.match(md, /## Needs you/);
  assert.match(md, /`src\/rank\.mjs` \(`javascript:S8786`\) — rule excluded by policy/);
  assert.match(md, /`src\/auth\.mjs` \(`javascript:S2068`\) — BLOCKER is outside ALLOWED_SEVERITIES/);
  assert.match(md, /## What to do now/);
  assert.match(md, /1\. Review any changes with `git diff`\./);
  assert.match(md, /2\. Run `npm test` to verify everything passes\./);

  const cleanState = sampleState();
  cleanState.status = 'completed';
  cleanState.stopReason = 'completed';
  cleanState.order = ['A'];
  cleanState.issues = { A: state.issues.A };
  const cleanMd = renderRootMarkdown(buildReport(cleanState));
  assert.match(cleanMd, /Nothing needs your attention/);
});

test('interrupted run with only audit.jsonl generates Report.md from audit log', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightcrew-audit-report-'));
  try {
    const runId = '20261226-030337-test';
    const runDir = path.join(rootDir, 'runs', runId);
    fs.mkdirSync(runDir, { recursive: true });
    const records = [
      { ts: '2026-12-25T21:33:37.000Z', runId, seq: 1, action: 'run.start', result: 'start', detail: 'demo=false resume=false verified-with="npm test"' },
      { ts: '2026-12-25T21:33:39.000Z', runId, seq: 2, action: 'scout.done', result: 'ok', detail: 'source=sonarqube fetched=3 inScope=1 rejected=2' },
      { ts: '2026-12-25T21:33:39.100Z', runId, seq: 3, action: 'issue.skipped', issueKey: 'K1', file: 'src/rank.mjs', result: 'skipped', detail: 'rule excluded by policy (javascript:S8786); regex rewrite can change behaviour; needs manual review' },
      { ts: '2026-12-25T21:33:39.500Z', runId, seq: 4, action: 'issue.attempt', issueKey: 'K2', file: 'src/index.mjs', result: 'start', detail: 'rank #1: severity MINOR, effort 5min' },
    ];
    fs.writeFileSync(path.join(runDir, 'audit.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const reconstructed = stateFromAudit(runDir, records);
    assert.equal(reconstructed.status, 'interrupted');
    assert.equal(reconstructed.counters.fetched, 3);
    assert.equal(reconstructed.counters.inScope, 1);
    assert.equal(reconstructed.counters.skipped, 1);

    const lines = [];
    const code = generateReportForRun(runId, {
      cwd: rootDir,
      runsDir: path.join(rootDir, 'runs'),
      out: (line) => lines.push(line),
    });
    assert.equal(code, 0);

    const reportPath = path.join(rootDir, ROOT_REPORT_MARKDOWN);
    assert.ok(fs.existsSync(reportPath));
    const md = fs.readFileSync(reportPath, 'utf8');
    assert.match(md, /interrupted/);
    assert.match(md, /Checked 3 issues \(1 in scope\)/);
    assert.match(md, /`src\/rank\.mjs` \(`javascript:S8786`\)/);
    assert.match(md, /`src\/index\.mjs` — run was interrupted before this fix finished/);
    assert.match(md, /runs\/20261226-030337-test\/audit\.jsonl/);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
