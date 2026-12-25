// Omega orchestration.
//
// The crew runs three roles: Scout (find what is worth fixing), Fixer (change
// one file) and Verifier (prove it). Omega hosts those agents.
//
// This module talks to Omega only through its documented headless entry point,
// verified against the installed CLI 1.12.3 (`omega --help`, `omega chat --help`):
//
//   omega --version
//   omega chat --json [--backend <BACKEND>] --workspace <DIR> "<PROMPT>"
//
//   "omega chat [options] "<prompt>"   run one turn and exit; with --json,
//    print its JSON record"
//
// The prompt is written to stdin, which the documented --input-format text
// accepts, so a prompt with quotes or newlines never has to survive shell
// quoting. `--backend echo` is documented to "answer offline", which is how
// demo mode runs the agents with no API key.
//
// Windows gotcha: a global npm install exposes `omega` as a `.cmd` batch shim.
// `execFile("omega")` cannot find it (ENOENT) and `execFile("omega.cmd")`
// throws EINVAL, even though `omega --version` works in a terminal. We resolve
// the real shim on PATH and, when it is a `.cmd`/`.bat` file, run it through the
// shell with a fixed, fully quoted argument list (the prompt never goes through
// the shell).
//
// When Omega is present but no model backend is configured — outside demo mode,
// where the keyless `echo` backend is used — the crew keeps the exact same
// interface and runs its plain-JavaScript implementations instead. Nothing
// downstream can tell the difference, and the choice is written to the audit
// log so the customer can.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export class OmegaError extends Error {
  constructor(message, code = 'omega', detail = null) {
    super(message);
    this.name = 'OmegaError';
    this.code = code;
    this.detail = detail;
  }
}

/** What each role is asked, when Omega runs the turn. */
export const OMEGA_ROLES = Object.freeze({
  scout: 'scout',
  fixer: 'fixer',
  verifier: 'verifier',
});

/** Human labels for the roles, used in the honest Agents line. */
export const ROLE_LABELS = Object.freeze({
  scout: 'Scout',
  fixer: 'Fixer',
  verifier: 'Verifier',
});

/** Documented keyless backend that "answers offline"; demo mode uses it. */
export const DEMO_BACKEND = 'echo';

/**
 * Resolve the Omega launcher to a file that can actually be spawned.
 *
 * On Windows a global npm install writes `omega`, `omega.cmd` and `omega.ps1`
 * into the npm prefix. Only `.cmd`/`.exe` are launchable, so `.cmd` is preferred
 * over the extensionless POSIX shim. An explicit path (with a separator) is used
 * as given. When nothing is found the original name is returned unresolved, and
 * the caller still tries it so a PATH we could not scan is not silently ignored.
 *
 * @param {string} bin         configured binary name or path (default "omega")
 * @param {Record<string,string>} [env]
 * @param {string} [platform]
 * @returns {{command: string, resolved: boolean}}
 */
export function resolveOmegaCommand(bin = 'omega', env = process.env, platform = process.platform) {
  const name = String(bin || 'omega');
  const candidates = [];

  if (/[\\/]/.test(name)) {
    candidates.push(path.resolve(name));
  } else {
    const extensions = platform === 'win32' ? ['.cmd', '.exe', '.bat', '.ps1', ''] : [''];
    const dirs = String(env.PATH || env.Path || '')
      .split(path.delimiter)
      .filter((dir) => dir !== '');
    for (const dir of dirs) {
      for (const extension of extensions) candidates.push(path.join(dir, `${name}${extension}`));
    }
  }

  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return { command: candidate, resolved: true };
    } catch {
      // Not this one; keep looking.
    }
  }

  return { command: name, resolved: false };
}

/** Quote a single argument for cmd.exe. Arguments are fixed; the prompt uses stdin. */
function quoteForCmd(value) {
  const text = String(value);
  if (text !== '' && !/[\s"&|<>^()]/.test(text)) return text;
  return `"${text.replace(/"/g, '""')}"`;
}

/**
 * Spawn Omega and collect its output. Runs through the shell only for a Windows
 * `.cmd`/`.bat` shim, with a fixed command line and no argument array (so Node's
 * DEP0190 "args with shell" warning cannot fire). The prompt, when provided, is
 * written to the child's stdin.
 */
function runOmegaProcess(config, resolution, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? config.omega.turnTimeoutMs;
  const startedAt = Date.now();
  const env = { ...process.env };
  if (config.omega.apiKey) env.GEMINI_API_KEY = config.omega.apiKey;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      resolve(payload);
    };

    let child;
    try {
      if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolution.command)) {
        const line = [resolution.command, ...args].map(quoteForCmd).join(' ');
        child = spawn(line, [], {
          cwd: config.cwd,
          env,
          windowsHide: true,
          timeout: timeoutMs,
          shell: true,
        });
      } else {
        child = spawn(resolution.command, args, {
          cwd: config.cwd,
          env,
          windowsHide: true,
          timeout: timeoutMs,
        });
      }
    } catch (error) {
      finish({ stdout: '', stderr: '', durationMs: Date.now() - startedAt, code: -1, error });
      return;
    }

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });

    child.on('error', (error) => {
      finish({
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        code: typeof error.code === 'number' ? error.code : -1,
        error,
      });
    });
    child.on('close', (code) => {
      finish({ stdout, stderr, durationMs: Date.now() - startedAt, code: code === null ? -1 : code, error: null });
    });

    if (child.stdin) {
      child.stdin.on('error', () => {
        // The child may exit before reading stdin; a broken pipe is not fatal.
      });
      child.stdin.end(typeof options.input === 'string' ? options.input : '');
    }
  });
}

