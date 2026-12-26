// Morning report.
//
// One markdown file for the customer's engineering lead and one self-contained
// HTML file for everyone else. Both come from the same data, including the
// failures and the skips with their reasons. Nothing here is rounded up.

import fs from 'node:fs';
import path from 'node:path';

import { AUDIT_FILE } from './audit.mjs';

export const REPORT_MARKDOWN = 'report.md';
export const REPORT_HTML = 'report.html';
export const ROOT_REPORT_MARKDOWN = 'Report.md';

function escapeHtml(value) {
  return String(value ?? '')
    .split('&').join('&amp;')
    .split('<').join('&lt;')
    .split('>').join('&gt;')
    .split('"').join('&quot;')
    .split("'").join('&#39;');
}

function mdCell(value) {
  const text = String(value ?? '').replace(/\r?\n/g, ' ').trim();
  return text === '' ? '—' : text.replace(/\|/g, '\\|');
}

function mdTable(headers, rows) {
  if (rows.length === 0) return '_None._';
  const lines = [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.map(mdCell).join(' | ')} |`),
  ];
  return lines.join('\n');
}

function seconds(value) {
  if (!Number.isFinite(value) || value === null) return '—';
  if (value < 60) return `${value}s`;
  const minutes = Math.floor(value / 60);
  const rest = value % 60;
  return `${minutes}m ${rest}s`;
}

function issueRow(issue) {
  return [
    issue.key,
    issue.rule,
    issue.severity,
    issue.file,
    issue.line ?? '—',
    issue.reason || issue.summary || '—',
    Number.isFinite(issue.durationMs) ? `${Math.round(issue.durationMs / 1000)}s` : '—',
    issue.message || '—',
  ];
}

const ISSUE_HEADERS = ['Issue', 'Rule', 'Severity', 'File', 'Line', 'Outcome', 'Time', 'Message'];

/** Recommend what to do next, honestly, from what actually happened. */
export function recommend(state) {
  const counters = state.counters || {};
  const budget = state.budget || {};
  const reasons = [];
  const stop = state.stopReason;

  if (stop === 'budget') {
    reasons.push(
      `The fix budget (${budget.maxFixesPerRun} fixes) was reached before the queue was empty. ` +
        `Re-run with --resume to continue where this run stopped, or raise MAX_FIXES_PER_RUN once you trust the results.`,
    );
  } else if (stop === 'time') {
    reasons.push(
      `The time budget (${budget.maxMinutesPerRun} minutes) was reached. Re-run with --resume tonight or raise MAX_MINUTES_PER_RUN.`,
    );
  } else if (stop === 'completed') {
    reasons.push('Every in-scope issue was handled this run. Nothing is queued for an automatic retry.');
  }

  if ((counters.failed || 0) > 0) {
    reasons.push(
      `${counters.failed} fix(es) failed verification and were reverted. Read the failure reasons before widening the scope.`,
    );
  }
  if ((counters.skipped || 0) > 0) {
    const severitySkipped = (state.order || [])
      .map((key) => state.issues[key])
      .filter((issue) => issue && issue.status === 'skipped' && issue.code === 'severity-not-allowed');
    if (severitySkipped.length > 0) {
      reasons.push(
        `${severitySkipped.length} issue(s) were skipped because their severity is above the current trust level. ` +
          'When you are ready, raise ALLOWED_SEVERITIES (and set ALLOW_UNSAFE_SEVERITIES=true) to include them.',
      );
    }
    const excluded = (state.order || [])
      .map((key) => state.issues[key])
      .filter((issue) => issue && issue.status === 'skipped' && issue.code === 'excluded-rule');
    if (excluded.length > 0) {
      reasons.push(
        `${excluded.length} issue(s) were skipped by EXCLUDED_RULES and require manual review; ` +
          'regex rewrites can change matching behaviour even when tests pass.',
      );
    }
  }
  if ((counters.fixed || 0) > 0 && (counters.failed || 0) === 0) {
    reasons.push('No fix was reverted this run: the customer test suite passed after every change.');
  }
  if (reasons.length === 0) {
    reasons.push('Nothing needed to be done, or the run stopped before it could decide. Re-run to fetch a fresh queue.');
  }
  return reasons;
}

/**
 * Build the report data from a run state. Pure: it reads the state and returns
 * a plain object that both renderers share.
 *
 * @param {object} state checkpoint run state
 * @param {{auditRecords?: Array<object>, agents?: {mode?: string, probe?: object}, generatedAt?: string}} [options]
 */
export function buildReport(state, options = {}) {
  const issuesMap = state.issues || {};
  const order = Array.isArray(state.order) && state.order.length > 0 ? state.order : Object.keys(issuesMap);
  const issues = order.map((key) => issuesMap[key]).filter(Boolean);

  const fixed = issues.filter((issue) => issue.status === 'fixed');
  const failed = issues.filter((issue) => issue.status === 'failed' || issue.status === 'blocked');
  const skipped = issues.filter((issue) => issue.status === 'skipped');
  const excluded = skipped.filter((issue) => issue.code === 'excluded-rule');
  const budgetWaiting = skipped.filter((issue) => issue.code === 'budget');
  const otherSkipped = skipped.filter((issue) => issue.code !== 'excluded-rule' && issue.code !== 'budget');
  const pending = issues.filter((issue) => issue.status === 'pending');
  const interrupted = issues.filter((issue) => issue.status === 'interrupted');

  const startedAt = state.startedAt ? Date.parse(state.startedAt) : null;
  const finishedAt = state.finishedAt ? Date.parse(state.finishedAt) : null;
  const durationSeconds =
    startedAt !== null && finishedAt !== null ? Math.max(0, Math.round((finishedAt - startedAt) / 1000)) : null;

  const budget = state.budget || {};
  const counters = state.counters || {};
  const config = state.config || {};
  const models = config.models || {};
  const runId = state.runId || '(unknown)';
  const isInterrupted =
    state.status === 'interrupted' ||
    state.stopReason === 'interrupted' ||
    (state.status === 'running' && !state.finishedAt);

  return {
    runId,
    runRelDir: options.runRelDir || `runs/${runId}`,
    status: state.status || 'unknown',
    stopReason: state.stopReason || null,
    isInterrupted,
    startedAt: state.startedAt || null,
    finishedAt: state.finishedAt || null,
    durationSeconds,
    demo: Boolean(config.demo),
    dryRun: Boolean(config.dryRun),
    engine: options.agents?.mode || 'local',
    omega: options.agents?.probe || null,
    repo: {
      projectKey: config.sonar?.projectKey || '(demo_storefront)',
      sonarUrl: config.sonar?.url || '(demo mode: no SonarQube calls)',
      severityFloor: config.filters?.severityFloor || '(unset)',
      allowedSeverities: config.filters?.allowedSeverities || [],
      issueTypes: config.filters?.issueTypes || [],
      excludedRules: config.filters?.excludedRules || [],
      verifyCommand: config.verify?.command || '(unset)',
      models: `${models.primary || '(unset)'} (fallback ${models.fallback || '(unset)'})`,
    },
    budget: {
      maxFixesPerRun: budget.maxFixesPerRun ?? 0,
      maxMinutesPerRun: budget.maxMinutesPerRun ?? 0,
      maxFilesPerFix: budget.maxFilesPerFix ?? 0,
      fixesUsed: budget.fixesUsed ?? 0,
      minutesUsed: budget.minutesUsed ?? 0,
    },
    counters,
    fixed,
    failed,
    skipped,
    excluded,
    budgetWaiting,
    otherSkipped,
    pending,
    interrupted,
    issues,
    audit: {
      file: AUDIT_FILE,
      records: Array.isArray(options.auditRecords) ? options.auditRecords.length : 0,
    },
    notes: state.notes || [],
    recommendation: recommend(state),
    generatedAt: options.generatedAt || new Date().toISOString(),
  };
}

export function renderMarkdown(report) {
  const lines = [];
  lines.push(`# Tech Debt Night Crew — morning report`);
  lines.push('');
  lines.push(`**Run:** \`${report.runId}\`  `);
  lines.push(`**Mode:** ${report.demo ? 'demo' : 'live'}${report.dryRun ? ' (dry run)' : ''}  `);
  lines.push(`**Engine:** ${report.engine === 'omega' ? 'Omega agents' : 'plain-JS crew (same interface)'}  `);
  lines.push(`**Started:** ${report.startedAt || '—'}  `);
  lines.push(`**Finished:** ${report.finishedAt || '—'}  `);
  lines.push(`**Duration:** ${seconds(report.durationSeconds)}  `);
  lines.push(`**Stop reason:** ${report.stopReason || '—'}`);
  lines.push('');

  lines.push('## Summary');
  lines.push('');
  lines.push(
    `- Fixed **${report.counters.fixed ?? 0}** of **${report.counters.inScope ?? 0}** in-scope issues ` +
      `(fetched ${report.counters.fetched ?? 0}, planned ${report.counters.planned ?? 0}).`,
  );
  lines.push(`- Failed or blocked and reverted: **${report.counters.failed ?? 0}**.`);
  lines.push(`- Skipped with a reason: **${report.counters.skipped ?? 0}**.`);
  lines.push(`- Still pending: **${report.pending.length}**.`);
  lines.push('');

  lines.push('## Budget used');
  lines.push('');
  lines.push(
    `- Fixes: **${report.budget.fixesUsed} / ${report.budget.maxFixesPerRun}**` +
      (report.budget.minutesUsed ? ` (time: ${report.budget.minutesUsed.toFixed(1)} / ${report.budget.maxMinutesPerRun} min)` : ''),
  );
  lines.push(`- Max files per fix: ${report.budget.maxFilesPerFix}`);
  lines.push(`- Verification command: \`${report.repo.verifyCommand}\``);
  lines.push('');

  lines.push('## Fixed');
  lines.push('');
  lines.push(mdTable(ISSUE_HEADERS, report.fixed.map(issueRow)));
  lines.push('');

  lines.push('## Failed or reverted (with reasons)');
  lines.push('');
  lines.push(mdTable(ISSUE_HEADERS, report.failed.map(issueRow)));
  lines.push('');

  lines.push('## Skipped by excluded-rule policy');
  lines.push('');
  lines.push(mdTable(ISSUE_HEADERS, report.excluded.map(issueRow)));
  lines.push('');

  lines.push('## Skipped by budget');
  lines.push('');
  lines.push(mdTable(ISSUE_HEADERS, report.budgetWaiting.map(issueRow)));
  lines.push('');

  lines.push('## Other skipped (with reasons)');
  lines.push('');
  lines.push(mdTable(ISSUE_HEADERS, report.otherSkipped.map(issueRow)));
  lines.push('');

  if (report.pending.length > 0) {
    lines.push('## Still pending');
    lines.push('');
    lines.push(mdTable(ISSUE_HEADERS, report.pending.map(issueRow)));
    lines.push('');
  }

  lines.push('## Configuration in force');
  lines.push('');
  lines.push(`- Repository: \`${report.repo.projectKey}\``);
  lines.push(`- SonarQube: ${report.repo.sonarUrl}`);
  lines.push(`- Severity floor: ${report.repo.severityFloor}`);
  lines.push(`- Allowed severities: ${report.repo.allowedSeverities.join(', ') || '—'}`);
  lines.push(`- Issue types: ${report.repo.issueTypes.join(', ') || '—'}`);
  lines.push(`- Excluded rules: ${report.repo.excludedRules.join(', ') || '—'}`);
  lines.push(`- Models: ${report.repo.models}`);
  lines.push(`- Omega: ${report.omega ? (report.omega.available ? `available (v${report.omega.version})` : `unavailable (${report.omega.error})`) : 'not probed'}`);
  lines.push(`- Audit log: \`${report.audit.file}\` (${report.audit.records} records)`);
  lines.push('');

  lines.push('## Recommended next run');
  lines.push('');
  for (const reason of report.recommendation) lines.push(`- ${reason}`);
  lines.push('');
  lines.push(`_Generated ${report.generatedAt}._`);
  lines.push('');
  return lines.join('\n');
}

