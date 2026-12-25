// Verifier: prove the fix with the customer's own tests, and put the file back
// the way it was if the proof fails.
//
// The crew never trusts itself. A change counts as a fix only after the
// customer's test command exits 0 on the real working tree.

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Directories that are never part of a source change and never hashed. */
export const WORKSPACE_EXCLUDES = Object.freeze(['node_modules', '.git', 'runs', '.omega']);

export class VerifyError extends Error {
  constructor(message, code = 'verify') {
    super(message);
    this.name = 'VerifyError';
    this.code = code;
  }
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 30000,
    maxBuffer: options.maxBuffer ?? 32 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env },
  });
  return {
    exitCode: result.status === null ? -1 : result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error ?? null,
  };
}

export function isGitRepo(root) {
  const result = run('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root, timeoutMs: 15000 });
  return result.exitCode === 0 && result.stdout.trim() === 'true';
}

/**
 * Files that differ from HEAD right now, as repository-relative paths.
 * Falls back to a content hash walk when git is not available.
 */
export function getChangedFiles(root, options = {}) {
  const excludes = options.excludes || WORKSPACE_EXCLUDES;
  if (isGitRepo(root)) {
    const result = run('git', ['status', '--porcelain', '-z', '--untracked-files=all'], {
      cwd: root,
      timeoutMs: 30000,
    });
    if (result.exitCode === 0) {
      const entries = result.stdout.split('\0').filter((item) => item !== '');
      const files = new Set();
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        const status = entry.slice(0, 2);
        let file = entry.slice(3);
        if (status.includes('R')) {
          // rename entries are followed by the old path
          index += 1;
        }
        if (file === '') continue;
        const normalized = file.split('\\').join('/');
        if (excludes.some((prefix) => normalized.startsWith(`${prefix}/`))) continue;
        files.add(normalized);
      }
      return [...files].sort();
    }
  }
  return [];
}

