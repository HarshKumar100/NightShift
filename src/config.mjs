// Tech Debt Night Crew - configuration.
//
// All customer-specific values come from the environment (or a .env file).
// Nothing about a particular customer is hardcoded here. Secrets are never
// echoed back: ConfigError messages and config.summary() name the variable,
// never its value.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Repository root of the deployed agent (the folder that holds src/). */
export const PACKAGE_ROOT = path.resolve(HERE, '..');

/** SonarQube severity ranking, lowest first. */
export const SEVERITY_ORDER = Object.freeze({
  INFO: 1,
  MINOR: 2,
  MAJOR: 3,
  CRITICAL: 4,
  BLOCKER: 5,
});

export const KNOWN_SEVERITIES = Object.freeze(Object.keys(SEVERITY_ORDER));
export const KNOWN_TYPES = Object.freeze([
  'BUG',
  'CODE_SMELL',
  'VULNERABILITY',
  'SECURITY_HOTSPOT',
]);

/**
 * Severities the crew refuses to touch until the customer has seen a few clean
 * runs. Fixing these blind is how an autonomous agent loses a customer.
 */
export const UNTRUSTED_SEVERITIES = Object.freeze(['CRITICAL', 'BLOCKER']);

export const DEFAULT_ALLOWED_SEVERITIES = Object.freeze(['MINOR', 'MAJOR']);
export const DEFAULT_ISSUE_TYPES = Object.freeze(['BUG', 'CODE_SMELL', 'VULNERABILITY']);
export const DEFAULT_EXCLUDED_RULES = Object.freeze(['javascript:S8786']);

/** Safe first-run defaults: small, slow, dry-run friendly. */
export const SAFE_DEFAULTS = Object.freeze({
  severityFloor: 'MINOR',
  allowedSeverities: DEFAULT_ALLOWED_SEVERITIES,
  issueTypes: DEFAULT_ISSUE_TYPES,
  excludedRules: DEFAULT_EXCLUDED_RULES,
  allowUnsafeSeverities: false,
  maxFixesPerRun: 3,
  maxMinutesPerRun: 20,
  maxFilesPerFix: 1,
  verifyTimeoutMs: 120000,
  tirionTimeoutMs: 600000,
  tirionAccess: 'workspace',
  tirionMaxModelRequests: 12,
  runsDir: 'runs',
});

export class ConfigError extends Error {
  constructor(message, details = []) {
    super(message);
    this.name = 'ConfigError';
    this.details = details.filter(Boolean);
  }
}

/** Minimal .env reader: KEY=value, optional quotes, # comments. */
export function parseEnvText(text) {
  const parsed = {};
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    const quoted =
      (value.startsWith('"') && value.endsWith('"') && value.length > 1) ||
      (value.startsWith("'") && value.endsWith("'") && value.length > 1);
    if (quoted) {
      value = value.slice(1, -1);
    } else {
      const comment = value.indexOf(' #');
      if (comment !== -1) value = value.slice(0, comment).trim();
    }
    parsed[key] = value;
  }
  return parsed;
}

/**
 * Read a .env file and return an env object. Real environment variables win,
 * so a shell export always beats the file.
 */
export function loadEnvFile(filePath, base = process.env) {
  if (!fs.existsSync(filePath)) return { ...base };
  const fromFile = parseEnvText(fs.readFileSync(filePath, 'utf8'));
  return { ...fromFile, ...base };
}

function readString(env, key, fallback) {
  const value = env[key];
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  return String(value).trim();
}

function readBool(env, key, fallback) {
  const raw = readString(env, key, undefined);
  if (raw === undefined) return fallback;
  const value = raw.toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  throw new ConfigError(`${key} must be a boolean (true/false), received "${raw}".`);
}

function readInt(env, key, fallback) {
  const raw = readString(env, key, undefined);
  if (raw === undefined) return fallback;
  if (!/^-?\d+$/.test(raw)) {
    throw new ConfigError(`${key} must be a whole number, received "${raw}".`);
  }
  return Number.parseInt(raw, 10);
}

function readList(env, key, fallback) {
  const raw = readString(env, key, undefined);
  if (raw === undefined) return [...fallback];
  const items = raw
    .split(',')
    .map((item) => item.trim().toUpperCase())
    .filter((item) => item !== '');
  return items.length > 0 ? items : [...fallback];
}