function htmlTable(headers, rows) {
  if (rows.length === 0) return '<p class="none">None.</p>';
  const head = headers.map((header) => `<th>${escapeHtml(header)}</th>`).join('');
  const body = rows
    .map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`)
    .join('');
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

export function renderHtml(report) {
  const rows = (list) => list.map((issue) => [
    issue.key,
    issue.rule,
    issue.severity,
    issue.file,
    issue.line ?? '—',
    issue.reason || issue.summary || '—',
    Number.isFinite(issue.durationMs) ? `${Math.round(issue.durationMs / 1000)}s` : '—',
    issue.message || '—',
  ]);

  const cards = [
    ['Fixed', report.counters.fixed ?? 0, 'fixed'],
    ['Failed / reverted', report.counters.failed ?? 0, 'failed'],
    ['Skipped', report.counters.skipped ?? 0, 'skipped'],
    ['Pending', report.pending.length, 'pending'],
  ]
    .map(
      ([label, value, cls]) =>
        `<div class="card ${cls}"><div class="value">${escapeHtml(value)}</div><div class="label">${escapeHtml(label)}</div></div>`,
    )
    .join('');

  const recommendation = report.recommendation.map((item) => `<li>${escapeHtml(item)}</li>`).join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tech Debt Night Crew — morning report (${escapeHtml(report.runId)})</title>
<style>
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body { margin: 0; padding: 2rem; font: 15px/1.5 -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif; background: #f5f6f8; color: #1c2024; }
main { max-width: 1000px; margin: 0 auto; background: #fff; border: 1px solid #e2e5e9; border-radius: 12px; padding: 2rem; }
h1 { margin: 0 0 .25rem; font-size: 1.5rem; }
h2 { margin: 2rem 0 .75rem; font-size: 1.1rem; border-bottom: 1px solid #eceef1; padding-bottom: .35rem; }
.sub { color: #5b6470; margin: 0 0 1rem; font-size: .9rem; }
.meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: .4rem 1.5rem; font-size: .9rem; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: .75rem; margin: 1rem 0; }
.card { border: 1px solid #e2e5e9; border-radius: 10px; padding: .9rem 1rem; }
.card .value { font-size: 1.8rem; font-weight: 600; }
.card .label { color: #5b6470; font-size: .85rem; }
.card.fixed .value { color: #1a7f37; }
.card.failed .value { color: #b42318; }
.card.skipped .value { color: #9a6700; }
table { width: 100%; border-collapse: collapse; font-size: .88rem; }
th, td { text-align: left; padding: .5rem .6rem; border-bottom: 1px solid #eceef1; vertical-align: top; }
th { background: #fafbfc; font-weight: 600; }
td:nth-child(5), td:nth-child(7) { text-align: right; white-space: nowrap; }
.none { color: #5b6470; font-style: italic; }
ul { padding-left: 1.1rem; }
footer { margin-top: 2rem; color: #5b6470; font-size: .8rem; }
code { background: #f1f3f5; padding: .1rem .35rem; border-radius: 4px; }
</style>
</head>
<body>
<main>
<h1>Tech Debt Night Crew — morning report</h1>
<p class="sub">Run <code>${escapeHtml(report.runId)}</code> · ${report.demo ? 'demo' : 'live'}${
    report.dryRun ? ' · dry run' : ''
  } · engine: ${report.engine === 'omega' ? 'Omega agents' : 'plain-JS crew'}</p>

<div class="meta">
  <div><strong>Started:</strong> ${escapeHtml(report.startedAt || '—')}</div>
  <div><strong>Finished:</strong> ${escapeHtml(report.finishedAt || '—')}</div>
  <div><strong>Duration:</strong> ${escapeHtml(seconds(report.durationSeconds))}</div>
  <div><strong>Stop reason:</strong> ${escapeHtml(report.stopReason || '—')}</div>
  <div><strong>Repository:</strong> <code>${escapeHtml(report.repo.projectKey)}</code></div>
  <div><strong>SonarQube:</strong> ${escapeHtml(report.repo.sonarUrl)}</div>
  <div><strong>Verify command:</strong> <code>${escapeHtml(report.repo.verifyCommand)}</code></div>
  <div><strong>Allowed severities:</strong> ${escapeHtml(report.repo.allowedSeverities.join(', ') || '—')}</div>
  <div><strong>Excluded rules:</strong> ${escapeHtml(report.repo.excludedRules.join(', ') || '—')}</div>
  <div><strong>Omega:</strong> ${escapeHtml(
    report.omega ? (report.omega.available ? `available (v${report.omega.version})` : `unavailable (${report.omega.error})`) : 'not probed',
  )}</div>
  <div><strong>Audit:</strong> ${escapeHtml(report.audit.file)} (${escapeHtml(report.audit.records)} records)</div>
</div>

<div class="cards">${cards}</div>

<h2>Budget used</h2>
<p>Fixes: <strong>${escapeHtml(report.budget.fixesUsed)} / ${escapeHtml(report.budget.maxFixesPerRun)}</strong>${
    report.budget.minutesUsed
      ? ` · time: ${escapeHtml(report.budget.minutesUsed.toFixed(1))} / ${escapeHtml(report.budget.maxMinutesPerRun)} min`
      : ''
  } · max files per fix: ${escapeHtml(report.budget.maxFilesPerFix)}</p>

<h2>Fixed</h2>
${htmlTable(ISSUE_HEADERS, rows(report.fixed))}

<h2>Failed or reverted (with reasons)</h2>
${htmlTable(ISSUE_HEADERS, rows(report.failed))}

<h2>Skipped by excluded-rule policy</h2>
${htmlTable(ISSUE_HEADERS, rows(report.excluded))}

<h2>Skipped by budget</h2>
${htmlTable(ISSUE_HEADERS, rows(report.budgetWaiting))}

<h2>Other skipped (with reasons)</h2>
${htmlTable(ISSUE_HEADERS, rows(report.otherSkipped))}

${report.pending.length > 0 ? `<h2>Still pending</h2>\n${htmlTable(ISSUE_HEADERS, rows(report.pending))}` : ''}

<h2>Recommended next run</h2>
<ul>${recommendation}</ul>

<footer>Generated ${escapeHtml(report.generatedAt)}. Every action in this report is also in <code>${escapeHtml(
    report.audit.file,
  )}</code>; if it is not in the log, it did not happen.</footer>
</main>
</body>
</html>
`;
}

