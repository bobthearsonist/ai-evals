import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildAcpLaunch, executeAcp, mergeToolCall } from '../local/acp.mjs';
import { createAcpRunner, parseAcpTrace } from '../local/acp-runner.mjs';
import { evaluateCheck } from '../local/assertions.mjs';
import { resolveConfig, suiteSettings } from '../local/config.mjs';
import { validateCapabilities, validateSamples } from '../local/contract.mjs';
import { compileFeature } from '../local/suite.mjs';

const cwd = resolve(import.meta.dirname, '..');
const fake = resolve(import.meta.dirname, 'fixtures', 'fake-acp.mjs');
const feature = `Feature: Delegation
  @case:split @should-trigger
  Scenario: Split
    When the user asks:
      """
      Audit three repositories.
      """
    Then at least 2 subagents are launched
    And at most 4 subagents are launched
  @case:solo @should-not-trigger
  Scenario: Stay solo
    When the user asks:
      """
      Fix a typo.
      """
    Then no subagents are launched
`;
const cases = () => compileFeature(feature, { uri: 'delegation.feature' });
const launchFake = (mode, observe) => buildAcpLaunch({
  client: 'custom', profile: 'custom', command: process.execPath, args: [fake], cwd,
  prompt: 'Synthetic.', timeoutMs: 5_000, env: { FAKE_ACP_MODE: mode }, observe,
});

test('only the main session\'s launches count, by native name or adapter metadata', () => {
  const toolCalls = [
    { name: 'Agent' },
    { _meta: { claudeCode: { toolName: 'Task' } } },
    { name: 'Agent', _meta: { claudeCode: { toolName: 'Agent', parentToolUseId: 'a' } } },
    { name: 'Agent', status: 'failed' },
    { name: 'Read' },
  ];
  const count = (bounds) => evaluateCheck({ type: 'subagent_count', name: 'n', ...bounds }, { toolCalls }).passed;
  assert.equal(count({ min: 2 }), true);
  assert.equal(count({ min: 3 }), false);
  assert.equal(count({ max: 2 }), true);
  assert.equal(count({ max: 0 }), false);
  assert.equal(count({}), null, 'a check without bounds is invalid');
  assert.equal(evaluateCheck({ type: 'subagent_count', name: 'n', max: 0 }, {}).passed, null, 'missing evidence is not zero launches');
});

test('a session ends after its launches settle and stays a complete result', async () => {
  const result = await executeAcp(launchFake('subagents', { windowMs: 4_000, settleMs: 400 }));
  assert.equal(result.complete, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.stopReason, 'subagents-launched');
  const transcript = parseAcpTrace(JSON.stringify({ type: 'ai-evals.acp', schemaVersion: 1, transcript: result }));
  assert.equal(evaluateCheck({ type: 'subagent_count', name: 'n', min: 2, max: 2 }, transcript).passed, true);
});

test('a session without launches ends with its window, while a plain timeout stays a fault', async () => {
  const quiet = await executeAcp(launchFake('no-subagents', { windowMs: 500, settleMs: 100 }));
  assert.equal(quiet.complete, true);
  assert.equal(quiet.stopReason, 'window-ended');
  const hung = await executeAcp(buildAcpLaunch({
    client: 'custom', profile: 'custom', command: process.execPath, args: [fake], cwd,
    prompt: 'Synthetic.', timeoutMs: 500, env: { FAKE_ACP_MODE: 'no-subagents' },
  }));
  assert.equal(hung.complete, false);
  assert.match(hung.errors.join(' '), /timeout/);
});

test('the Agent tool is offered only when a suite opts in, on the native Claude client', () => {
  const build = (extra) => buildAcpLaunch({ client: 'claude', cwd, model: 'm', prompt: 'p', ...extra });
  const tools = (launch) => launch.sessionMeta.claudeCode.options;
  assert.deepEqual(tools(build()).tools, ['Read', 'Glob', 'Grep', 'Skill']);
  assert.deepEqual(tools(build({ subagents: true })).tools, ['Read', 'Glob', 'Grep', 'Skill', 'Agent']);
  assert.deepEqual(tools(build({ subagents: true })).allowedTools, ['Read', 'Glob', 'Grep', 'Skill', 'Agent']);
  assert.throws(() => buildAcpLaunch({ client: 'copilot', cwd, model: 'm', prompt: 'p', subagents: true }), /only for the native Claude/);
  assert.throws(() => build({ observe: { windowMs: 1, settleMs: 1 } }), /requires subagents/);
  assert.throws(() => build({ subagents: true, timeoutMs: 10, observe: { windowMs: 10, settleMs: 1 } }), /shorter than timeoutMs/);
});

