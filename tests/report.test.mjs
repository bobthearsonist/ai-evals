import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { archivePolicy } from '../local/policy.mjs';
import { reportRun, renderReport } from '../local/report.mjs';

const caseDefinition = {
  schemaVersion: 2,
  id: 'greeting',
  prompt: 'Say hello.',
  shouldTrigger: true,
  checks: [{ name: 'greeting-text', type: 'contains', value: 'hello' }],
};

test('report grades archived checks, reports Skill calls, and optionally includes answers', () => {
  const root = join(import.meta.dirname, 'fixtures', `.report-${process.pid}`);
  rmSync(root, { recursive: true, force: true });
  try {
    mkdirSync(root, { recursive: true });
    archivePolicy(root, [caseDefinition], { suite: 'demo' });
    writeFileSync(join(root, 'normalized.json'), JSON.stringify({ suite: 'demo', client: 'claude', canaryToken: 'canary' }));
    const traces = join(root, 'traces', 'greeting');
    mkdirSync(traces, { recursive: true });
    const tracePath = join(traces, 'with-1.jsonl');
    writeFileSync(tracePath, JSON.stringify({
      type: 'ai-evals.acp', schemaVersion: 1,
      transcript: { finalText: 'hello there', toolCalls: [{ name: 'Skill' }], raw: 'used skill', complete: true },
    }));
    writeFileSync(`${tracePath}.receipt.json`, JSON.stringify({ valid: true, exitCode: 0 }));
    const failedPath = join(traces, 'without-1.jsonl');
    writeFileSync(failedPath, JSON.stringify({
      type: 'ai-evals.acp', schemaVersion: 1,
      transcript: { finalText: 'goodbye', toolCalls: [], raw: 'no skill', complete: true },
    }));
    writeFileSync(`${failedPath}.receipt.json`, JSON.stringify({ valid: true, exitCode: 0 }));

    const result = reportRun(root);
    assert.equal(result.cases.length, 2);
    const passed = result.cases.find((item) => item.arm === 'with');
    const failed = result.cases.find((item) => item.arm === 'without');
    assert.equal(passed.skillLoaded, true);
    assert.deepEqual(passed.checks.map(({ name, passed }) => [name, passed]), [
      ['greeting-text', true], ['skill-trigger', true], ['canary', true],
    ]);
    assert.equal(failed.skillLoaded, false);
    assert.equal(failed.checks[0].passed, false);
    assert.match(failed.checks[0].reason, /expected response to contain/);
    const rendered = renderReport(result);
    assert.match(rendered, /\| greeting \| with-1 \| valid \| yes \(1\) \| greeting-text \| PASS \| matched response to contain/);
    assert.match(rendered, /\| greeting \| without-1 \| valid \| no \(0\) \| greeting-text \| FAIL \| expected response to contain/);
    assert.equal(reportRun(root, { includeAnswer: true }).cases.find((item) => item.arm === 'with').answer, 'hello there');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('report grades instructions-suite archives without a skill-trigger check', () => {
  const root = join(import.meta.dirname, 'fixtures', `.report-instructions-${process.pid}`);
  rmSync(root, { recursive: true, force: true });
  try {
    mkdirSync(root, { recursive: true });
    archivePolicy(root, [caseDefinition], { suite: 'guide', ablationSubject: 'instructions' });
    writeFileSync(join(root, 'normalized.json'), JSON.stringify({ suite: 'guide', client: 'claude', canaryToken: 'canary', ablationSubject: 'instructions' }));
    const traces = join(root, 'traces', 'greeting');
    mkdirSync(traces, { recursive: true });
    const tracePath = join(traces, 'with-1.jsonl');
    writeFileSync(tracePath, JSON.stringify({
      type: 'ai-evals.acp', schemaVersion: 1,
      transcript: { finalText: 'hello there', toolCalls: [], raw: 'no skill staged', complete: true },
    }));
    writeFileSync(`${tracePath}.receipt.json`, JSON.stringify({ valid: true, exitCode: 0 }));
    const [result] = reportRun(root).cases;
    assert.deepEqual(result.checks.map(({ name, passed }) => [name, passed]), [['greeting-text', true], ['canary', true]]);
    assert.equal(result.score, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('report summarizes usage, tool calls, time and cost per case and arm without filling in unknowns', (t) => {
  const root = join(import.meta.dirname, 'fixtures', `.report-arms-${process.pid}`);
  rmSync(root, { recursive: true, force: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(root, { recursive: true });
  archivePolicy(root, [caseDefinition], { suite: 'demo' });
  writeFileSync(join(root, 'normalized.json'), JSON.stringify({ suite: 'demo', client: 'claude', canaryToken: 'canary' }));
  const traces = join(root, 'traces', 'greeting');
  mkdirSync(traces, { recursive: true });
  const usd = (amount) => ({ cost: { amount, currency: 'USD' } });
  const archive = (name, { split, receipt, toolCalls = 1 }) => {
    const path = join(traces, `${name}.jsonl`);
    writeFileSync(path, JSON.stringify({
      type: 'ai-evals.acp', schemaVersion: 1,
      transcript: {
        finalText: 'hello', complete: true,
        toolCalls: Array.from({ length: toolCalls }, (_, i) => ({ id: `${name}-${i}`, name: i ? 'Read' : 'Skill' })),
        raw: [{ direction: 'in', method: 'session/prompt', result: { stopReason: 'end_turn', ...(split ? { usage: split } : {}) } }],
      },
    }));
    writeFileSync(`${path}.receipt.json`, JSON.stringify({ valid: true, exitCode: 0, ...receipt }));
  };
  const tokens = (inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens) => ({ inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens });
  archive('with-1', { split: tokens(4, 1000, 10000, 4000), toolCalls: 1, receipt: { durationMs: 1000, usage: usd(0.01), authRetry: { usage: usd(0.002), durationMs: 90000 } } });
  archive('with-2', { split: tokens(6, 2000, 20000, 5000), toolCalls: 3, receipt: { durationMs: 2500, usage: usd(0.02) } });
  archive('with-3', { split: tokens(900000, 900000, 900000, 900000), toolCalls: 9, receipt: { valid: false, error: 'synthetic failure', durationMs: 99999, usage: usd(9) } });
  // An older receipt and a client that reports no split: nothing to average.
  archive('without-1', { receipt: {} });
  archive('without-2', { split: tokens(1, 2, 3, 4), receipt: { durationMs: 500, usage: usd(0.5) } });

  const result = reportRun(root);
  const [withArm, withoutArm] = result.arms;
  assert.deepEqual(withArm, {
    caseId: 'greeting', arm: 'with', runs: 3, validRuns: 2, skillLoadedRuns: 2, score: 1,
    newInputTokens: 4505, cachedReadTokens: 15000, outputTokens: 1500,
    toolCalls: 2, durationMs: 1750, costUsd: 0.016,
  });
  assert.deepEqual(withoutArm, {
    caseId: 'greeting', arm: 'without', runs: 2, validRuns: 2, skillLoadedRuns: 2, score: withoutArm.score,
    newInputTokens: null, cachedReadTokens: null, outputTokens: null,
    toolCalls: 1, durationMs: null, costUsd: null,
  });
  const first = result.cases.find((item) => item.arm === 'with' && item.repetition === 1);
  assert.deepEqual([first.usage.outputTokens, first.toolCalls, first.durationMs, first.costUsd], [1000, 1, 1000, 0.012]);
  const old = result.cases.find((item) => item.arm === 'without' && item.repetition === 1);
  assert.deepEqual([old.usage?.outputTokens ?? null, old.durationMs, old.costUsd], [null, null, null]);

  const rendered = renderReport(result);
  assert.match(rendered, /\| Case \| Arm \| Runs \| Skill loaded \| Score \| New input \| Cached \| Output \| Tool calls \| Time \| Cost \|/);
  assert.match(rendered, /\| greeting \| with \| 2 of 3 valid \| 2 of 2 \| 1\.00 \| 4,505 \| 15,000 \| 1,500 \| 2\.0 \| 1\.8s \| \$0\.0160 \|/);
  assert.match(rendered, /\| greeting \| without \| 2 \| 2 of 2 \| \d\.\d\d \| - \| - \| - \| 1\.0 \| - \| - \|/);
  assert.ok(rendered.indexOf('| Case | Arm |') < rendered.indexOf('| Case | Trace |'));
});

for (const ablationSubject of ['skill', 'instructions']) test(`report counts the valid runs that loaded the skill in a ${ablationSubject} suite`, (t) => {
  const root = join(import.meta.dirname, 'fixtures', `.report-loaded-${ablationSubject}-${process.pid}`);
  rmSync(root, { recursive: true, force: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(root, { recursive: true });
  archivePolicy(root, [caseDefinition], { suite: 'demo', ablationSubject });
  writeFileSync(join(root, 'normalized.json'), JSON.stringify({ suite: 'demo', client: 'claude', canaryToken: 'canary', ablationSubject }));
  const traces = join(root, 'traces', 'greeting');
  mkdirSync(traces, { recursive: true });
  const archive = (name, { loaded, valid = true }) => {
    const path = join(traces, `${name}.jsonl`);
    writeFileSync(path, JSON.stringify({
      type: 'ai-evals.acp', schemaVersion: 1,
      transcript: { finalText: 'hello', complete: true, raw: [], toolCalls: loaded ? [{ name: 'Skill' }] : [] },
    }));
    writeFileSync(`${path}.receipt.json`, JSON.stringify({ valid, exitCode: 0 }));
  };
  archive('with-1', { loaded: true });
  archive('with-2', { loaded: false });
  archive('with-3', { loaded: true, valid: false });
  archive('without-1', { loaded: false });
  archive('without-2', { loaded: false });
  archive('without-3', { loaded: false, valid: false });

  const report = reportRun(root);
  const skillSuite = ablationSubject === 'skill';
  assert.deepEqual(report.arms.map((arm) => arm.skillLoadedRuns), skillSuite ? [1, 0] : [null, null]);
  const rendered = renderReport(report);
  assert.match(rendered, new RegExp(`\\| with \\| 2 of 3 valid \\| ${skillSuite ? '1 of 2' : '-'} \\|`));
  assert.match(rendered, new RegExp(`\\| without \\| 2 of 3 valid \\| ${skillSuite ? '0 of 2' : '-'} \\|`));

  for (const name of ['with-1', 'with-2']) writeFileSync(join(traces, `${name}.jsonl.receipt.json`), JSON.stringify({ valid: false }));
  const none = reportRun(root);
  assert.equal(none.arms[0].skillLoadedRuns, null);
  assert.match(renderReport(none), /\| with \| 0 of 3 valid \| - \|/);
});