/** Write report.md and report.html into the run directory. */
export function writeReport(runDir, report) {
  fs.mkdirSync(runDir, { recursive: true });
  const markdownPath = path.join(runDir, REPORT_MARKDOWN);
  const htmlPath = path.join(runDir, REPORT_HTML);
  fs.writeFileSync(markdownPath, renderMarkdown(report), 'utf8');
  fs.writeFileSync(htmlPath, renderHtml(report), 'utf8');
  return { markdownPath, htmlPath };
}

function classifySkippedCode(detail) {
  const text = String(detail || '');
  if (text.includes('excluded by policy')) return 'excluded-rule';
  if (text.includes('ALLOWED_SEVERITIES') || text.includes('SEVERITY_FLOOR') || text.includes('ISSUE_TYPES')) {
    return 'severity-not-allowed';
  }
  if (text.includes('budget')) return 'budget';
  return 'skipped';
}

function extractRuleFromDetail(detail) {
  const match = /\(([a-zA-Z0-9_-]+:[a-zA-Z0-9_-]+)\)/.exec(String(detail || ''));
  return match ? match[1] : null;
}

/**
 * Reconstruct a minimal run state from an audit.jsonl record stream when no
 * checkpoint.json was written (for example, when the machine shut down mid-run).
 *
 * @param {string} runDir
 * @param {Array<object>} auditRecords
 */