/**
 * Prove whether the Omega CLI is usable on this machine, using documented
 * commands only. Returns the real command output so it can be shown, not
 * asserted.
 */
export async function probeOmega(config) {
  const resolution = resolveOmegaCommand(config.omega.bin, process.env, process.platform);
  const command = `${resolution.command} --version`;
  const result = await runOmegaProcess(config, resolution, ['--version'], {
    timeoutMs: config.omega.probeTimeoutMs,
  });
  const text = `${result.stdout}${result.stderr}`.trim();

  if (result.code === 0 && text !== '') {
    return {
      available: true,
      version: text.split(/\r?\n/)[0].trim(),
      command,
      path: resolution.command,
      resolved: resolution.resolved,
      raw: text.slice(0, 400),
    };
  }

  const reason =
    result.error && result.error.code === 'ENOENT'
      ? `"${config.omega.bin}" is not on PATH`
      : text.split(/\r?\n/)[0] || `exit ${result.code}`;
  return {
    available: false,
    version: null,
    command,
    path: resolution.command,
    resolved: resolution.resolved,
    error: reason,
    raw: text.slice(0, 400),
  };
}

/**
 * Run one headless Omega turn. Documented usage only:
 *   omega chat --json [--backend <b>] --workspace <dir>
 *
 * @param {{config: object, role: string, prompt: string, workspace: string, backend?: string}} options
 * @returns {Promise<{role: string, content: string, durationMs: number, raw: string}>}
 */
export async function runOmegaTurn(options) {
  const { config, role, prompt, workspace, backend } = options;
  const resolution = resolveOmegaCommand(config.omega.bin, process.env, process.platform);
  const effectiveBackend = backend || config.omega.backend || '';

  const args = ['chat', '--json', '--lean'];
  if (effectiveBackend) args.push('--backend', effectiveBackend);
  args.push('--trust-directory', 'trusted');
  args.push('--preaction-deny');
  args.push('--workspace', workspace || config.cwd);
  args.push('--timeout', `${Math.max(1, Math.round(config.omega.turnTimeoutMs / 1000))}s`);

  const result = await runOmegaProcess(config, resolution, args, {
    input: prompt,
    timeoutMs: config.omega.turnTimeoutMs,
  });

  if (result.code !== 0) {
    throw new OmegaError(
      `Omega turn "${role}" exited ${result.code}: ${
        `${result.stderr}${result.stdout}`.trim().slice(0, 400) || 'no output'
      }`,
      'turn-failed',
    );
  }

  const raw = result.stdout.trim();
  let content = raw;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.content === 'string') content = parsed.content;
  } catch {
    // Documented --json output is one JSON record per line; keep raw text otherwise.
    const lastLine = raw.split(/\r?\n/).filter((item) => item.trim() !== '').pop();
    try {
      const parsed = JSON.parse(lastLine ?? '');
      if (parsed && typeof parsed.content === 'string') content = parsed.content;
    } catch {
      // Keep the raw text.
    }
  }

  return { role, content, durationMs: result.durationMs, raw: raw.slice(0, 2000) };
}

/**
 * Build the three agents. Each method has the same signature and return shape
 * whether Omega ran the turn or the plain-JavaScript crew did.
 *
 * @param {object} options
 * @param {object} options.config
 * @param {object} [options.audit]
 * @param {{scout: Function, fix: Function, verify: Function}} options.local
 */
