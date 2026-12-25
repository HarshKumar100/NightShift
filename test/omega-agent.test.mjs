// Omega CLI resolution tests.
//
// The bug these pin: on Windows a global npm install exposes `omega` as a `.cmd`
// shim, so `execFile("omega")` fails with ENOENT even though `omega --version`
// works in a terminal. `resolveOmegaCommand` must find the real shim, and the
// runner must be able to launch it. `platform` is injected so the Windows rules
// are testable on any host.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEMO_BACKEND, createOmegaAgents, resolveOmegaCommand } from '../src/omega-agent.mjs';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nightcrew-omega-'));
}

test('resolveOmegaCommand finds the Windows .cmd shim on PATH', () => {
  const dir = tempDir();
  try {
    const shim = path.join(dir, 'omega.cmd');
    fs.writeFileSync(shim, '@echo off\r\necho 1.12.3\r\n');
    const resolution = resolveOmegaCommand('omega', { PATH: dir }, 'win32');
    assert.equal(resolution.resolved, true);
    assert.equal(resolution.command, shim);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveOmegaCommand prefers the .cmd shim over the extensionless POSIX shim', () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(path.join(dir, 'omega'), '#!/bin/sh\necho 1.12.3\n');
    const shim = path.join(dir, 'omega.cmd');
    fs.writeFileSync(shim, '@echo off\r\necho 1.12.3\r\n');
    const resolution = resolveOmegaCommand('omega', { PATH: dir }, 'win32');
    assert.equal(resolution.command, shim);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveOmegaCommand reports an unresolved binary when it is not on PATH', () => {
  const dir = tempDir();
  try {
    const resolution = resolveOmegaCommand('omega', { PATH: dir }, 'win32');
    assert.equal(resolution.resolved, false);
    assert.equal(resolution.command, 'omega');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveOmegaCommand resolves an explicit path as given', () => {
  const dir = tempDir();
  try {
    const shim = path.join(dir, 'omega.cmd');
    fs.writeFileSync(shim, '@echo off\r\necho 1.12.3\r\n');
    const resolution = resolveOmegaCommand(shim, { PATH: '' }, 'win32');
    assert.equal(resolution.resolved, true);
    assert.equal(resolution.command, path.resolve(shim));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveOmegaCommand uses a POSIX binary name without adding an extension', () => {
  const dir = tempDir();
  try {
    const bin = path.join(dir, 'omega');
    fs.writeFileSync(bin, '#!/bin/sh\necho 1.12.3\n');
    const resolution = resolveOmegaCommand('omega', { PATH: dir }, 'linux');
    assert.equal(resolution.resolved, true);
    assert.equal(resolution.command, bin);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('demo runs on the documented keyless echo backend', () => {
  assert.equal(DEMO_BACKEND, 'echo');
});

// End-to-end: on Windows the runner must actually launch the resolved .cmd shim
// through the shell and read the documented --json record.
test(
  'createOmegaAgents launches the resolved Windows shim for every role',
  { skip: process.platform !== 'win32' ? 'Windows-only execution path' : false },
  async () => {
    const dir = tempDir();
    try {
      const shim = path.join(dir, 'omega.cmd');
      fs.writeFileSync(shim, '@echo off\r\necho {"content":"stub","stopReason":"completed"}\r\n');
      const config = {
        cwd: dir,
        demo: true,
        omega: { bin: shim, backend: '', apiKey: '', probe: true, probeTimeoutMs: 20000, turnTimeoutMs: 20000 },
      };
      const agents = await createOmegaAgents({
        config,
        local: {
          scout: async () => ({ issues: [], total: 0, source: 'stub' }),
          fix: async () => ({ ok: true, mode: 'demo' }),
          verify: async () => ({ ok: true }),
        },
      });

      assert.equal(agents.mode, 'omega');
      assert.match(agents.headline(), /^Omega /);

      await agents.scout({ projectKey: 'p' });
      await agents.fix({ issue: { key: 'A', rule: 'r', severity: 'MINOR', type: 'BUG', file: 'a.mjs', message: 'm' } });
      await agents.verify({ issue: { key: 'A' }, files: [] });

      assert.match(agents.summaryLine(), /ran Scout, Fixer, Verifier/);
      assert.equal(agents.turns.scout.ok, 1);
      assert.equal(agents.turns.fixer.ok, 1);
      assert.equal(agents.turns.verifier.ok, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
