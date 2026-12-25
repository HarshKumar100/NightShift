// Append-only audit log.
//
// "If it is not in the log, it did not happen." One JSON object per line, one
// line per action, written with a single append syscall so a crash cannot leave
// a half-written record. Never truncated, never rewritten, never edited.

import fs from 'node:fs';
import path from 'node:path';

import { redact } from './config.mjs';

export const AUDIT_FILE = 'audit.jsonl';

export class AuditLog {
  /**
   * @param {string} runDir directory for this run
   * @param {{runId: string, secrets?: string[]}} options
   */
  constructor(runDir, options = {}) {
    this.runDir = runDir;
    this.runId = options.runId || path.basename(runDir);
    this.secrets = options.secrets || [];
    this.file = path.join(runDir, AUDIT_FILE);
    this.seq = 0;
    fs.mkdirSync(runDir, { recursive: true });
  }

  /**
   * Append one audit record.
   *
   * @param {object} entry
   * @param {string} entry.action what was attempted
   * @param {string} entry.result what happened
   * @param {string} [entry.issueKey] SonarQube issue key, when the action is issue-scoped
   * @param {string} [entry.file] file the action touched, when it touched one
   * @param {number} [entry.durationMs] how long it took
   * @param {string} [entry.detail] free text, redacted before it is written
   */
  append(entry) {
    const record = {
      ts: new Date().toISOString(),
      runId: this.runId,
      seq: this.seq += 1,
      action: String(entry.action ?? 'unknown'),
      issueKey: entry.issueKey === undefined || entry.issueKey === null ? null : String(entry.issueKey),
      file: entry.file === undefined || entry.file === null ? null : String(entry.file),
      result: String(entry.result ?? 'unknown'),
      durationMs: Number.isFinite(entry.durationMs) ? Math.max(0, Math.round(entry.durationMs)) : null,
      detail: entry.detail ? redact(String(entry.detail), this.secrets).slice(0, 4000) : null,
    };
    fs.appendFileSync(this.file, `${JSON.stringify(record)}\n`, 'utf8');
    return record;
  }
}

/** Read every audit record back. Used by the report and the tests. */
export function readAudit(file) {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, 'utf8');
  const records = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      records.push({ ts: null, runId: null, seq: null, action: 'unparsable', result: 'unparsable', raw: trimmed });
    }
  }
  return records;
}