export function stateFromAudit(runDir, auditRecords = []) {
  const records = Array.isArray(auditRecords) ? auditRecords : [];
  const first = records.find((r) => r && r.ts) || {};
  const last = [...records].reverse().find((r) => r && r.ts) || first;
  const runId = records.find((r) => r && r.runId)?.runId || path.basename(runDir);

  let demo = false;
  let verifyCommand = '(unset)';
  let fetched = 0;
  let inScope = 0;
  let sawReportWritten = false;
  let stopReason = 'interrupted';

  const order = [];
  const issues = {};

  const ensureIssue = (key, file) => {
    if (!issues[key]) {
      order.push(key);
      issues[key] = { key, file: file || '(unknown)', rule: null, severity: null, line: null, status: 'pending' };
    } else if (file && (!issues[key].file || issues[key].file === '(unknown)')) {
      issues[key].file = file;
    }
    return issues[key];
  };

  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    const detail = String(record.detail || '');

    if (record.action === 'run.start') {
      const demoMatch = /\bdemo=(true|false)\b/.exec(detail);
      if (demoMatch) demo = demoMatch[1] === 'true';
      const verifyMatch = /\bverified-with="([^"]*)"/.exec(detail);
      if (verifyMatch) verifyCommand = verifyMatch[1];
    } else if (record.action === 'scout.done') {
      const fetchedMatch = /\bfetched=(\d+)\b/.exec(detail);
      if (fetchedMatch) fetched = Number(fetchedMatch[1]);
      const inScopeMatch = /\binScope=(\d+)\b/.exec(detail);
      if (inScopeMatch) inScope = Number(inScopeMatch[1]);
    } else if (record.action === 'run.budget') {
      stopReason = detail.includes('time budget') ? 'time' : 'budget';
    } else if (record.action === 'report.written') {
      sawReportWritten = true;
    } else if (record.action === 'issue.skipped' && record.issueKey) {
      const entry = ensureIssue(record.issueKey, record.file);
      entry.status = 'skipped';
      entry.code = classifySkippedCode(detail);
      entry.rule = entry.rule || extractRuleFromDetail(detail);
      entry.reason = detail || 'skipped';
    } else if (record.action === 'issue.attempt' && record.issueKey) {
      const entry = ensureIssue(record.issueKey, record.file);
      entry.status = 'interrupted';
      entry.reason = 'run was interrupted before this fix finished';
      entry.attempted = true;
      const sevMatch = /\bseverity\s+([A-Z]+)\b/.exec(detail);
      if (sevMatch) entry.severity = sevMatch[1];
    } else if (record.action === 'issue.fixed' && record.issueKey) {
      const entry = ensureIssue(record.issueKey, record.file);
      entry.status = 'fixed';
      entry.verified = true;
      entry.reason = null;
      entry.durationMs = record.durationMs;
      entry.summary = detail.replace(/^verified by "[^"]*";\s*/i, '').trim() || 'fixed and verified';
    } else if (record.action === 'issue.failed' && record.issueKey) {
      const entry = ensureIssue(record.issueKey, record.file);
      entry.status = 'failed';
      entry.verified = false;
      entry.durationMs = record.durationMs;
      entry.reason = detail || 'fix failed';
    } else if (record.action === 'issue.blocked' && record.issueKey) {
      const entry = ensureIssue(record.issueKey, record.file);
      entry.status = 'blocked';
      entry.durationMs = record.durationMs;
      entry.reason = detail || 'fix blocked by guardrails';
    } else if (record.action === 'issue.reverted' && record.issueKey) {
      const entry = ensureIssue(record.issueKey, record.file);
      entry.reverted = true;
    }
  }

  const allIssues = order.map((key) => issues[key]);
  const fixedCount = allIssues.filter((i) => i.status === 'fixed').length;
  const failedCount = allIssues.filter((i) => i.status === 'failed' || i.status === 'blocked').length;
  const skippedCount = allIssues.filter((i) => i.status === 'skipped').length;
  const revertedCount = allIssues.filter((i) => i.reverted).length;

  return {
    schemaVersion: 1,
    runId,
    status: sawReportWritten ? (stopReason === 'interrupted' ? 'completed' : 'stopped') : 'interrupted',
    stopReason: sawReportWritten ? (stopReason === 'interrupted' ? 'completed' : stopReason) : 'interrupted',
    startedAt: first.ts || null,
    finishedAt: last.ts || null,
    budget: { maxFixesPerRun: 0, maxMinutesPerRun: 0, maxFilesPerFix: 1, fixesUsed: fixedCount, minutesUsed: 0 },
    counters: {
      fetched: fetched || allIssues.length,
      inScope,
      planned: inScope,
      attempted: allIssues.filter((i) => i.attempted || i.status === 'fixed' || i.status === 'failed').length,
      fixed: fixedCount,
      failed: failedCount,
      blocked: allIssues.filter((i) => i.status === 'blocked').length,
      skipped: skippedCount,
      reverted: revertedCount,
    },
    order,
    issues,
    config: {
      demo,
      dryRun: false,
      sonar: {},
      filters: { severityFloor: '(unknown)', allowedSeverities: [], issueTypes: [] },
      verify: { command: verifyCommand },
      models: {},
    },
    notes: [],
  };
}

