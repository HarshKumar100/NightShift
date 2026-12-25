# Tech Debt Night Crew

An overnight agent that clears SonarQube tech debt in a repository without an
engineer watching it, and leaves a morning report you can audit.

This README is for the engineering lead who has to decide whether to point it at
a real repository. It describes what the agent does, the guardrails that keep it
inside the issue it was given, how to see it work before it touches anything,
and — honestly — what it does not yet do.

---

## 1. The problem

Your repository has hundreds of open SonarQube issues. Nobody fixes them, because
feature work always wins the prioritisation. The debt grows, the quality gate
fails, and every release gets a little slower. You want the backlog cleared
overnight, unattended, with a report you can trust in the morning — without
handing an AI agent the keys to your codebase.

The Night Crew is built around that last clause. The default mode shows you
everything it *would* do and changes nothing. The first runs only touch the
lowest-risk severities, one file at a time, and only keep a change if your own
test command still passes.

## 2. What it does, in order

For a single run:

1. **Scout** — fetches open issues from the SonarQube Web API
   (`/api/issues/search`, paginated), or the bundled sample issues in demo mode.
2. **Filter** — drops anything outside the trust guardrails (see §3) before it is
   even considered. Nothing above the allowed severities is ever attempted.
3. **Rank** — highest severity first, then cheapest effort first, so a crash or a
   budget stop still leaves you with finished work instead of a half-done
   refactor. Ranking is a pure function; it never touches the disk.
4. **Fix** — one issue at a time. Real mode runs the Tirion CLI headless against
   that one file; demo mode applies a deterministic, behaviour-preserving rewrite
   to the sample files so a `git diff` proves the crew really changed code.
5. **Verify** — runs *your* test command (`VERIFY_COMMAND`) after every single
   fix.
6. **Revert** — if the tests fail, the change is rolled back automatically and the
   issue is recorded as failed, with the reason. Then the crew moves on.
7. **Checkpoint** — the run state is written to `checkpoint.json` after every
   issue, atomically, so a killed process resumes instead of restarting.
8. **Stop** — on the fix budget, the time budget, an empty queue, or a signal.
   Whichever comes first.
9. **Report** — `report.md` and a self-contained `report.html` with what was
   fixed, what failed and why, what was skipped and why, the budget consumed, and
   a recommendation for the next run.

One bad issue never kills the run. Every failure is logged, reverted, and the
crew continues to the next issue.

### Omega and Tirion

- **Omega** (`@future-agi/omega`, pinned `1.12.0` via `npm view`) hosts the
  Scout / Fixer / Verifier roles. The crew talks to it only through its
  documented headless entry point: `omega --version` and
  `omega chat --json [--backend <BACKEND>] --workspace <DIR> "<PROMPT>"`.
  If the Omega CLI is not installed, or no backend is configured (always true in
  demo mode), the crew keeps the **exact same interface** and runs its
  plain-JavaScript Scout/Fixer/Verifier instead. That choice is written to the
  audit log and shown in the report, so you always know which engine ran.
- **Tirion** does the actual code edit in live mode, headless, via `execFile`.
  Every flag the crew passes is documented in `tirion --help`:
  `--prompt`, `--format result-json` (one aggregate JSON object, CI-friendly),
  `--cd`, `--access`, `--max-model-requests`, `--timeout`, `--quiet`,
  `--allow-tool` / `--deny-tool`. The crew additionally denies `Bash`,
  `WebFetch` and `WebSearch`, so a fix can read and edit the one file it was
  told about and nothing else.

## 3. Safety guardrails

These matter more than any feature, so they are on by default and hard to
disable:

- **Smallest possible change.** The fixer prompt says: change only this file,
  make the smallest edit that clears the issue, never change behaviour, never
  reformat unrelated lines, never rename public symbols. If the issue cannot be
  cleared safely, change nothing.
- **Trust ladder for severity.** Only `MINOR` and `MAJOR` are in scope by
  default. `CRITICAL` and `BLOCKER` are refused outright unless you set
  `ALLOW_UNSAFE_SEVERITIES=true` *and* list them in `ALLOWED_SEVERITIES`. The
  configuration refuses to start if you list them without the opt-in flag.
