import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { probe } from './probe.mjs';

const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
const invoke = (command, config) => spawnSync(process.execPath, [cli, command, '--config', config], { encoding:'utf8' });

test('fresh local entry: missing doctor fails, init creates, duplicate init refuses', () => {
  const dir = mkdtempSync(join(tmpdir(), 'synapse-restricted-lab-'));
  try {
    const c = join(dir, 'lab.json');
    assert.equal(invoke('doctor', c).status, 1);
    assert.equal(invoke('init', c).status, 0);
    assert.equal(invoke('init', c).status, 1);
    assert.equal(invoke('doctor', c).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workspace, owner, and network transports are refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'synapse-restricted-lab-'));
  try {
    const c = join(dir, 'lab.json');
    for (const config of [
      { schemaVersion: 1, profile: 'owner', transport: 'stdio' },
      { schemaVersion: 1, profile: 'workspace', transport: 'stdio' },
      { schemaVersion: 1, profile: 'lab', transport: 'http' },
    ]) {
      writeFileSync(c, JSON.stringify(config));
      for (const verb of ['doctor', 'serve']) assert.equal(invoke(verb, c).status, 1);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('independent stdio subprocesses run the probe and reset their counters', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'synapse-restricted-lab-'));
  try {
    const c = join(dir, 'lab.json');
    assert.equal(invoke('init', c).status, 0);
    await probe(c);
    await probe(c);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