function formatReportDate(report) {
  const iso = report.startedAt || report.generatedAt || '';
  return iso ? iso.slice(0, 10) : 'unknown date';
}

function formatRunOutcome(report) {
  if (report.isInterrupted) return 'interrupted';
  if (report.status === 'completed' || report.stopReason === 'completed') return 'finished';
  if (report.stopReason) return `stopped (${report.stopReason})`;
  return report.status || 'finished';
}

/** Render the concise, plain-language morning Report.md for the project root. */
export function renderRootMarkdown(report) {
  const lines = [];
  const modeLabel = `${report.demo ? 'demo' : 'live'}${report.dryRun ? ' dry-run' : ''} mode`;
  const durationLabel = report.durationSeconds === null ? 'unknown duration' : seconds(report.durationSeconds);

  lines.push('# NightShift Morning Report');
  lines.push('');
  lines.push(`${formatReportDate(report)} · ${modeLabel} · ran ${durationLabel} · ${formatRunOutcome(report)}`);
  lines.push('');

  lines.push('## What happened');
  lines.push('');
  const fetched = report.counters.fetched ?? 0;
  const inScope = report.counters.inScope ?? 0;
  const fixedCount = report.fixed.length;
  const skippedCount = report.skipped.length;
  const failedCount = report.failed.length;
  const interruptedCount = report.interrupted?.length ?? 0;

  lines.push(`- Checked ${fetched} issue${fetched === 1 ? '' : 's'} (${inScope} in scope).`);
  lines.push(`- Fixed ${fixedCount} issue${fixedCount === 1 ? '' : 's'}${failedCount > 0 ? ` (${failedCount} failed verification and were reverted)` : ''}.`);
  lines.push(`- Skipped ${skippedCount} issue${skippedCount === 1 ? '' : 's'} that need manual review or sit outside guardrails.`);
  if (report.isInterrupted) {
    const target = interruptedCount > 0
      ? report.interrupted.map((i) => `\`${i.file}\``).join(', ')
      : 'before finishing';
    lines.push(`- Run was interrupted mid-way (last working on ${target}).`);
  }
  lines.push('');

  lines.push('## Fixed for you');
  lines.push('');
  if (report.fixed.length === 0) {
    lines.push('No issues were fixed this run.');
  } else {
    for (const issue of report.fixed) {
      const what = issue.summary || issue.message || 'fixed and verified';
      lines.push(`- \`${issue.file}\` — ${what}`);
    }
  }
  lines.push('');

  lines.push('## Needs you');
  lines.push('');
  const needsHuman = [...report.failed, ...report.skipped, ...(report.interrupted || [])];
  if (needsHuman.length === 0) {
    lines.push('Nothing needs your attention — everything in scope was handled.');
  } else {
    for (const issue of needsHuman) {
      const ruleTag = issue.rule ? ` (\`${issue.rule}\`)` : '';
      const loc = issue.line ? `${issue.file}:${issue.line}` : issue.file;
      const reason = issue.reason || issue.message || 'needs manual review';
      lines.push(`- \`${loc}\`${ruleTag} — ${reason}`);
    }
  }
  lines.push('');

  lines.push('## What to do now');
  lines.push('');
  lines.push('1. Review any changes with `git diff`.');
  lines.push('2. Run `npm test` to verify everything passes.');
  lines.push('3. Commit and push if you are happy with the changes.');
  lines.push('');

  lines.push('---');
  const fullReportNote = report.isInterrupted ? `${report.runRelDir}/report.md (not written — run interrupted)` : `${report.runRelDir}/report.md`;
  lines.push(`Full report: \`${fullReportNote}\` · Audit log: \`${report.runRelDir}/${report.audit.file}\``);
  lines.push('');
  return lines.join('\n');
}

/** Write (and overwrite) Report.md in the project root. */
export function writeRootReport(rootDir, report) {
  const rootReportPath = path.join(rootDir, ROOT_REPORT_MARKDOWN);
  fs.writeFileSync(rootReportPath, renderRootMarkdown(report), 'utf8');
  return rootReportPath;
}
