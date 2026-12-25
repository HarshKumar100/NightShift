// Fixer: turn one SonarQube issue into the smallest possible code change.
//
// Real mode runs the Tirion CLI headless against the issue and captures what it
// did. Demo mode applies a deterministic, behaviour-preserving rewrite to the
// bundled sample file, so `git diff sample-target` proves the crew really
// changed code instead of pretending to.
//
// The fixer is deliberately narrow: it is told to change exactly one file, and
// it reports back which files it planned to touch. The crew — not the fixer —
// decides whether that is acceptable.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import { redact } from './config.mjs';

const execFileAsync = promisify(execFile);

export class FixerError extends Error {
  constructor(message, code = 'fixer', detail = null) {
    super(message);
    this.name = 'FixerError';
    this.code = code;
    this.detail = detail;
  }
}

/**
 * Tools the crew never lets the fixer use inside a customer repository. A code
 * fix needs to read and edit the file it was told about; it never needs a
 * shell or the network.
 */
export const DENY_TOOLS = Object.freeze(['Bash', 'WebFetch', 'WebSearch']);

/** The prompt handed to Tirion headless. One issue, one file, smallest change. */
export function buildFixPrompt(issue, config) {
  const location = issue.line ? `${issue.file}:${issue.line}` : issue.file;
  return [
    'You are fixing exactly one SonarQube issue in a customer repository.',
    '',
    `Rule:      ${issue.rule} (${issue.severity} ${issue.type})`,
    `Location:  ${location}`,
    `Message:   ${issue.message}`,
    '',
    'Constraints, in order of importance:',
    `1. Change only ${issue.file}. Do not create, delete or edit any other file.`,
    '2. Make the smallest edit that clears this issue and nothing more.',
    '3. Never change program behaviour. Every exported function must keep behaving exactly as before.',
    '4. Do not reformat unrelated lines, do not rename public symbols, do not add dependencies.',
    '5. If the issue cannot be cleared safely, change nothing and say why.',
    '',
    'When you are done, reply with one short paragraph: what you changed and why.',
  ].join('\n');
}

/**
 * A minimal, positional line preview with common prefix/suffix trimmed, so a
 * dry run can show exactly what would change on disk.
 */
export function unifiedPreview(before, after, file) {
  const a = String(before).split('\n');
  const b = String(after).split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const lines = [`--- a/${file}`, `+++ b/${file}`, `@@ line ${start + 1} @@`];
  for (let i = start; i < endA; i += 1) lines.push(`-${a[i]}`);
  for (let i = start; i < endB; i += 1) lines.push(`+${b[i]}`);
  return lines.join('\n');
}

/**
 * Deterministic rewrites for the bundled sample issues. Each rewrite is
 * behaviour-preserving: `var` becomes `let`, an unused binding is removed, an
 * unused parameter is dropped, a stray semicolon is deleted.
 *
 * @returns {{changed: boolean, text?: string, summary?: string, reason?: string}}
 */
function rewriteSampleLine(text, issue) {
  const lines = String(text).split('\n');
  const index = Number.isInteger(issue.line) && issue.line > 0 ? issue.line - 1 : -1;
  if (index < 0 || index >= lines.length) {
    return { changed: false, reason: `reported line ${issue.line} is outside ${issue.file}` };
  }

  switch (issue.rule) {
    case 'javascript:S3504': {
      const before = lines[index];
      const after = before.replace(/(\s*)var\s+/, '$1let ');
      if (after === before) return { changed: false, reason: 'no "var" declaration on the reported line' };
      lines[index] = after;
      return { changed: true, text: lines.join('\n'), summary: 'replaced var with let on the reported line' };
    }
    case 'javascript:S1116': {
      const before = lines[index];
      const after = before.replace(/;(\s*)$/, '$1');
      if (after === before) return { changed: false, reason: 'no trailing semicolon on the reported line' };
      lines[index] = after;
      return { changed: true, text: lines.join('\n'), summary: 'removed the unnecessary semicolon' };
    }
    case 'javascript:S1481': {
      const before = lines[index];
      if (!/^\s*(var|let|const)\s+/.test(before)) {
        return { changed: false, reason: 'reported line is not a variable declaration' };
      }
      lines.splice(index, 1);
      return { changed: true, text: lines.join('\n'), summary: 'removed the unused local variable declaration' };
    }
    case 'javascript:S1172': {
      const before = lines[index];
      const name = (String(issue.message).match(/"([^"]+)"/) || [])[1];
      if (!name) return { changed: false, reason: 'could not read the parameter name from the issue message' };
      const after = before.replace(new RegExp(`,\\s*${name}\\b`), '');
      if (after === before) return { changed: false, reason: `parameter "${name}" is not on the reported line` };
      lines[index] = after;
      return { changed: true, text: lines.join('\n'), summary: `removed the unused parameter "${name}"` };
    }
    default:
      return { changed: false, reason: `demo mode has no deterministic rewrite for rule ${issue.rule}` };
  }
}

/** Compute, but do not write, the demo fix for one issue. */
export function planDemoFix(root, issue) {
  const absolute = path.resolve(root, issue.file);
  if (!fs.existsSync(absolute)) {
    return { ok: false, changed: false, reason: `file ${issue.file} is not in the working tree` };
  }
  const before = fs.readFileSync(absolute, 'utf8');
  const result = rewriteSampleLine(before, issue);
  if (!result.changed) return { ok: false, changed: false, reason: result.reason };
  return { ok: true, changed: true, file: issue.file, before, after: result.text, summary: result.summary };
}

