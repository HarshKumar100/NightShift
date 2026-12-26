// Tech Debt Night Crew — entry point.
//
// Flags:
//   --demo            work on the bundled sample-target files, never call SonarQube
//   --dry-run         show exactly what would happen and change nothing at all
//   --resume <dir>    continue a previous run from its checkpoint directory
//
// The loop is deliberately boring: scout, filter, rank, then one issue at a
// time — fix, verify, checkpoint, audit. One bad issue never kills the run, and
// a budget stop leaves everything already done on disk and in the log.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { loadConfig, ConfigError, secretsOf } from './config.mjs';
import { fetchIssues, applyScopeFilters, dedupeIssues, ScoutError } from './scout.mjs';
import { rankIssues, rankReason } from './rank.mjs';
import { AuditLog, AUDIT_FILE, readAudit } from './audit.mjs';
import {
  CHECKPOINT_FILE,
  CheckpointError,
  isDone,
  loadCheckpoint,
  newRunState,
  recordIssue,
  saveCheckpoint,
} from './checkpoint.mjs';
import { DEMO_PROJECT_KEY } from './demo-issues.mjs';
import { fixIssue } from './fixer.mjs';
import {
  getChangedFiles,
  getDiff,
  gitPorcelain,
  hashWorkspace,
  revertFiles,
  revertToHead,
  snapshotFiles,
  verifyChangeSet,
  WORKSPACE_EXCLUDES,
} from './verifier.mjs';
import { createOmegaAgents } from './omega-agent.mjs';
import { buildReport, stateFromAudit, writeReport, writeRootReport } from './report.mjs';

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

const HELP = `Tech Debt Night Crew — overnight SonarQube tech-debt fixing agent

Usage:
  node src/index.mjs [--demo] [--dry-run] [--resume <runDir>] [--report <runId>]

Flags:
  --demo            Use the bundled sample-target issues, never call SonarQube.
  --dry-run         Print exactly what would be done and change nothing on disk.
                    No runs/ directory, no audit log, no checkpoint, no report.
  --resume <dir>    Continue a previous run from its checkpoint directory. Pass
                    the run folder (the one holding checkpoint.json), or the
                    runs/ folder to pick its most recent run.
  --report <id>     Regenerate root Report.md from an existing run (checkpoint
                    or audit.jsonl when interrupted) and exit.
  -h, --help        Show this help.

Configuration comes from the environment or a .env file. See .env.example.
`;

export function parseArgs(argv) {
  const options = { demo: false, dryRun: false, resume: null, report: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--demo') options.demo = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--resume') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new UsageError('--resume needs a directory, for example --resume runs/20260101-010203-ab12');
      }
      options.resume = value;
      index += 1;
    } else if (arg.startsWith('--resume=')) {
      options.resume = arg.slice('--resume='.length);
      if (options.resume === '') throw new UsageError('--resume needs a directory');
    } else if (arg === '--report') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new UsageError('--report needs a run id or directory, for example --report 20261226-030337-a7cc');
      }
      options.report = value;
      index += 1;
    } else if (arg.startsWith('--report=')) {
      options.report = arg.slice('--report='.length);
      if (options.report === '') throw new UsageError('--report needs a run id or directory');
    } else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg.startsWith('--')) throw new UsageError(`unknown flag "${arg}"`);
    else throw new UsageError(`unexpected argument "${arg}"`);
  }
  return options;
}