test('config validates and defaults the observation window', () => {
  const dir = mkdtempSync(join(tmpdir(), 'subagents-cfg-'));
  try {
    const path = join(dir, 'evals.json');
    const load = (subagents) => {
      writeFileSync(path, JSON.stringify({ suites: { d: { subagents } } }));
      return suiteSettings(resolveConfig({ configPath: path, cwd }), 'd').subagents;
    };
    assert.deepEqual(load({}), { windowSeconds: 200, settleSeconds: 20 });
    assert.deepEqual(load({ windowSeconds: 60 }), { windowSeconds: 60, settleSeconds: 20 });
    assert.equal(load(undefined), undefined);
    for (const bad of [true, { windowSeconds: 0 }, { settleSeconds: 'x' }, { other: 1 }]) assert.throws(() => load(bad), /subagents/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('cases need a configured suite, and samples state how many subagents ran', () => {
  const [split, solo] = cases();
  assert.match(validateCapabilities(split, { subagentEvidence: false }).join(), /requires a suite with "subagents"/);
  assert.deepEqual(validateCapabilities(split, { subagentEvidence: true }), []);
  split.samples = { pass: [{ text: '', subagents: 3 }], fail: [{ text: '', subagents: 0 }, { text: '', subagents: 5 }] };
  solo.samples = { pass: [{ text: 'Done.', subagents: 0 }], fail: [{ text: '', subagents: 1 }] };
  assert.deepEqual(validateSamples([split, solo]), []);
});

test('the runner passes the window to each session with a deadline that outlasts it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'subagents-run-'));
  try {
    const instructionFile = join(root, 'AGENTS.md');
    writeFileSync(instructionFile, 'Synthetic.\n');
    const selected = cases().slice(0, 1);
    const seen = [];
    const runner = createAcpRunner({
      client: 'claude', checkRuntime: () => ({ authentication: 'test' }),
      launch: (options) => Object.freeze({ ...options }),
      execute: async (options) => {
        seen.push(options);
        return { finalText: '', toolCalls: [{ id: '1', name: 'Agent' }, { id: '2', name: 'Agent' }], raw: '', complete: true, usage: null, errors: [] };
      },
    });
    const prepared = runner.prepare({ outDir: root, instructionFile, cases: selected, ablationSubject: 'instructions' });
    const result = await runner.run(selected, {
      ...prepared, outputDir: join(root, 'eval-output'), runs: 1, ablation: 'none', model: 'm', subagents: { windowSeconds: 200, settleSeconds: 20 },
    });
    assert.equal(result.cases[0].withScore, 1);
    assert.deepEqual(seen[0].observe, { windowMs: 200_000, settleMs: 20_000 });
    assert.equal(seen[0].subagents, true);
    assert.equal(seen[0].timeoutMs, 320_000);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a session that sends nothing is a fault, not a decision to work alone', async () => {
  const result = await executeAcp(launchFake('silent', { windowMs: 400, settleMs: 100 }));
  assert.equal(result.complete, false);
  assert.match(result.errors.join(' '), /sent nothing within its 400ms/);
});

test('each further launch extends the settle period', async () => {
  const result = await executeAcp(launchFake('late-subagents', { windowMs: 4_000, settleMs: 450 }));
  assert.equal(result.stopReason, 'subagents-launched');
  assert.equal(evaluateCheck({ type: 'subagent_count', name: 'n', min: 4, max: 4 }, result).passed, true);
});

test('a refused launch does not end the session or count, and a retry does', async () => {
  const retried = await executeAcp(launchFake('refused-then-retried', { windowMs: 4_000, settleMs: 300 }));
  assert.equal(retried.stopReason, 'subagents-launched');
  assert.equal(evaluateCheck({ type: 'subagent_count', name: 'n', min: 1, max: 1 }, retried).passed, true);
  const refused = await executeAcp(launchFake('always-refused', { windowMs: 1_200, settleMs: 200 }));
  assert.equal(refused.stopReason, 'window-ended');
  assert.equal(evaluateCheck({ type: 'subagent_count', name: 'n', max: 0 }, refused).passed, true);
});

test('launches that the cancellation marks as failed still count, live and on regrade', async () => {
  const result = await executeAcp(launchFake('subagents', { windowMs: 4_000, settleMs: 300 }));
  const failed = result.raw.filter((event) => event.params?.update?.status === 'failed');
  assert.ok(failed.length >= 2, 'the fake agent must report the cancelled launches');
  const check = { type: 'subagent_count', name: 'n', min: 2, max: 2 };
  assert.equal(evaluateCheck(check, result).passed, true);
  assert.equal(evaluateCheck(check, parseAcpTrace(JSON.stringify({ type: 'ai-evals.acp', schemaVersion: 1, transcript: result }))).passed, true);
});

test('a later update without the parent ID does not turn a nested launch into a main one', () => {
  const nested = mergeToolCall(
    { toolCallId: 'n', name: 'Agent', _meta: { claudeCode: { toolName: 'Agent', parentToolUseId: 'a' } } },
    { status: 'completed', _meta: { claudeCode: { toolName: 'Agent' } } },
  );
  assert.equal(nested.status, 'completed');
  assert.equal(evaluateCheck({ type: 'subagent_count', name: 'n', max: 0 }, { toolCalls: [nested] }).passed, true);
});

test('regrade refuses a launch check on a run that never offered subagents', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'subagents-regrade-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const suite = join(root, 'cases', 'd');
  const run = join(root, 'run');
  mkdirSync(suite, { recursive: true });
  mkdirSync(join(run, 'traces'), { recursive: true });
  writeFileSync(join(suite, 'd.feature'), feature);
  for (const caseId of ['split', 'solo']) {
    writeFileSync(join(suite, `${caseId}.samples.json`), JSON.stringify({ caseId, pass: ['x'], fail: ['y'] }));
  }
  writeFileSync(join(root, 'evals.json'), JSON.stringify({ casesDir: 'cases', suites: { d: { subagents: {} } } }));
  const regrade = (subagents) => {
    writeFileSync(join(run, 'normalized.json'), JSON.stringify({ transport: 'acp', client: 'claude', canaryToken: 'c', subagents }));
    return spawnSync(process.execPath, [join(cwd, 'local', 'cli.mjs'), 'regrade', run, '--policy', 'current', '--suite', 'd', '--config', join(root, 'evals.json')], { encoding: 'utf8' });
  };
  assert.match(regrade(null).stderr, /archived run lacks the evidence/);
  assert.doesNotMatch(regrade({ windowSeconds: 200, settleSeconds: 20 }).stderr, /lacks the evidence/);
});