- **One file per fix.** `MAX_FILES_PER_FIX=1`. If a fix touches any file outside
  the issue's file, the entire change is reverted and the issue is recorded as
  *blocked (out-of-scope)*. The fixer proposes; the crew decides.
- **Behaviour is proven, not assumed.** Your test command runs after every fix.
  A non-zero exit reverts the fix.
- **Hard budget stops.** `MAX_FIXES_PER_RUN`, `MAX_MINUTES_PER_RUN` and
  `MAX_FILES_PER_FIX`. When a budget is hit the crew stops cleanly and reports,
  rather than pressing on.
- **Everything is auditable.** Append-only JSONL log (`audit.jsonl`): timestamp,
  issue key, file, action, result, duration. No line is ever rewritten. If it is
  not in the log, it did not happen.
- **Secrets stay secret.** Nothing about a customer is hardcoded — repo key,
  SonarQube URL, severity floor, budgets and models all come from the
  environment. The token is never echoed, never written to the audit log, and
  `.env` is gitignored.

## 4. See it work before it touches anything

The intended first step is always the dry run. It fetches, filters, ranks, and
prints exactly what it *would* do — including the diff it would apply — and
writes **nothing**: no `runs/` directory, no audit log, no checkpoint, no report.

```
npm run dry-run
```

It finishes with a proof that nothing changed: a SHA-256 hash of the working tree
before and after (identical) and `git status` before and after (identical).

The bundled demo is how you show the crew without giving it your credentials or
your code. `npm run demo` works on the two files in `sample-target/`, which are
committed in their current, issue-ridden state on purpose:

```
npm run demo
```

## 5. Install and run

Requirements: Node 20 or newer (developed and verified on Node 24). To use live
mode you also need the Tirion CLI on `PATH` (`TIRION_BIN` if it is elsewhere) and
the Omega CLI if you want the roles hosted by Omega.

```bash
git clone <this repo>
cd <this repo>
npm install                 # installs @future-agi/omega
cp .env.example .env        # then edit .env
```

Then, in order of least to most trust:

```bash
npm run dry-run             # show what would happen, change nothing
npm run demo                # really fix the sample files, prove it with git diff
npm test                    # the crew's own unit tests
node src/index.mjs          # live mode against your SonarQube project
node src/index.mjs --resume runs/<run-dir>   # continue a previous run
```

Exit codes: `0` success, `1` configuration or scout/checkpoint error (or a
failed fix when `STRICT_MODE=true`), `2` usage error.

## 6. Configuration (`/.env`)

Copy `.env.example` to `.env`. Everything is per-customer and lives here; nothing
is hardcoded. Shell exports override the file, so CI can inject values.

