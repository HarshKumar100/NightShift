// Scout: fetch the customer's SonarQube issues and decide which ones the crew is
// even allowed to look at.
//
// Two sources: the real SonarQube Web API (/api/issues/search, paginated) and
// the demo set in demo-issues.mjs. Both come out in the same normalized shape,
// so every stage after this one is source-agnostic.

import fs from 'node:fs';
import path from 'node:path';

import { severityRank } from './config.mjs';
import { demoIssues } from './demo-issues.mjs';
import { parseEffort } from './rank.mjs';

/** Path prefixes the crew never touches, whatever SonarQube reports. */
export const EXCLUDED_PATH_PREFIXES = ['node_modules/', 'dist/', 'build/', 'coverage/', 'vendor/'];

export class ScoutError extends Error {
  constructor(message, code = 'scout', details = []) {
    super(message);
    this.name = 'ScoutError';
    this.code = code;
    this.details = details.filter(Boolean);
  }
}

function splitComponent(component) {
  const value = String(component ?? '');
  const separator = value.indexOf(':');
  return separator === -1 ? value : value.slice(separator + 1);
}

/** Turn a raw SonarQube issue into the shape the rest of the crew uses. */
export function normalizeIssue(raw) {
  const effortText = String(raw.effort ?? raw.debt ?? '');
  return {
    key: String(raw.key ?? ''),
    rule: String(raw.rule ?? ''),
    severity: String(raw.severity ?? '').toUpperCase(),
    type: String(raw.type ?? '').toUpperCase(),
    component: String(raw.component ?? ''),
    project: String(raw.project ?? ''),
    file: splitComponent(raw.component),
    line: raw.line ?? raw.textRange?.startLine ?? null,
    message: String(raw.message ?? ''),
    effort: effortText,
    effortMinutes: parseEffort(effortText),
    status: String(raw.status ?? ''),
    raw,
  };
}

function buildHeaders(config) {
  if (config.sonar.authScheme === 'basic') {
    const encoded = Buffer.from(`${config.sonar.token}:`, 'utf8').toString('base64');
    return { accept: 'application/json', authorization: `Basic ${encoded}` };
  }
  return { accept: 'application/json', authorization: `Bearer ${config.sonar.token}` };
}

async function sonarSearch(config, page) {
  const url = new URL(`${config.sonar.url}/api/issues/search`);
  url.searchParams.set('componentKeys', config.sonar.projectKey);
  url.searchParams.set('resolved', 'false');
  url.searchParams.set('severities', config.filters.allowedSeverities.join(','));
  url.searchParams.set('types', config.filters.issueTypes.join(','));
  url.searchParams.set('ps', String(config.sonar.pageSize));
  url.searchParams.set('p', String(page));
  if (config.sonar.organization) url.searchParams.set('organization', config.sonar.organization);
  if (config.sonar.branch) url.searchParams.set('branch', config.sonar.branch);

  let response;
  try {
    response = await fetch(url, {
      headers: buildHeaders(config),
      signal: AbortSignal.timeout(config.sonar.timeoutMs),
      redirect: 'error',
    });
  } catch (error) {
    throw new ScoutError(
      `Could not reach SonarQube at ${config.sonar.url} (${error.name === 'TimeoutError' ? 'timeout' : error.message}).`,
      'network',
    );
  }

  if (response.status === 401) {
    throw new ScoutError(
      'SonarQube rejected the token (HTTP 401). Check SONAR_TOKEN and SONAR_AUTH_SCHEME. The token value is never logged.',
      'auth',
    );
  }
  if (response.status === 403) {
    throw new ScoutError(
      'SonarQube refused the request (HTTP 403). The token needs Browse permission on the project.',
      'auth',
    );
  }
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new ScoutError(
      `SonarQube answered HTTP ${response.status} for ${url.pathname}.`,
      'http',
      [body.slice(0, 300)],
    );
  }

  let payload;
  try {
    payload = await response.json();
  } catch (error) {
    throw new ScoutError(`SonarQube sent a body that is not JSON: ${error.message}`, 'malformed');
  }
  if (!Array.isArray(payload.issues)) {
    throw new ScoutError(
      'SonarQube sent a body without an "issues" array. Check that SONAR_PROJECT_KEY exists and that you reached a SonarQube API endpoint.',
      'malformed',
    );
  }
  return payload;
}