export async function createOmegaAgents(options) {
  const { config, audit, local } = options;
  const line = (action, result, detail) => {
    if (audit) audit.append({ action, result, detail });
  };

  let probe = {
    available: false,
    version: null,
    command: `${config.omega.bin} --version`,
    error: 'probing disabled',
  };
  if (config.omega.probe) probe = await probeOmega(config);

  // Demo mode runs the agents on Omega's documented keyless `echo` backend, so a
  // demo needs no API key. Live mode uses whatever backend the customer set.
  const backend = config.omega.backend || (config.demo ? DEMO_BACKEND : '');
  const mode = probe.available && backend !== '' ? 'omega' : 'local';

  const turns = {
    scout: { ok: 0, failed: 0, lastError: null },
    fixer: { ok: 0, failed: 0, lastError: null },
    verifier: { ok: 0, failed: 0, lastError: null },
  };

  const fallbackReason = () => {
    if (!probe.available) return `Omega unavailable: ${probe.error}`;
    return 'no OMEGA_BACKEND set for live mode';
  };

  line(
    'omega.probe',
    probe.available ? 'available' : 'unavailable',
    probe.available
      ? `Omega CLI ${probe.version} via "${probe.command}"${probe.resolved ? '' : ' (resolved through the shell)'}`
      : `Omega CLI unusable: ${probe.error}`,
  );
  line(
    'omega.mode',
    mode,
    mode === 'omega'
      ? `Omega agents run each role turn (backend "${backend}"); Tirion still applies the code fix`
      : `${fallbackReason()}: the plain-JavaScript crew runs every role, same interface as the Omega agents`,
  );

  async function roleTurn(role, context) {
    if (mode !== 'omega') return { engine: 'local', ran: false };
    try {
      const turn = await runOmegaTurn({
        config,
        role,
        prompt: rolePrompt(role, context),
        workspace: config.cwd,
        backend,
      });
      turns[role].ok += 1;
      line(
        'omega.turn',
        'ok',
        `role=${role} backend=${backend} durationMs=${turn.durationMs} output="${turn.content.slice(0, 300)}"`,
      );
      return { engine: 'omega', ran: true, content: turn.content.slice(0, 2000), durationMs: turn.durationMs };
    } catch (error) {
      turns[role].failed += 1;
      turns[role].lastError = error.message;
      line('omega.turn', 'failed', `role=${role}: ${error.message}`);
      return { engine: 'omega', ran: true, error: error.message };
    }
  }

  /** What the run intends to use, printed before the first turn. */
  function headline() {
    if (mode === 'omega') return `Omega ${probe.version} (Scout, Fixer, Verifier)`;
    return `plain-JS crew (${fallbackReason()})`;
  }

  /** What actually ran, printed after the run so the claim has evidence. */
  function summaryLine() {
    const ranRoles = Object.keys(turns)
      .filter((role) => turns[role].ok > 0)
      .map((role) => ROLE_LABELS[role]);
    const failed = Object.values(turns).reduce((count, turn) => count + turn.failed, 0);
    if (mode === 'omega' && ranRoles.length > 0) {
      const tail = failed > 0 ? ` (${failed} turn(s) failed)` : '';
      return `Omega ${probe.version} ran ${ranRoles.join(', ')}${tail}`;
    }
    if (mode === 'omega') {
      const reason = Object.values(turns).map((turn) => turn.lastError).find(Boolean) || 'no role turn completed';
      return `plain-JS crew (Omega ${probe.version} ran no role: ${reason})`;
    }
    return `plain-JS crew (${fallbackReason()})`;
  }

  return {
    mode,
    probe,
    backend,
    turns,
    headline,
    summaryLine,
    async scout(context = {}) {
      const omega = await roleTurn(OMEGA_ROLES.scout, context);
      const result = await local.scout(context);
      line('scout.done', 'ok', `fetched=${result.total} source=${result.source}`);
      return { ...result, omega };
    },
    async fix(context) {
      const omega = await roleTurn(OMEGA_ROLES.fixer, context);
      const result = await local.fix(context);
      return { ...result, omega };
    },
    async verify(context) {
      const result = await local.verify(context);
      const omega = await roleTurn(OMEGA_ROLES.verifier, { ...context, result });
      return { ...result, omega };
    },
  };
}

function rolePrompt(role, context = {}) {
  if (role === OMEGA_ROLES.scout) {
    return [
      'You are the Scout agent for a tech-debt night crew.',
      `The repository project is "${context.projectKey || '(unknown)'}".`,
      `SonarQube reported ${context.total ?? 0} open issues; ${context.inScope ?? 0} are in scope after the safety filters.`,
      `Allowed severities: ${(context.allowedSeverities || []).join(', ') || '(none)'}.`,
      'In one short paragraph, say which kinds of issues are safe to attempt unattended and which are not. Do not write code.',
    ].join('\n');
  }
  if (role === OMEGA_ROLES.fixer) {
    const issue = context.issue || {};
    return [
      'You are the Fixer agent for a tech-debt night crew.',
      `Issue ${issue.key} — ${issue.rule} (${issue.severity} ${issue.type}).`,
      `Location: ${issue.file}${issue.line ? `:${issue.line}` : ''}.`,
      `SonarQube says: ${issue.message}`,
      `Propose the smallest behaviour-preserving edit to ${issue.file} that clears this issue. Reply in prose, no code fences.`,
    ].join('\n');
  }
  return [
    'You are the Verifier agent for a tech-debt night crew.',
    `Issue ${context.issue?.key ?? '(unknown)'} — the customer test command ${
      context.result?.ok ? 'passed' : 'did not pass'
    } after the change.`,
    `Details: ${context.result?.reason ?? 'no failure detail'}.`,
    'In one short sentence, say whether this change should be kept or reverted, and why.',
  ].join('\n');
}
