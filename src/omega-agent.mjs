// Omega orchestration.
//
// The crew runs three roles: Scout (find what is worth fixing), Fixer (change
// one file) and Verifier (prove it). Omega hosts those agents.
//
// This module talks to Omega only through its documented headless entry point,
// verified against the installed CLI:
//
//   omega --version
//   omega chat --json [--backend <BACKEND>] --workspace <DIR> "<PROMPT>"
//
// When Omega is present but no model backend is configured — which is always
// true in demo mode — the crew keeps the exact same interface and runs its
// plain-JavaScript implementations instead. Nothing downstream can tell the
// difference, and the choice is written to the audit log so the customer can.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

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

async function run(config, args, timeoutMs) {
  const startedAt = Date.now();
  try {
    const result = await execFileAsync(config.omega.bin, args, {
      cwd: config.cwd,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env },
    });
    return { stdout: result.stdout ?? '', stderr: result.stderr ?? '', durationMs: Date.now() - startedAt, code: 0 };
  } catch (error) {
    return {
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? '',
      durationMs: Date.now() - startedAt,
      code: typeof error.code === 'number' ? error.code : -1,
      error,
    };
  }
}

/**
 * Prove whether the Omega CLI is usable on this machine, using documented
 * commands only. Returns the real command output so it can be shown, not
 * asserted.
 */
export async function probeOmega(config) {
  const command = `${config.omega.bin} --version`;
  const result = await run(config, ['--version'], config.omega.probeTimeoutMs);
  const text = `${result.stdout}${result.stderr}`.trim();
  if (result.code === 0 && text !== '') {
    return { available: true, version: text.split('\n')[0].trim(), command, raw: text };
  }
  const reason =
    result.error && result.error.code === 'ENOENT'
      ? `"${config.omega.bin}" is not on PATH`
      : text || `exit ${result.code}`;
  return { available: false, version: null, command, error: reason, raw: text };
}

/**
 * Run one headless Omega turn.
 *
 * @param {{config: object, role: string, prompt: string, workspace: string}} options
 * @returns {Promise<{role: string, content: string, durationMs: number, raw: object}>}
 */
export async function runOmegaTurn(options) {
  const { config, role, prompt, workspace } = options;
  const args = ['chat', '--json'];
  if (config.omega.backend) args.push('--backend', config.omega.backend);
  args.push('--workspace', workspace || config.cwd, prompt);

  const result = await run(config, args, config.omega.turnTimeoutMs);
  if (result.code !== 0) {
    throw new OmegaError(
      `Omega turn "${role}" exited ${result.code}: ${`${result.stderr}${result.stdout}`.trim().slice(0, 400) || 'no output'}`,
      'turn-failed',
    );
  }

  let content = result.stdout.trim();
  try {
    const parsed = JSON.parse(result.stdout);
    if (typeof parsed.content === 'string') content = parsed.content;
  } catch {
    // The documented --json shape is JSON; if it is not, keep the raw text.
  }

  return { role, content, durationMs: result.durationMs, raw: result.stdout.trim().slice(0, 2000) };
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

  let probe = { available: false, version: null, command: `${config.omega.bin} --version`, error: 'probing disabled' };
  if (config.omega.probe) probe = await probeOmega(config);

  const mode = probe.available && !config.demo && config.omega.backend ? 'omega' : 'local';

  line(
    'omega.probe',
    probe.available ? 'available' : 'unavailable',
    probe.available
      ? `Omega CLI ${probe.version} via "${probe.command}"`
      : `Omega CLI unusable: ${probe.error}`,
  );
  line(
    'omega.mode',
    mode,
    mode === 'omega'
      ? `Omega agents run each role turn with backend "${config.omega.backend}"; Tirion still applies the code fix`
      : 'Demo mode or no OMEGA_BACKEND set: the plain-JavaScript crew runs every role, same interface as the Omega agents',
  );

  async function roleTurn(role, context) {
    if (mode !== 'omega') return { engine: 'local', ran: false };
    try {
      const turn = await runOmegaTurn({ config, role, prompt: rolePrompt(role, context), workspace: config.cwd });
      line('omega.turn', 'ok', `role=${role} durationMs=${turn.durationMs} output="${turn.content.slice(0, 300)}"`);
      return { engine: 'omega', ran: true, content: turn.content.slice(0, 2000), durationMs: turn.durationMs };
    } catch (error) {
      line('omega.turn', 'failed', `role=${role}: ${error.message}`);
      return { engine: 'omega', ran: true, error: error.message };
    }
  }

  return {
    mode,
    probe,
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