function newRunId() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${stamp}-${crypto.randomBytes(2).toString('hex')}`;
}

/** Most recent run directory under runs/ that actually has a checkpoint. */
function latestRunWithCheckpoint(runsRoot) {
  if (!fs.existsSync(runsRoot)) return null;
  const candidates = fs
    .readdirSync(runsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(runsRoot, entry.name))
    .filter((dir) => fs.existsSync(path.join(dir, CHECKPOINT_FILE)));
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
  return candidates[candidates.length - 1];
}

function resolveResumeDir(input, runsRoot) {
  const candidate = path.resolve(input);
  if (fs.existsSync(path.join(candidate, CHECKPOINT_FILE))) return candidate;
  const inside = latestRunWithCheckpoint(candidate);
  if (inside) return inside;
  if (path.resolve(runsRoot).startsWith(candidate)) {
    const latest = latestRunWithCheckpoint(runsRoot);
    if (latest) return latest;
  }
  throw new CheckpointError(
    `No ${CHECKPOINT_FILE} found under "${input}". Pass a run folder created by a previous run, ` +
      `or the runs/ folder that contains one.`,
  );
}

function issueLabel(issue) {
  return `${issue.key} ${issue.severity} ${issue.rule} ${issue.file}${issue.line ? `:${issue.line}` : ''}`;
}

function projectKeyFor(config) {
  return config.sonar.projectKey || (config.demo ? DEMO_PROJECT_KEY : '(unknown)');
}

/** Read-only pass: prove what would happen, and prove nothing changed. */
async function dryRunPass({ config, out }) {
  out('DRY RUN — nothing is written: no runs/ directory, no audit log, no checkpoint, no report.');
  out(`Working tree: ${config.cwd}`);
  out(`Verify command: ${config.verify.command}`);

  const beforeHash = hashWorkspace(config.cwd, { excludes: WORKSPACE_EXCLUDES });
  const beforePorcelain = gitPorcelain(config.cwd);

  const fetched = await fetchIssues(config);
  const unique = dedupeIssues(fetched.issues);
  const { accepted, rejected } = applyScopeFilters(unique, config);
  const ranked = rankIssues(accepted, {});

  out('');
  out(`Source: ${fetched.source}  fetched=${unique.length}  in scope=${ranked.length}  rejected=${rejected.length}`);

  out('');
  out('Would attempt, highest severity then cheapest first, up to the fix budget:');
  let planned = 0;
  const budgetWaiting = [];
  for (const issue of ranked) {
    if (planned >= config.budgets.maxFixesPerRun) {
      budgetWaiting.push(issue);
      continue;
    }
    const plan = await fixIssue({ root: config.cwd, issue, config });
    planned += 1;
    if (plan.ok) {
      out(`  [would fix]  ${issueLabel(issue)}  — ${plan.summary || 'planned change'}`);
      if (plan.preview) {
        for (const line of plan.preview.split('\n')) out(`               ${line}`);
      }
    } else {
      out(`  [would fail] ${issueLabel(issue)}  — ${plan.reason}`);
    }
  }

  out('');
  out('Would skip — excluded by rule policy:');
  for (const { issue, code, reason } of rejected.filter((entry) => entry.code === 'excluded-rule')) {
    out(`  [${code}] ${issueLabel(issue)}  — ${reason}`);
  }

  out('');
  out('Would skip — outside trust guardrails:');
  for (const { issue, code, reason } of rejected.filter((entry) => entry.code !== 'excluded-rule')) {
    out(`  [${code}] ${issueLabel(issue)}  — ${reason}`);
  }

  out('');
  out('Would wait — fix budget:');
  for (const issue of budgetWaiting) {
    out(`  [budget] ${issueLabel(issue)}  — would wait for a later run`);
  }

  const afterHash = hashWorkspace(config.cwd, { excludes: WORKSPACE_EXCLUDES });
  const afterPorcelain = gitPorcelain(config.cwd);

  out('');
  out('Proof that nothing changed:');
  out(`  workspace hash before: ${beforeHash.digest}  (${beforeHash.fileCount} files)`);
  out(`  workspace hash after:  ${afterHash.digest}  (${afterHash.fileCount} files)`);
  out(`  hashes identical:      ${beforeHash.digest === afterHash.digest}`);
  out(`  git status identical:  ${beforePorcelain === afterPorcelain}`);
  return 0;
}

/** Detect what this attempt changed, and whether it touched anything it should not have. */
function detectAttemptChanges(root, issue, snapshot, statusBefore) {
  const statusAfter = getChangedFiles(root, { excludes: WORKSPACE_EXCLUDES });
  const outOfScope = statusAfter.filter((file) => !statusBefore.has(file) && file !== issue.file);

  const changed = [];
  const absolute = path.resolve(root, issue.file);
  const now = fs.existsSync(absolute) ? fs.readFileSync(absolute, 'utf8') : null;
  const before = snapshot.has(issue.file) ? snapshot.get(issue.file) : undefined;
  if (now !== before) changed.push(issue.file);

  return { changed, outOfScope };
}

async function runPass({ config, state, runDir, resumed, out }) {
  const audit = new AuditLog(runDir, { runId: state.runId, secrets: secretsOf(config) });
  const wallStart = Date.now();
  let agents = null;
  let rootReportWritten = false;

  const writeInterruptedRootReport = () => {
    if (rootReportWritten) return;
    rootReportWritten = true;
    if (state.status === 'running') {
      state.status = 'interrupted';
      state.stopReason = state.stopReason || 'interrupted';
    }
    if (!state.finishedAt) state.finishedAt = new Date().toISOString();
    const auditRecords = readAudit(audit.file);
    const runRelDir = path.relative(config.cwd, runDir).split(path.sep).join('/') || `runs/${state.runId}`;
    const report = buildReport(state, { auditRecords, agents, runRelDir, generatedAt: new Date().toISOString() });
    writeRootReport(config.cwd, report);
  };

  const onSignal = () => {
    writeInterruptedRootReport();
    process.exitCode = 130;
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
  out(`Run:      ${state.runId}${resumed ? ' (resumed)' : ''}`);
  out(`Run dir:  ${runDir}`);
  out(`Mode:     ${config.demo ? 'demo' : 'live'}${config.dryRun ? ' / dry-run' : ''}`);
  out(`Verify:   ${config.verify.command}`);
  out(`Budget:   ${config.budgets.maxFixesPerRun} fixes, ${config.budgets.maxMinutesPerRun} minutes, ${config.budgets.maxFilesPerFix} file(s) per fix`);
  out('');

  audit.append({
    action: 'run.start',
    result: resumed ? 'resume' : 'start',
    detail: `demo=${config.demo} resume=${resumed} verified-with="${config.verify.command}"`,
  });

  agents = await createOmegaAgents({
    config,
    audit,
    local: {
      scout: () => fetchIssues(config),
      fix: (context) => fixIssue({ root: config.cwd, issue: context.issue, config }),
      verify: (context) => Promise.resolve(
        verifyChangeSet({ config, files: context.files, snapshot: context.snapshot }),
      ),
    },
  });

  out(`Agents:   ${agents.headline()}`);
  out('');

  const fetched = await agents.scout({
    projectKey: projectKeyFor(config),
    allowedSeverities: config.filters.allowedSeverities,
  });
  const unique = dedupeIssues(fetched.issues);
  state.counters.fetched = unique.length;

  const { accepted, rejected } = applyScopeFilters(unique, config);
  state.counters.inScope = accepted.length;

  audit.append({
    action: 'scout.done',
    result: 'ok',
    detail: `source=${fetched.source} fetched=${unique.length} inScope=${accepted.length} rejected=${rejected.length}`,
  });

  for (const { issue, code, reason } of rejected) {
    recordIssue(state, {
      key: issue.key,
      rule: issue.rule,
      severity: issue.severity,
      type: issue.type,
      file: issue.file,
      line: issue.line,
      message: issue.message,
      effortMinutes: issue.effortMinutes,
      status: 'skipped',
      code,
      reason,
      retryable: false,
      attempted: false,
    });
    audit.append({ action: 'issue.skipped', issueKey: issue.key, file: issue.file, result: 'skipped', detail: reason });
  }

  const ranked = rankIssues(accepted, {});
  state.counters.planned = ranked.length;
  for (let index = 0; index < ranked.length; index += 1) ranked[index].rank = index + 1;

  out(`Scouted:  ${unique.length} fetched, ${accepted.length} in scope, ${rejected.length} skipped by guardrails`);
  out('');

  let fixesThisRun = 0;
  let stopReason = null;

  const skipRemaining = (fromIndex, code, reason) => {
    for (let index = fromIndex; index < ranked.length; index += 1) {
      const issue = ranked[index];
      if (isDone(state.issues[issue.key])) continue;
      recordIssue(state, {
        key: issue.key,
        rule: issue.rule,
        severity: issue.severity,
        type: issue.type,
        file: issue.file,
        line: issue.line,
        message: issue.message,
        effortMinutes: issue.effortMinutes,
        status: 'skipped',
        code,
        reason,
        retryable: true,
        attempted: false,
        rank: issue.rank,
      });
      audit.append({ action: 'issue.skipped', issueKey: issue.key, file: issue.file, result: 'skipped', detail: reason });
    }
  };

  for (let index = 0; index < ranked.length; index += 1) {
    const issue = ranked[index];

    if (isDone(state.issues[issue.key])) continue;

    const elapsedMinutes = (Date.now() - wallStart) / 60000;
    if (fixesThisRun >= config.budgets.maxFixesPerRun) {
      stopReason = 'budget';
      skipRemaining(index, 'budget', `the fix budget of ${config.budgets.maxFixesPerRun} was reached`);
      audit.append({ action: 'run.budget', result: 'stop', detail: `fix budget reached after ${fixesThisRun} fixes` });
      break;
    }
    if (elapsedMinutes >= config.budgets.maxMinutesPerRun) {
      stopReason = 'time';
      skipRemaining(index, 'time', `the time budget of ${config.budgets.maxMinutesPerRun} minutes was reached`);
      audit.append({ action: 'run.budget', result: 'stop', detail: `time budget reached after ${elapsedMinutes.toFixed(1)} minutes` });
      break;
    }

    const base = {
      key: issue.key,
      rule: issue.rule,
      severity: issue.severity,
      type: issue.type,
      file: issue.file,
      line: issue.line,
      message: issue.message,
      effortMinutes: issue.effortMinutes,
      rank: issue.rank,
      attempted: true,
    };

    const snapshot = snapshotFiles(config.cwd, [issue.file]);
    const statusBefore = new Set(getChangedFiles(config.cwd, { excludes: WORKSPACE_EXCLUDES }));
    const fixStart = Date.now();

    audit.append({ action: 'issue.attempt', issueKey: issue.key, file: issue.file, result: 'start', detail: rankReason(issue, index) });
    out(`-> ${issueLabel(issue)}  ${rankReason(issue, index)}`);

    let fixResult;
    try {
      fixResult = await agents.fix({ root: config.cwd, issue });
    } catch (error) {
      const durationMs = Date.now() - fixStart;
      recordIssue(state, { ...base, status: 'failed', code: 'fixer-error', reason: `the fixer threw: ${error.message}`, retryable: false, durationMs });
      audit.append({ action: 'issue.failed', issueKey: issue.key, file: issue.file, result: 'failed', durationMs, detail: `fixer threw: ${error.message}` });
      out(`   failed (fixer-error): ${error.message}`);
      saveCheckpoint(runDir, state);
      continue;
    }

    if (!fixResult.ok) {
      const { outOfScope } = detectAttemptChanges(config.cwd, issue, snapshot, statusBefore);
      if (outOfScope.length > 0) revertToHead(config.cwd, outOfScope);
      const durationMs = Date.now() - fixStart;
      recordIssue(state, {
        ...base,
        status: 'failed',
        code: fixResult.mode === 'tirion' ? 'fixer-failed' : 'no-rewrite',
        reason: fixResult.reason || 'the fixer produced no change',
        retryable: false,
        engine: fixResult.mode,
        durationMs,
      });
      audit.append({ action: 'issue.failed', issueKey: issue.key, file: issue.file, result: 'failed', durationMs, detail: fixResult.reason || 'the fixer produced no change' });
      out(`   failed (${fixResult.mode}): ${fixResult.reason || 'no change'}`);
      saveCheckpoint(runDir, state);
      continue;
    }

    const { changed, outOfScope } = detectAttemptChanges(config.cwd, issue, snapshot, statusBefore);
    const durationMs = Date.now() - fixStart;

    if (outOfScope.length > 0) {
      revertToHead(config.cwd, outOfScope);
      if (changed.length > 0) revertFiles(config.cwd, changed, snapshot);
      const reason = `the fixer changed files outside ${issue.file}: ${outOfScope.join(', ')}`;
      recordIssue(state, { ...base, status: 'blocked', code: 'out-of-scope', reason, retryable: false, engine: fixResult.mode, durationMs });
      audit.append({ action: 'issue.blocked', issueKey: issue.key, file: issue.file, result: 'blocked', durationMs, detail: reason });
      out(`   blocked (out-of-scope): ${reason}`);
      saveCheckpoint(runDir, state);
      continue;
    }

    if (changed.length === 0) {
      recordIssue(state, { ...base, status: 'failed', code: 'no-change', reason: 'the fixer produced no change on disk', retryable: false, engine: fixResult.mode, durationMs });
      audit.append({ action: 'issue.failed', issueKey: issue.key, file: issue.file, result: 'failed', durationMs, detail: 'the fixer produced no change on disk' });
      out('   failed (no-change): the fixer produced no change on disk');
      saveCheckpoint(runDir, state);
      continue;
    }

    if (changed.length > config.budgets.maxFilesPerFix) {
      const reverted = revertFiles(config.cwd, changed, snapshot);
      const reason = `the change set was ${changed.length} files, over the ${config.budgets.maxFilesPerFix} limit`;
      recordIssue(state, { ...base, status: 'blocked', code: 'too-many-files', reason, retryable: false, engine: fixResult.mode, durationMs, reverted: reverted.files });
      audit.append({ action: 'issue.blocked', issueKey: issue.key, file: issue.file, result: 'blocked', durationMs, detail: reason });
      out(`   blocked (too-many-files): ${reason}`);
      saveCheckpoint(runDir, state);
      continue;
    }

    const diff = getDiff(config.cwd, changed, { maxChars: 4000 });
    const verify = await agents.verify({ config, files: changed, snapshot, issue });
    const totalDurationMs = Date.now() - fixStart;

    if (verify.ok) {
      fixesThisRun += 1;
      state.budget.fixesUsed = (state.budget.fixesUsed || 0) + 1;
      recordIssue(state, {
        ...base,
        status: 'fixed',
        code: null,
        reason: null,
        retryable: false,
        verified: true,
        engine: fixResult.mode,
        summary: fixResult.summary,
        files: changed,
        diff,
        durationMs: totalDurationMs,
      });
      audit.append({ action: 'issue.fixed', issueKey: issue.key, file: issue.file, result: 'fixed', durationMs: totalDurationMs, detail: `verified by "${config.verify.command}"; ${fixResult.summary || ''}`.trim() });
      out(`   fixed and verified by "${config.verify.command}" (${(totalDurationMs / 1000).toFixed(1)}s)`);
    } else {
      state.counters.reverted = (state.counters.reverted || 0) + 1;
      recordIssue(state, {
        ...base,
        status: 'failed',
        code: verify.code,
        reason: verify.reason,
        retryable: false,
        verified: false,
        engine: fixResult.mode,
        summary: fixResult.summary,
        files: changed,
        diff,
        reverted: verify.revert ? verify.revert.files : [],
        durationMs: totalDurationMs,
      });
      audit.append({ action: 'issue.failed', issueKey: issue.key, file: issue.file, result: 'failed', durationMs: totalDurationMs, detail: verify.reason });
      if (verify.revert) {
        audit.append({ action: 'issue.reverted', issueKey: issue.key, file: issue.file, result: 'reverted', detail: `restored ${verify.revert.files.join(', ')} via ${verify.revert.method}` });
      }
      out(`   failed verification (${verify.code}) and reverted: ${verify.reason}`);
    }

    state.budget.minutesUsed = Number(((Date.now() - wallStart) / 60000).toFixed(2));
    saveCheckpoint(runDir, state);
  }

  if (stopReason === null) stopReason = 'completed';

  state.status = stopReason === 'completed' ? 'completed' : 'stopped';
  state.stopReason = stopReason;
  state.finishedAt = new Date().toISOString();
  state.budget.minutesUsed = Number(((Date.now() - wallStart) / 60000).toFixed(2));
  saveCheckpoint(runDir, state);

  const auditRecords = readAudit(audit.file);
  const runRelDir = path.relative(config.cwd, runDir).split(path.sep).join('/') || `runs/${state.runId}`;
  const report = buildReport(state, { auditRecords, agents, runRelDir, generatedAt: new Date().toISOString() });
  const { markdownPath, htmlPath } = writeReport(runDir, report);
  const rootReportPath = writeRootReport(config.cwd, report);
  rootReportWritten = true;
  audit.append({ action: 'report.written', result: 'ok', detail: `wrote ${path.basename(markdownPath)} and ${path.basename(htmlPath)}` });

  out('');
  out('=== Run summary ===');
  out(`Agents ran: ${agents.summaryLine()}`);
  out(`Stop reason:  ${state.stopReason}`);
  out(`Fixed:        ${state.counters.fixed}`);
  out(`Failed:       ${state.counters.failed}`);
  out(`Skipped:      ${state.counters.skipped}`);
  out(`Pending:      ${report.pending.length}`);
  out(`Budget used:  ${state.budget.fixesUsed}/${config.budgets.maxFixesPerRun} fixes, ${state.budget.minutesUsed} minutes`);
  out(`Report:       ${rootReportPath}`);
  out(`Report:       ${markdownPath}`);
  out(`Report:       ${htmlPath}`);
  out(`Checkpoint:   ${path.join(runDir, CHECKPOINT_FILE)}`);
  out(`Audit log:    ${audit.file} (${auditRecords.length} records)`);

  return config.strict && state.counters.failed > 0 ? 1 : 0;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    if (!rootReportWritten) {
      writeInterruptedRootReport();
    }
  }
}

function resolveReportDir(input, runsRoot) {
  const direct = path.resolve(input);
  if (fs.existsSync(path.join(direct, CHECKPOINT_FILE)) || fs.existsSync(path.join(direct, AUDIT_FILE))) {
    return direct;
  }
  const underRuns = path.join(runsRoot, input);
  if (fs.existsSync(path.join(underRuns, CHECKPOINT_FILE)) || fs.existsSync(path.join(underRuns, AUDIT_FILE))) {
    return underRuns;
  }
  throw new CheckpointError(
    `No ${CHECKPOINT_FILE} or ${AUDIT_FILE} found for "${input}". Pass a run id or run folder under ${runsRoot}.`,
  );
}

export function generateReportForRun(input, { cwd = process.cwd(), runsDir = path.resolve(cwd, 'runs'), out = DEFAULT_IO.out } = {}) {
  const runDir = resolveReportDir(input, runsDir);
  const auditRecords = readAudit(path.join(runDir, AUDIT_FILE));
  const hasCheckpoint = fs.existsSync(path.join(runDir, CHECKPOINT_FILE));
  let state;
  if (hasCheckpoint) {
    state = loadCheckpoint(runDir);
  } else if (auditRecords.length > 0) {
    state = stateFromAudit(runDir, auditRecords);
  } else {
    throw new CheckpointError(`No ${CHECKPOINT_FILE} or ${AUDIT_FILE} records found in "${runDir}".`);
  }
  const runRelDir = path.relative(cwd, runDir).split(path.sep).join('/') || `runs/${state.runId}`;
  const report = buildReport(state, { auditRecords, runRelDir, generatedAt: new Date().toISOString() });
  const rootReportPath = writeRootReport(cwd, report);
  out(`Report:       ${rootReportPath}`);
  return 0;
}

const DEFAULT_IO = { out: (line) => console.log(line) };

export async function main(argv, io = DEFAULT_IO) {
  const options = parseArgs(argv);
  const out = io.out;
  if (options.help) {
    out(HELP.trimEnd());
    return 0;
  }

  if (options.report) {
    const cwd = process.cwd();
    const runsDir = path.resolve(cwd, process.env.RUNS_DIR || 'runs');
    return generateReportForRun(options.report, { cwd, runsDir, out });
  }

  const config = loadConfig({ demo: options.demo, dryRun: options.dryRun });

  if (config.dryRun) return dryRunPass({ config, out });

  let state;
  let runDir;
  let resumed = false;

  if (options.resume) {
    runDir = resolveResumeDir(options.resume, config.runsDir);
    state = loadCheckpoint(runDir);
    resumed = true;
    state.status = 'running';
    state.stopReason = null;
    state.finishedAt = null;
  } else {
    const runId = newRunId();
    runDir = path.join(config.runsDir, runId);
    state = newRunState({ runId, runDir, config, resumedFrom: null });
  }

  // Reflect the configuration that is in force right now.
  state.config = config.summary();
  state.budget.maxFixesPerRun = config.budgets.maxFixesPerRun;
  state.budget.maxMinutesPerRun = config.budgets.maxMinutesPerRun;
  state.budget.maxFilesPerFix = config.budgets.maxFilesPerFix;

  return runPass({ config, state, runDir, resumed, out });
}

if (pathToFileURL(process.argv[1] ?? '').href === import.meta.url) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      if (error instanceof UsageError) {
        console.error(`Usage error: ${error.message}`);
        console.error('Run with --help for usage.');
        process.exitCode = 2;
        return;
      }
      if (error instanceof ConfigError) {
        console.error(error.message);
        for (const detail of error.details) console.error(`  - ${detail}`);
        process.exitCode = 1;
        return;
      }
      if (error instanceof CheckpointError || error instanceof ScoutError) {
        console.error(error.message);
        for (const detail of error.details || []) console.error(`  - ${detail}`);
        process.exitCode = 1;
        return;
      }
      console.error(error && error.stack ? error.stack : String(error));
      process.exitCode = 1;
    });
}