function demoFix({ root, issue, config }) {
  const startedAt = Date.now();
  const plan = planDemoFix(root, issue);
  if (!plan.ok) {
    return {
      ok: false,
      mode: 'demo',
      changed: false,
      durationMs: Date.now() - startedAt,
      reason: plan.reason,
      output: '',
      preview: '',
      plannedFiles: [],
    };
  }

  const preview = unifiedPreview(plan.before, plan.after, issue.file);
  if (config.dryRun) {
    return {
      ok: true,
      mode: 'demo',
      dryRun: true,
      changed: false,
      plannedFiles: [issue.file],
      durationMs: Date.now() - startedAt,
      summary: plan.summary,
      preview,
      output: '(dry run: file left untouched)',
    };
  }

  fs.writeFileSync(path.resolve(root, issue.file), plan.after, 'utf8');
  return {
    ok: true,
    mode: 'demo',
    dryRun: false,
    changed: true,
    plannedFiles: [issue.file],
    durationMs: Date.now() - startedAt,
    summary: plan.summary,
    preview,
    output: plan.summary,
  };
}

function summarizeTirionOutput(stdout) {
  const text = String(stdout ?? '').trim();
  if (text === '') return '(Tirion produced no output)';
  try {
    const parsed = JSON.parse(text);
    const candidate = parsed.content ?? parsed.finalMessage ?? parsed.message ?? parsed.result;
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.slice(0, 2000);
    return JSON.stringify(parsed).slice(0, 2000);
  } catch {
    return text.slice(0, 2000);
  }
}

function tirionArgs(root, issue, config) {
  const args = [
    '--prompt',
    buildFixPrompt(issue, config),
    '--format',
    'result-json',
    '--cd',
    root,
    '--access',
    config.tirion.access,
    '--max-model-requests',
    String(config.tirion.maxModelRequests),
    '--timeout',
    String(Math.max(1, Math.ceil(config.tirion.timeoutMs / 1000))),
    '--quiet',
  ];
  for (const tool of DENY_TOOLS) args.push('--deny-tool', tool);
  for (const tool of String(config.tirion.denyTools || '').split(',').map((item) => item.trim()).filter(Boolean)) {
    args.push('--deny-tool', tool);
  }
  for (const tool of String(config.tirion.allowTools || '').split(',').map((item) => item.trim()).filter(Boolean)) {
    args.push('--allow-tool', tool);
  }
  return args;
}

async function tirionFix({ root, issue, config }) {
  const startedAt = Date.now();
  const args = tirionArgs(root, issue, config);
  const secrets = [config.sonar?.token].filter(Boolean);
  const command = redact(`${config.tirion.bin} ${args.join(' ')}`, secrets);

  if (config.dryRun) {
    return {
      ok: true,
      mode: 'tirion',
      dryRun: true,
      changed: false,
      plannedFiles: [issue.file],
      durationMs: Date.now() - startedAt,
      summary: 'Tirion would be invoked to fix this issue',
      preview: '(dry run: Tirion is not invoked, no file is touched)',
      output: command,
      command,
    };
  }

  let stdout = '';
  let stderr = '';
  let exitCode = 0;
  try {
    const result = await execFileAsync(config.tirion.bin, args, {
      cwd: root,
      timeout: config.tirion.timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env },
    });
    stdout = result.stdout ?? '';
    stderr = result.stderr ?? '';
  } catch (error) {
    exitCode = typeof error.code === 'number' ? error.code : -1;
    stdout = error.stdout ?? '';
    stderr = error.stderr ?? '';
    if (error.code === 'ENOENT') {
      return {
        ok: false,
        mode: 'tirion',
        changed: false,
        durationMs: Date.now() - startedAt,
        reason: `Tirion binary "${config.tirion.bin}" was not found. Set TIRION_BIN to the CLI path.`,
        output: '',
        preview: '',
        plannedFiles: [],
        command,
      };
    }
    if (error.killed || error.signal) {
      return {
        ok: false,
        mode: 'tirion',
        changed: false,
        durationMs: Date.now() - startedAt,
        reason: `Tirion exceeded the ${config.tirion.timeoutMs}ms timeout and was stopped`,
        output: redact(`${stderr}${stdout}`, secrets).slice(-2000),
        preview: '',
        plannedFiles: [],
        command,
      };
    }
  }

  const summary = redact(summarizeTirionOutput(stdout || stderr), secrets);
  return {
    ok: exitCode === 0,
    mode: 'tirion',
    changed: false,
    durationMs: Date.now() - startedAt,
    exitCode,
    summary,
    output: summary,
    preview: '',
    plannedFiles: [issue.file],
    command,
    reason: exitCode === 0 ? null : `Tirion exited ${exitCode}`,
  };
}

/**
 * Fix one issue. Returns the same shape whether it ran the deterministic demo
 * rewrite or the real Tirion CLI.
 *
 * @param {{root: string, issue: object, config: object}} options
 * @returns {Promise<object>|object}
 */
export function fixIssue(options) {
  const { root, issue, config } = options;
  if (config.demo) return demoFix({ root, issue, config });
  return tirionFix({ root, issue, config });
}