| Variable | Default | Meaning |
| --- | --- | --- |
| `DEMO_MODE` | `false` | `true` uses the bundled sample issues and never calls SonarQube. |
| `SONAR_URL` | `https://sonarcloud.io` | SonarQube base URL. Required when `DEMO_MODE=false`. |
| `SONAR_TOKEN` | *(empty)* | API token. Required when not in demo mode. Never logged. |
| `SONAR_ORG` | *(empty)* | Organization key (SonarQube Cloud). |
| `SONAR_PROJECT_KEY` | *(empty)* | Project key to fetch issues for. |
| `SONAR_AUTH_SCHEME` | `bearer` | `bearer` for SonarQube Cloud, `basic` for a self-hosted token. |
| `SONAR_BRANCH` | *(empty)* | Branch to scope the query to. |
| `SONAR_PAGE_SIZE` | `100` | Issues per page (1–500). |
| `SONAR_TIMEOUT_MS` | `30000` | Per-request timeout. |
| `SEVERITY_FLOOR` | `MINOR` | Lowest severity considered. |
| `ALLOWED_SEVERITIES` | `MINOR,MAJOR` | Severities the crew may attempt. |
| `ISSUE_TYPES` | `BUG,CODE_SMELL,VULNERABILITY` | Issue types in scope. |
| `ALLOW_UNSAFE_SEVERITIES` | `false` | Must be `true` to allow `CRITICAL`/`BLOCKER`. |
| `MAX_FIXES_PER_RUN` | `3` | Hard stop on fixes per run (1–50). |
| `MAX_MINUTES_PER_RUN` | `20` | Hard stop on wall-clock time. |
| `MAX_FILES_PER_FIX` | `1` | Files a single fix may touch (1–5). |
| `VERIFY_COMMAND` | `npm test` | **Your** test command, run after every fix. |
| `VERIFY_TIMEOUT_MS` | `120000` | Verification timeout. |
| `PRIMARY_MODEL` | `gemini-3.5-flash-lite` | Primary model. |
| `FALLBACK_MODEL` | `qwen2.5-coder:7b` | Local Ollama fallback model. |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Ollama endpoint. |
| `OMEGA_BIN` | `omega` | Omega CLI on `PATH`. |
| `OMEGA_BACKEND` | *(empty)* | Set a configured backend to run roles as real Omega turns. |
| `OMEGA_PROBE` | `true` | Probe the Omega CLI before running. |
| `OMEGA_PROBE_TIMEOUT_MS` | `20000` | Probe timeout. |
| `OMEGA_TURN_TIMEOUT_MS` | `300000` | Per-turn timeout. |
| `TIRION_BIN` | `tirion` | Tirion CLI on `PATH`. |
| `TIRION_TIMEOUT_MS` | `600000` | Tirion run timeout (10 minutes). |
| `TIRION_ACCESS` | `workspace` | Tirion `--access` level. |
| `TIRION_MAX_MODEL_REQUESTS` | `12` | Tirion `--max-model-requests`. |
| `TIRION_ALLOW_TOOLS` / `TIRION_DENY_TOOLS` | *(empty)* | Extra tool patterns; deny always wins. |
| `RUNS_DIR` | `runs` | Where run directories are written. Gitignored. |
| `STRICT_MODE` | `false` | Exit non-zero when a fix fails verification (for CI). |

The configuration is validated at startup. If something is obviously wrong, the
crew refuses to start and names the variable it is unhappy with — it never prints
a token.

## 7. What the demo actually prints

This is real, unedited output from `npm run demo` on a clean checkout:

```text

> tech-debt-night-crew@1.0.0 demo
> node src/index.mjs --demo

Run:      20261225-161951-8b62
Run dir:  C:\Users\hk102\OneDrive\Desktop\NightShift\runs\20261225-161951-8b62
Mode:     demo
Verify:   node --test sample-target/test/order-utils.test.mjs
Budget:   3 fixes, 20 minutes, 1 file(s) per fix

Agents:   plain-JS crew (Omega unavailable: "omega" is not on PATH)

Scouted:  8 fetched, 6 in scope, 2 skipped by guardrails

-> AXk9Q01demoS3504a MAJOR javascript:S3504 sample-target/order-utils.mjs:7  rank #1: severity MAJOR, effort 5min
   fixed and verified by "node --test sample-target/test/order-utils.test.mjs" (0.6s)
-> AXk9Q02demoS3504b MAJOR javascript:S3504 sample-target/order-utils.mjs:10  rank #2: severity MAJOR, effort 5min
   fixed and verified by "node --test sample-target/test/order-utils.test.mjs" (0.6s)
-> AXk9Q03demoS1172 MAJOR javascript:S1172 sample-target/price-calc.mjs:6  rank #3: severity MAJOR, effort 10min
   fixed and verified by "node --test sample-target/test/order-utils.test.mjs" (0.6s)

=== Run summary ===
Stop reason:  budget
Fixed:        3
Failed:       0
Skipped:      5
Pending:      0
Budget used:  3/3 fixes, 0.04 minutes
Report:       C:\Users\hk102\OneDrive\Desktop\NightShift\runs\20261225-161951-8b62\report.md
Report:       C:\Users\hk102\OneDrive\Desktop\NightShift\runs\20261225-161951-8b62\report.html
Checkpoint:   C:\Users\hk102\OneDrive\Desktop\NightShift\runs\20261225-161951-8b62\checkpoint.json
Audit log:    C:\Users\hk102\OneDrive\Desktop\NightShift\runs\20261225-161951-8b62\audit.jsonl (17 records)
```

And `git diff -- sample-target` afterwards proves the code really changed:

```diff
-var ORDER_STATUS = 'OPEN';
+let ORDER_STATUS = 'OPEN';

-  var total = 0;
+  let total = 0;

-export function roundToCents(value, digits) {
+export function roundToCents(value) {
```