/** Full diff of the given files, capped so a runaway diff cannot flood the log. */
export function getDiff(root, files, options = {}) {
  if (!isGitRepo(root) || files.length === 0) return '';
  const maxChars = options.maxChars ?? 20000;
  const result = run('git', ['diff', '--no-color', '--unified=3', '--', ...files], {
    cwd: root,
    timeoutMs: 30000,
  });
  const text = result.stdout || '';
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n... [diff truncated]` : text;
}

/** Read the current content of each file (null when the file does not exist). */
export function snapshotFiles(root, files) {
  const snapshot = new Map();
  for (const file of files) {
    const absolute = path.resolve(root, file);
    snapshot.set(file, fs.existsSync(absolute) ? fs.readFileSync(absolute, 'utf8') : null);
  }
  return snapshot;
}

function isTrackedByGit(root, file) {
  const result = run('git', ['ls-files', '--error-unmatch', '--', file], { cwd: root, timeoutMs: 15000 });
  return result.exitCode === 0;
}

/**
 * Put the files back the way they were before the change.
 *
 * The in-memory snapshot always wins: it holds the exact bytes from before this
 * attempt, which may already include earlier fixes from the same night. Restoring
 * from git HEAD instead would silently throw that earlier work away, so git is
 * only a fallback for files the crew has no snapshot of.
 *
 * @returns {{files: string[], method: string, failures: string[]}}
 */
export function revertFiles(root, files, snapshot) {
  const reverted = [];
  const failures = [];
  let usedGit = false;

  for (const file of files) {
    const absolute = path.resolve(root, file);
    const hasSnapshot = snapshot instanceof Map && snapshot.has(file);
    const before = hasSnapshot ? snapshot.get(file) : undefined;

    if (hasSnapshot) {
      try {
        if (before === null) {
          if (fs.existsSync(absolute)) fs.rmSync(absolute);
        } else {
          fs.writeFileSync(absolute, before, 'utf8');
        }
        reverted.push(file);
      } catch (error) {
        failures.push(`${file}: ${error.message}`);
      }
      continue;
    }

    if (isTrackedByGit(root, file)) {
      const result = run('git', ['checkout', '--', file], { cwd: root, timeoutMs: 30000 });
      if (result.exitCode === 0) {
        usedGit = true;
        reverted.push(file);
        continue;
      }
      failures.push(`${file}: git checkout failed (${result.stderr.trim() || `exit ${result.exitCode}`})`);
      continue;
    }

    try {
      if (fs.existsSync(absolute)) fs.rmSync(absolute);
      reverted.push(file);
    } catch (error) {
      failures.push(`${file}: ${error.message}`);
    }
  }

  return { files: reverted, method: usedGit ? 'git checkout' : 'file snapshot', failures };
}

/**
 * Restore files the crew never snapshotted — anything a model tried to change
 * outside the issue's file. Tracked files go back to HEAD; untracked files are
 * removed. Used only on the out-of-scope guardrail path.
 */
export function revertToHead(root, files) {
  const reverted = [];
  const failures = [];
  for (const file of files) {
    const absolute = path.resolve(root, file);
    try {
      if (isTrackedByGit(root, file)) {
        const result = run('git', ['checkout', '--', file], { cwd: root, timeoutMs: 30000 });
        if (result.exitCode !== 0) {
          failures.push(`${file}: git checkout failed (${result.stderr.trim() || `exit ${result.exitCode}`})`);
          continue;
        }
      } else if (fs.existsSync(absolute)) {
        fs.rmSync(absolute);
      }
      reverted.push(file);
    } catch (error) {
      failures.push(`${file}: ${error.message}`);
    }
  }
  return { files: reverted, method: 'git checkout / delete', failures };
}

/** `node --check` every changed JavaScript file: a cheap syntax gate before tests. */
export function checkSyntax(root, files) {
  const checked = [];
  const failures = [];
  for (const file of files) {
    if (!/\.(mjs|cjs|js)$/i.test(file)) continue;
    const absolute = path.resolve(root, file);
    if (!fs.existsSync(absolute)) continue;
    const result = run(process.execPath, ['--check', absolute], { cwd: root, timeoutMs: 30000 });
    checked.push(file);
    if (result.exitCode !== 0) {
      failures.push(`${file}: ${(result.stderr || result.stdout).trim().split('\n').slice(0, 4).join(' | ')}`);
    }
  }
  return { checked, passed: failures.length === 0, failures };
}

/** Run the customer's test command. */
export function runTests(config, root) {
  const startedAt = Date.now();
  const result = spawnSync(config.verify.command, {
    shell: true,
    cwd: root,
    encoding: 'utf8',
    timeout: config.verify.timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, TEC_DEBT_NIGHT_CREW: '1' },
  });
  const durationMs = Date.now() - startedAt;
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const timedOut = result.error && result.error.code === 'ETIMEDOUT';
  return {
    command: config.verify.command,
    exitCode: result.status === null ? -1 : result.status,
    ok: result.status === 0,
    timedOut: Boolean(timedOut),
    output: output.length > 20000 ? `${output.slice(-20000)}\n... [output truncated]` : output,
    durationMs,
  };
}

/**
 * Verify a change set.
 *
 * @param {object} options
 * @param {object} options.config
 * @param {Array<string>} options.files changed files, repository-relative
 * @param {Map<string,string|null>} options.snapshot content before the change
 * @returns {{ok: boolean, reason: string|null, code: string|null, tests: object, syntax: object, revert: object|null}}
 */
export function verifyChangeSet(options) {
  const { config, files, snapshot } = options;
  const root = config.cwd;

  if (files.length === 0) {
    return {
      ok: false,
      code: 'no-change',
      reason: 'the fixer produced no change on disk',
      tests: null,
      syntax: null,
      revert: null,
    };
  }

  const syntax = checkSyntax(root, files);
  if (!syntax.passed) {
    const revert = revertFiles(root, files, snapshot);
    return {
      ok: false,
      code: 'syntax',
      reason: `node --check failed: ${syntax.failures.join('; ')}`,
      tests: null,
      syntax,
      revert,
    };
  }

  const tests = runTests(config, root);
  if (!tests.ok) {
    const revert = revertFiles(root, files, snapshot);
    return {
      ok: false,
      code: tests.timedOut ? 'tests-timeout' : 'tests-failed',
      reason: tests.timedOut
        ? `the customer test command did not finish within ${config.verify.timeoutMs}ms`
        : `the customer test command exited ${tests.exitCode}`,
      tests,
      syntax,
      revert,
    };
  }

  return {
    ok: true,
    code: null,
    reason: null,
    tests,
    syntax,
    revert: null,
  };
}

/** Hash of every source file in a tree, used to prove a dry run changed nothing. */
export function hashWorkspace(root, options = {}) {
  const excludes = options.excludes || WORKSPACE_EXCLUDES;
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (excludes.includes(entry.name)) continue;
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile()) files.push(absolute);
    }
  };
  walk(root);
  const hash = crypto.createHash('sha256');
  for (const file of files.sort()) {
    hash.update(path.relative(root, file).split(path.sep).join('/'));
    hash.update('\0');
    hash.update(fs.readFileSync(file));
    hash.update('\0');
  }
  return { digest: hash.digest('hex'), fileCount: files.length };
}

/** Porcelain status, used as the second half of the dry-run proof. */
export function gitPorcelain(root) {
  if (!isGitRepo(root)) return '(not a git repository)';
  const result = run('git', ['status', '--porcelain'], { cwd: root, timeoutMs: 30000 });
  return result.stdout;
}
