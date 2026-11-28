import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runtimes } from '../scripts/runtime/config.mjs';
import { checkState, requiredChecks, updateStage, verifyProposedLocks } from '../scripts/upstream/automation-policy.mjs';

function refreshDiscovery(t, base, observed, mockFetch) {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'queued-language-update-'));
  t.after(() => fs.rmSync(workdir, { recursive: true, force: true }));
  const artifact = path.join(workdir, 'out', 'automated-input');
  fs.mkdirSync(artifact, { recursive: true });
  fs.writeFileSync(path.join(artifact, 'observations.json'), JSON.stringify({ commit: observed, results: {} }));
  fs.writeFileSync(path.join(artifact, 'lock-diffs.json'), JSON.stringify({ sourceCommit: observed, diffs: {} }));
  const output = path.join(workdir, 'output');
  const script = fileURLToPath(new URL('../scripts/upstream/language-discovery.mjs', import.meta.url));
  execFileSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mockFetch), script, 'refresh', base], {
    cwd: workdir,
    env: { ...process.env, GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'workflow_run', GITHUB_REF: 'refs/heads/main',
      GITHUB_REPOSITORY: 'rambow-cloud/amazon-linux-distroless', GITHUB_SHA: observed, DISCOVERY_COMMIT: observed,
      GITHUB_OUTPUT: output },
  });
  const selected = fs.readFileSync(output, 'utf8').trim().replace(/^directory=/, '');
  return path.join(workdir, selected);
}

test('an up-to-date discovery artifact is reused without querying upstream again', t => {
  const base = '1'.repeat(40);
  const directory = refreshDiscovery(t, base, base, 'globalThis.fetch = () => { throw new Error("Unexpected fetch"); };');
  assert.equal(path.basename(directory), 'automated-input');
  assert.ok(fs.existsSync(path.join(directory, 'lock-diffs.json')));
});

test('a queued language update refreshes stale discovery and drops its old lock diffs', t => {
  const base = '2'.repeat(40);
  const configs = Object.values(runtimes);
  const pythonIndex = configs.filter(config => config.variant === 'python')
    .map(config => `<a href="${config.upstreamVersion}/">`).join('\n');
  const nodeIndex = configs.filter(config => config.variant === 'nodejs')
    .map(config => ({ version: 'v' + config.upstreamVersion, files: ['linux-x64', 'linux-arm64', 'src'] }));
  const mockFetch = `globalThis.fetch = url => {
    if (url === 'https://www.python.org/ftp/python/') return new Response(${JSON.stringify(pythonIndex)});
    if (url === 'https://nodejs.org/dist/index.json') return Response.json(${JSON.stringify(nodeIndex)});
    throw new Error('Unexpected fetch: ' + url);
  };`;
  const directory = refreshDiscovery(t, base, '1'.repeat(40), mockFetch);
  const observations = JSON.parse(fs.readFileSync(path.join(directory, 'observations.json'), 'utf8'));
  assert.equal(observations.commit, base);
  assert.deepEqual(Object.keys(observations.results), Object.keys(runtimes));
  for (const [id, row] of Object.entries(observations.results)) {
    assert.equal(row.locked, runtimes[id].upstreamVersion);
    assert.equal(row.candidate, null);
  }
  assert.equal(fs.existsSync(path.join(directory, 'lock-diffs.json')), false);
});

test('an interrupted update resumes at the first unfinished protected stage without a new upstream candidate', () => {
  const base = { locked: '22.1.1', planned: '22.1.0' };
  assert.equal(updateStage({ ...base, lockApproved: true }), 'preview');
  assert.equal(updateStage({ ...base, candidate: true }), null);
  const approved = { ...base, planned: base.locked, stableApproved: true };
  assert.equal(updateStage(approved), 'publish');
  assert.equal(updateStage({ ...approved, published: true }), 'publish');
  assert.equal(updateStage({ ...approved, published: true, originCurrent: true }), 'mirror');
  const complete = { ...approved, published: true, originCurrent: true, mirrorsCurrent: true };
  assert.equal(updateStage(complete), null);
  assert.equal(updateStage({ ...complete, candidate: true }), 'lock');
});

test('all protected checks must exist and succeed before automatic merge', () => {
  const ready = requiredChecks.map(name => ({ name, status: 'COMPLETED', conclusion: 'SUCCESS' }));
  assert.equal(checkState(ready), true);
  assert.equal(checkState(ready.slice(1)), false);
  assert.equal(checkState([...ready, ready[0]]), false);
  assert.throws(() => checkState([...ready.slice(1), { ...ready[0], conclusion: 'CANCELLED' }]), /Required check failed/);
});

test('new upstream patches enter the lock stage during an unfinished AL2023 refresh', () => {
  const pending = { locked: '3.14.10', planned: '3.14.10', refreshPending: true };
  assert.equal(updateStage({ ...pending, candidate: true }), 'lock');
  assert.equal(updateStage({ ...pending, stableApproved: true }), null);
  const locked = { ...pending, locked: '3.14.11', lockApproved: true };
  assert.equal(updateStage(locked), null);
  assert.equal(updateStage({ ...locked, candidate: true }), 'lock');
  assert.equal(updateStage({ ...locked, refreshPending: false }), 'preview');
  assert.throws(() => updateStage({ ...pending, planned: '3.14.11', candidate: true }), /newer than the committed lock/);
});

test('a release proposal cannot replace one architecture or use an unrelated source', () => {
  const config = { variant: 'nodejs', version: '22', upstreamVersion: '22.1.0' };
  const observed = { locked: '22.1.0', candidate: '22.1.1' };
  const old = { version: observed.locked };
  const next = { version: observed.candidate, sha256: '1'.repeat(64), sourceSha256: '2'.repeat(64),
    url: 'https://nodejs.org/dist/v22.1.1/node-v22.1.1-linux-x64.tar.xz',
    sourceUrl: 'https://nodejs.org/dist/v22.1.1/node-v22.1.1.tar.xz', signature: { type: 'openpgp' } };
  const arm = { ...next, url: next.url.replace('-x64', '-arm64') };
  const choose = file => file.includes('arm64') ? arm : next;
  const diff = { amd64: { old, candidate: next }, arm64: { old, candidate: arm } };
  assert.equal(Object.keys(verifyProposedLocks('nodejs22', config, observed, diff, () => old, choose)).length, 2);
  assert.throws(() => verifyProposedLocks('nodejs22', config, observed, diff, () => old, () => next));
  const untrusted = { ...next, sourceUrl: next.sourceUrl.replace('nodejs.org', 'example.org') };
  assert.throws(() => verifyProposedLocks('nodejs22', config, observed,
    { ...diff, amd64: { old, candidate: untrusted } }, () => old, file => file.includes('arm64') ? arm : untrusted));
});