The three `var`/unused-parameter issues were fixed and verified. The other five
were not attempted: three waited because the fix budget of 3 was reached, and two
(`CRITICAL` and `BLOCKER`) were skipped up front by the severity guardrail. That
split is exactly what the morning report records.

## 8. What happens when things fail

Failure is expected and is handled per-issue; it never aborts the run.

| Situation | What the crew does |
| --- | --- |
| Fix makes the tests fail | Reverts the file (`git`-backed), records *failed* with the test failure reason, continues. |
| Fix touches a file outside the issue | Reverts the whole change, records *blocked (out-of-scope)*, continues. |
| Fix makes no change on disk | Records *failed (no-change)*, continues. |
| Fix changes more files than `MAX_FILES_PER_FIX` | Reverts, records *blocked (too-many-files)*, continues. |
| Tirion is missing or times out | Records *failed* with the reason (`TIRION_BIN` not found / timeout), continues. |
| The fixer throws | Records *failed (fixer-error)*, writes a checkpoint, continues. |
| SonarQube is unreachable | The run stops at the scout step with exit code 1 and a clear message; nothing is written to your tree. |
| The process is killed | The checkpoint already on disk is intact; re-run with `--resume` to continue. |

## 9. Known limitations (honest)

- **Live mode has not been run end-to-end here.** This machine has no SonarQube
  credentials, no Omega CLI on `PATH`, and no Tirion provider signed in, so every
  number in §7 comes from demo mode. The SonarQube, Tirion and Omega code paths
  are written against the documented APIs and are exercised by the unit tests
  only where they are pure. Point it at a throwaway project first.
- **The demo is not idempotent.** It rewrites `sample-target/`, which returns to
  its committed state only after `git checkout -- sample-target`. Run the demo
  once per clean checkout, or restore the files between runs.
- **Demo rewrites cover four rules** (`S3504`, `S1116`, `S1481`, `S1172`). Any
  other rule in demo mode reports *failed (demo): no deterministic rewrite*, by
  design — it does not pretend to fix what it cannot.
- **Budgets are enforced per process.** After `--resume`, the per-process fix
  counter starts fresh (so a resumed overnight run can keep working), while the
  report's cumulative *budget used* line adds up across resumes. A resumed run
  can therefore show a figure like `6 / 3`. The per-process limit is still
  respected; the displayed total is lifetime-of-run.
- **Severity ladder is manual.** Raising the trust level
  (`ALLOWED_SEVERITIES` + `ALLOW_UNSAFE_SEVERITIES`) is a deliberate, hand-edited
  decision. There is no automatic promotion after N clean runs yet.
- **The out-of-scope guard is path-based.** It catches a fixer that edits another
  file. It cannot reason about whether a legitimate-looking one-file edit still
  changed behaviour beyond what the tests cover — which is why your test command
  and the smallest-change prompt matter.
- **Node 20+ only.** The `npm test` script passes the test files explicitly
  because Node 24 resolves a bare directory argument as a module. If you add test
  files, list them in the `test` script.
- **Deployment is not included.** Docker, GitHub Actions and scheduling are
  deliberately out of scope for this drop. The configuration is kept clean
  (everything via `.env`, no hardcoded customer values) so containerising and
  scheduling it later is straightforward.

## 10. Repository layout

```
src/
  config.mjs        environment config, validation, safe defaults
  scout.mjs         SonarQube fetch with pagination, demo source
  demo-issues.mjs   SonarQube-shaped sample issues
  rank.mjs          severity-then-effort ranking (pure)
  checkpoint.mjs    atomic save/load, resume state
  audit.mjs         append-only JSONL audit log
  fixer.mjs         Tirion headless (live) / deterministic rewrites (demo)
  verifier.mjs      run the customer test command, revert on failure
  omega-agent.mjs   Omega Scout/Fixer/Verifier, plain-JS fallback
  report.mjs        report.md + self-contained report.html
  index.mjs         CLI: --demo, --dry-run, --resume, budgets, exit codes
sample-target/      two files with real SonarQube-style issues + their tests
test/               node:test for rank, report and checkpoint
.env.example        configuration template
```
