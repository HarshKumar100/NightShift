// Ranking. Pure functions only: no I/O, no mutation of the input.
//
// Order of the night: highest severity first (BLOCKER is never in scope for the
// first runs, see config), then the cheapest issue first, so a crash or a budget
// stop still leaves the customer with completed work rather than a half-finished
// refactor.

import { severityRank } from './config.mjs';

/** Effort used when SonarQube does not report one. Deliberately pessimistic. */
export const UNKNOWN_EFFORT_MINUTES = 240;

/**
 * Turn a SonarQube effort string into minutes.
 * Understands the documented SonarQube format: "1min", "5min", "1h", "2h30min".
 */
export function parseEffort(text) {
  const raw = String(text ?? '').trim();
  if (raw === '') return UNKNOWN_EFFORT_MINUTES;
  let minutes = 0;
  let matched = false;
  const dayMatch = raw.match(/(\d+)\s*d/i);
  const hourMatch = raw.match(/(\d+)\s*h/i);
  const minuteMatch = raw.match(/(\d+)\s*(?:min|m)\b/i);
  if (dayMatch) {
    minutes += Number.parseInt(dayMatch[1], 10) * 8 * 60;
    matched = true;
  }
  if (hourMatch) {
    minutes += Number.parseInt(hourMatch[1], 10) * 60;
    matched = true;
  }
  if (minuteMatch) {
    minutes += Number.parseInt(minuteMatch[1], 10);
    matched = true;
  }
  if (!matched) return UNKNOWN_EFFORT_MINUTES;
  return minutes > 0 ? minutes : 1;
}

function compareIssues(a, b) {
  const severityDelta = severityRank(b.severity) - severityRank(a.severity);
  if (severityDelta !== 0) return severityDelta;

  const effortDelta = a.effortMinutes - b.effortMinutes;
  if (effortDelta !== 0) return effortDelta;

  if (a.rule !== b.rule) return String(a.rule).localeCompare(String(b.rule));
  return String(a.key).localeCompare(String(b.key));
}

/**
 * Rank issues by severity, then effort, then rule and key for a stable order.
 *
 * @param {Array<object>} issues normalized issues
 * @param {{limit?: number}} [options]
 * @returns {Array<object>} a new, sorted array
 */
export function rankIssues(issues, options = {}) {
  const list = Array.isArray(issues) ? issues.slice() : [];
  const limit = Number.isFinite(options.limit) && options.limit >= 0 ? options.limit : null;
  list.sort(compareIssues);
  return limit === null ? list : list.slice(0, limit);
}

/** Human-readable reason for the position an issue got, used in the report. */
export function rankReason(issue, index) {
  return `rank #${index + 1}: severity ${issue.severity}, effort ${issue.effortMinutes}min`;
}