function readRuleList(env, key, fallback) {
  const value = env[key];
  if (value === undefined || value === null) return [...fallback];
  const raw = String(value).trim();
  if (raw === '') return [];
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

export function severityRank(severity) {
  return SEVERITY_ORDER[String(severity || '').toUpperCase()] ?? 0;
}

function assertKnown(report, key, values, known) {
  for (const value of values) {
    if (!known.includes(value)) {
      report.push(`${key} contains unknown value "${value}". Known values: ${known.join(', ')}.`);
    }
  }
}

/**
 * Build the run configuration.
 *
 * @param {object} [options]
 * @param {Record<string,string>} [options.env] environment to read (defaults to process.env merged with .env)
 * @param {string} [options.cwd] working directory the crew operates on
 * @param {boolean} [options.demo] force demo mode (no SonarQube calls)
 * @param {boolean} [options.dryRun] force dry-run mode (nothing is written)
 * @param {boolean} [options.strict] non-zero exit when a fix fails verification
 */
export function loadConfig(options = {}) {
  const cwd = path.resolve(options.cwd || PACKAGE_ROOT);
  const envPath = options.envPath || path.join(cwd, '.env');
  const env = options.env ? { ...options.env } : loadEnvFile(envPath);

  const demo = Boolean(options.demo ?? readBool(env, 'DEMO_MODE', false));
  const dryRun = Boolean(options.dryRun);
  const strict = Boolean(options.strict ?? readBool(env, 'STRICT_MODE', false));

  const severityFloor = readString(env, 'SEVERITY_FLOOR', SAFE_DEFAULTS.severityFloor).toUpperCase();
  const allowedSeverities = readList(env, 'ALLOWED_SEVERITIES', SAFE_DEFAULTS.allowedSeverities);
  const issueTypes = readList(env, 'ISSUE_TYPES', SAFE_DEFAULTS.issueTypes);
  const excludedRules = readRuleList(env, 'EXCLUDED_RULES', SAFE_DEFAULTS.excludedRules);
  const allowUnsafeSeverities = readBool(
    env,
    'ALLOW_UNSAFE_SEVERITIES',
    SAFE_DEFAULTS.allowUnsafeSeverities,
  );

  const config = {
    cwd,
    demo,
    dryRun,
    strict,
    envPath,
    runsDir: path.resolve(cwd, readString(env, 'RUNS_DIR', SAFE_DEFAULTS.runsDir)),
    sonar: {
      url: readString(env, 'SONAR_URL', '').replace(/\/+$/, ''),
      token: readString(env, 'SONAR_TOKEN', ''),
      organization: readString(env, 'SONAR_ORG', ''),
      projectKey: readString(env, 'SONAR_PROJECT_KEY', ''),
      authScheme: readString(env, 'SONAR_AUTH_SCHEME', 'bearer').toLowerCase(),
      branch: readString(env, 'SONAR_BRANCH', ''),
      pageSize: readInt(env, 'SONAR_PAGE_SIZE', 100),
      timeoutMs: readInt(env, 'SONAR_TIMEOUT_MS', 30000),
    },
    filters: {
      severityFloor,
      allowedSeverities,
      issueTypes,
      excludedRules,
      allowUnsafeSeverities,
    },
    budgets: {
      maxFixesPerRun: readInt(env, 'MAX_FIXES_PER_RUN', SAFE_DEFAULTS.maxFixesPerRun),
      maxMinutesPerRun: readInt(env, 'MAX_MINUTES_PER_RUN', SAFE_DEFAULTS.maxMinutesPerRun),
      maxFilesPerFix: readInt(env, 'MAX_FILES_PER_FIX', SAFE_DEFAULTS.maxFilesPerFix),
    },
    models: {
      primary: readString(env, 'PRIMARY_MODEL', 'gemini-3.5-flash-lite'),
      fallback: readString(env, 'FALLBACK_MODEL', 'qwen2.5-coder:7b'),
      ollamaUrl: readString(env, 'OLLAMA_URL', 'http://127.0.0.1:11434'),
    },
    omega: {
      bin: readString(env, 'OMEGA_BIN', 'omega'),
      backend: readString(env, 'OMEGA_BACKEND', ''),
      // Optional model key, passed to the Omega child as GEMINI_API_KEY when set.
      // Read from the environment or .env; never logged (see secretsOf).
      apiKey: readString(env, 'GEMINI_API_KEY', ''),
      probe: readBool(env, 'OMEGA_PROBE', true),
      probeTimeoutMs: readInt(env, 'OMEGA_PROBE_TIMEOUT_MS', 20000),
      turnTimeoutMs: readInt(env, 'OMEGA_TURN_TIMEOUT_MS', 300000),
    },
    tirion: {
      bin: readString(env, 'TIRION_BIN', 'tirion'),
      timeoutMs: readInt(env, 'TIRION_TIMEOUT_MS', SAFE_DEFAULTS.tirionTimeoutMs),
      access: readString(env, 'TIRION_ACCESS', SAFE_DEFAULTS.tirionAccess),
      maxModelRequests: readInt(
        env,
        'TIRION_MAX_MODEL_REQUESTS',
        SAFE_DEFAULTS.tirionMaxModelRequests,
      ),
      allowTools: readString(env, 'TIRION_ALLOW_TOOLS', ''),
      denyTools: readString(env, 'TIRION_DENY_TOOLS', ''),
    },
    verify: {
      command: readString(
        env,
        'VERIFY_COMMAND',
        demo ? 'node --test sample-target/test/order-utils.test.mjs' : 'npm test',
      ),
      timeoutMs: readInt(env, 'VERIFY_TIMEOUT_MS', SAFE_DEFAULTS.verifyTimeoutMs),
    },
  };

  const problems = [];

  assertKnown(problems, 'SEVERITY_FLOOR', [severityFloor], KNOWN_SEVERITIES);
  assertKnown(problems, 'ALLOWED_SEVERITIES', allowedSeverities, KNOWN_SEVERITIES);
  assertKnown(problems, 'ISSUE_TYPES', issueTypes, KNOWN_TYPES);

  if (!KNOWN_SEVERITIES.includes(severityFloor)) {
    // already reported above
  }

  const unsafeChosen = allowedSeverities.filter((severity) =>
    UNTRUSTED_SEVERITIES.includes(severity),
  );
  if (unsafeChosen.length > 0 && !allowUnsafeSeverities) {
    problems.push(
      `ALLOWED_SEVERITIES includes ${unsafeChosen.join(', ')}. The crew starts with MINOR and MAJOR only ` +
        `until the customer has seen clean runs. Set ALLOW_UNSAFE_SEVERITIES=true to opt in knowingly.`,
    );
  }

  for (const [key, value, min, max] of [
    ['MAX_FIXES_PER_RUN', config.budgets.maxFixesPerRun, 1, 50],
    ['MAX_MINUTES_PER_RUN', config.budgets.maxMinutesPerRun, 1, 600],
    ['MAX_FILES_PER_FIX', config.budgets.maxFilesPerFix, 1, 5],
    ['VERIFY_TIMEOUT_MS', config.verify.timeoutMs, 1000, 3600000],
    ['TIRION_TIMEOUT_MS', config.tirion.timeoutMs, 1000, 3600000],
    ['TIRION_MAX_MODEL_REQUESTS', config.tirion.maxModelRequests, 1, 200],
    ['SONAR_PAGE_SIZE', config.sonar.pageSize, 1, 500],
    ['SONAR_TIMEOUT_MS', config.sonar.timeoutMs, 1000, 300000],
  ]) {
    if (!Number.isFinite(value) || value < min || value > max) {
      problems.push(`${key} must be between ${min} and ${max}, received ${value}.`);
    }
  }

  if (!['bearer', 'basic'].includes(config.sonar.authScheme)) {
    problems.push(`SONAR_AUTH_SCHEME must be "bearer" or "basic", received "${config.sonar.authScheme}".`);
  }

  if (!config.demo) {
    if (config.sonar.url === '') {
      problems.push('SONAR_URL is required when DEMO_MODE=false.');
    } else if (!/^https?:\/\//i.test(config.sonar.url)) {
      problems.push('SONAR_URL must start with http:// or https://.');
    }
    if (config.sonar.token === '') {
      problems.push('SONAR_TOKEN is required when DEMO_MODE=false (the value is never logged).');
    }
    if (config.sonar.projectKey === '') {
      problems.push('SONAR_PROJECT_KEY is required when DEMO_MODE=false.');
    }
  }

  if (config.verify.command === '') {
    problems.push('VERIFY_COMMAND is required. Point it at the customer test command, for example "npm test".');
  }
  if (config.tirion.bin === '') {
    problems.push('TIRION_BIN is required (path to the Tirion CLI).');
  }
  if (config.omega.bin === '') {
    problems.push('OMEGA_BIN is required (path to the Omega CLI).');
  }
  if (config.models.primary === '') {
    problems.push('PRIMARY_MODEL is required.');
  }

  if (problems.length > 0) {
    throw new ConfigError('Configuration is not usable. Fix the following and retry.', problems);
  }

  config.summary = () => ({
    cwd: config.cwd,
    demo: config.demo,
    dryRun: config.dryRun,
    strict: config.strict,
    runsDir: config.runsDir,
    sonar: {
      url: config.sonar.url || '(unset)',
      organization: config.sonar.organization || '(unset)',
      projectKey: config.sonar.projectKey || '(unset)',
      branch: config.sonar.branch || '(default branch)',
      authScheme: config.sonar.authScheme,
      pageSize: config.sonar.pageSize,
      token: config.sonar.token ? '(set, never logged)' : '(unset)',
    },
    filters: { ...config.filters },
    budgets: { ...config.budgets },
    models: { ...config.models },
    omega: {
      bin: config.omega.bin,
      backend: config.omega.backend || '(profile default)',
      apiKey: config.omega.apiKey ? '(set, never logged)' : '(unset)',
      probe: config.omega.probe,
      probeTimeoutMs: config.omega.probeTimeoutMs,
      turnTimeoutMs: config.omega.turnTimeoutMs,
    },
    tirion: { ...config.tirion, allowTools: config.tirion.allowTools, denyTools: config.tirion.denyTools },
    verify: { ...config.verify },
  });

  return config;
}

/** Replace known secret values with a marker before anything is written down. */
export function redact(text, secrets = []) {
  let output = String(text ?? '');
  for (const secret of secrets) {
    if (!secret || String(secret).length < 4) continue;
    output = output.split(String(secret)).join('[redacted]');
  }
  return output;
}

/** Collect the values that must never appear in a log, report or audit line. */
export function secretsOf(config) {
  return [config?.sonar?.token, config?.omega?.apiKey].filter(Boolean);
}