/**
 * Fetch every issue in scope, page by page.
 *
 * @param {object} config
 * @returns {Promise<{issues: Array<object>, total: number, pages: number, source: string}>}
 */
export async function fetchIssues(config) {
  if (config.demo) {
    const raw = demoIssues({ projectKey: 'demo_storefront' });
    return {
      issues: raw.map(normalizeIssue),
      total: raw.length,
      pages: 1,
      source: 'demo',
    };
  }

  const collected = [];
  let total = 0;
  let page = 1;
  const maxPages = 40;

  while (page <= maxPages) {
    const payload = await sonarSearch(config, page);
    total = Number.isFinite(payload.total) ? payload.total : collected.length + payload.issues.length;
    collected.push(...payload.issues.map(normalizeIssue));
    const pageSize = Number.isFinite(payload.ps) && payload.ps > 0 ? payload.ps : config.sonar.pageSize;
    if (payload.issues.length === 0 || page * pageSize >= total) break;
    page += 1;
  }

  return { issues: collected, total, pages: page, source: 'sonarqube' };
}

/**
 * Apply the trust guardrails to the fetched issues.
 *
 * @returns {{accepted: Array<object>, rejected: Array<{issue: object, code: string, reason: string}>}}
 */
export function applyScopeFilters(issues, config) {
  const accepted = [];
  const rejected = [];
  const { allowedSeverities, issueTypes, severityFloor, excludedRules = [] } = config.filters;
  const floor = severityRank(severityFloor);

  for (const issue of issues) {
    const reject = (code, reason) => rejected.push({ issue, code, reason });

    const ruleExcluded = excludedRules.some(
      (rule) => String(rule).toUpperCase() === String(issue.rule).toUpperCase(),
    );
    if (ruleExcluded) {
      reject(
        'excluded-rule',
        `rule excluded by policy (${issue.rule}); regex rewrite can change behaviour; needs manual review`,
      );
      continue;
    }
    if (EXCLUDED_PATH_PREFIXES.some((prefix) => issue.file.startsWith(prefix))) {
      reject('excluded-path', `file path starts with an excluded prefix (${EXCLUDED_PATH_PREFIXES.join(', ')})`);
      continue;
    }
    if (issue.file === '') {
      reject('no-file', 'SonarQube reported no file for this issue, so there is nothing safe to change');
      continue;
    }

    const absolute = path.resolve(config.cwd, issue.file);
    if (!absolute.startsWith(config.cwd + path.sep)) {
      reject('outside-repo', `resolved path ${absolute} is outside the repository root`);
      continue;
    }
    if (!fs.existsSync(absolute)) {
      reject('file-not-found', `file ${issue.file} is not in the working tree`);
      continue;
    }

    if (!issueTypes.includes(issue.type)) {
      reject('type-not-allowed', `issue type ${issue.type} is outside ISSUE_TYPES (${issueTypes.join(', ')})`);
      continue;
    }
    if (!allowedSeverities.includes(issue.severity)) {
      reject(
        'severity-not-allowed',
        `${issue.severity} is outside ALLOWED_SEVERITIES (${allowedSeverities.join(', ')}) — the crew needs clean runs before it is allowed to touch these`,
      );
      continue;
    }
    if (severityRank(issue.severity) < floor) {
      reject('below-severity-floor', `${issue.severity} is below SEVERITY_FLOOR (${severityFloor})`);
      continue;
    }

    accepted.push(issue);
  }

  return { accepted, rejected };
}

/** Normalize issues so that identical issues from different pages count once. */
export function dedupeIssues(issues) {
  const seen = new Set();
  const unique = [];
  for (const issue of issues) {
    if (seen.has(issue.key)) continue;
    seen.add(issue.key);
    unique.push(issue);
  }
  return unique;
}
