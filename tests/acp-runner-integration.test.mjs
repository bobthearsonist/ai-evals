import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createAcpRunner, parseAcpTrace } from '../local/acp-runner.mjs';
import { buildAcpLaunch } from '../local/acp.mjs';
import { compileFeature } from '../local/suite.mjs';
import { regradeRun } from '../local/regrade.mjs';
import { gradeTranscript } from '../local/grade.mjs';

const feature = `Feature: Shared transport
  @case:greeting @should-not-trigger
  Scenario: Respond
    When the user asks:
      """
      Say hello.
      """
    Then the response contains "hello"
`;

test('archived Copilot answers exclude transport notices without hiding genuine advice', () => {
  const notice = 'Info: Disabled tools: create, powershell, sql';
  const c = compileFeature(`${feature}    And the response does not contain "sql"\n`)[0];
  const chunk = (text) => ({ method: 'session/update', params: {
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  } });
  for (const [answer, expected] of [['hello', true], ['hello; change sql settings', false]]) {
    const raw = [
      { method: 'initialize', result: { agentInfo: { name: 'Copilot', version: '1.0.102' } } },
      chunk(notice), chunk(answer),
    ];
    for (const evidence of [raw, JSON.stringify(raw)]) {
      const archived = JSON.stringify({
        type: 'ai-evals.acp', schemaVersion: 1,
        transcript: { finalText: notice + answer, toolCalls: [], raw: evidence, complete: true, errors: [] },
      });
      const transcript = parseAcpTrace(archived);
      assert.equal(transcript.finalText, answer);
      assert.ok(transcript.raw.includes(notice));
      const grade = gradeTranscript(c, transcript, { arm: 'with' });
      assert.equal(grade.checks[1].passed, expected);
    }
  }
});

for (const client of ['claude', 'copilot']) test(`${client} stages paired Gherkin skills and readable fixtures with identical replay policy`, async () => {
  const root = mkdtempSync(join(tmpdir(), 'acp-runner-'));
  try {
    const source = join(root, 'skill');
    mkdirSync(source);
    writeFileSync(join(source, 'SKILL.md'), '---\nname: demo\n---\nGreet.\n');
    const fixturesDir = join(root, 'inputs');
    mkdirSync(fixturesDir);
    writeFileSync(join(fixturesDir, 'input.txt'), 'synthetic fixture');
    const instructionFile = join(root, 'instruction.md');
    writeFileSync(instructionFile, 'Synthetic guidance.\n');
    const contextRoot = join(root, 'checkout');
    mkdirSync(join(contextRoot, 'docs'), { recursive: true });
    writeFileSync(join(contextRoot, 'README.md'), 'Read docs/guide.md.');
    writeFileSync(join(contextRoot, 'docs', 'guide.md'), 'Shared repository context.');
    writeFileSync(join(contextRoot, 'not-selected.txt'), 'Do not stage.');
    const cases = compileFeature(feature
      .replace('    When the user asks:', '    Given the suite fixtures are available\n    When the user asks:')
      .replace('Say hello.', 'Say hello. Read {{fixtures}}.'), { uri: 'transport.feature' });
    const workspaces = [];
    let calls = 0;
    const launches = new WeakSet();
    const runner = createAcpRunner({
      client,
      launch: (options) => {
        const result = Object.freeze({ ...options });
        launches.add(result);
        return result;
      },
      execute: async (options) => {
        assert.equal(launches.has(options), true, 'preserve the builder object identity');
        const { cwd, prompt } = options;
        calls++;
        workspaces.push(cwd);
        assert.equal(prompt, `Say hello. Read ${join(cwd, 'fixtures')}.`);
        assert.equal(readFileSync(join(cwd, 'fixtures', 'input.txt'), 'utf8'), 'synthetic fixture');
        assert.equal(readFileSync(join(cwd, client === 'claude' ? 'CLAUDE.md' : 'AGENTS.md'), 'utf8'), 'Synthetic guidance.\n');
        assert.equal(options.projectInstructions, true);
        assert.equal(readFileSync(join(cwd, 'README.md'), 'utf8'), 'Read docs/guide.md.');
        assert.equal(readFileSync(join(cwd, 'docs', 'guide.md'), 'utf8'), 'Shared repository context.');
        assert.equal(existsSync(join(cwd, 'not-selected.txt')), false);
        assert.equal(existsSync(join(cwd, 'canary.txt')), false);
        writeFileSync(join(cwd, 'README.md'), 'A changed workspace must not affect the next arm.');
        assert.equal(existsSync(join(cwd, client === 'claude' ? '.claude' : '.github', 'skills', 'demo')), calls === 1);
        assert.equal(options.skillName, calls === 1 ? 'demo' : undefined);
        return { finalText: 'hello', toolCalls: [], raw: 'hello', complete: true, usage: null, errors: [] };
      },
    });
    const prepared = runner.prepare({ outDir: root, skillName: 'demo', skillSourceDir: source, fixturesDir, instructionFile,
      context: { root: contextRoot, paths: ['README.md', 'docs'] }, cases });
    writeFileSync(join(contextRoot, 'README.md'), 'The live checkout changed after snapshotting.');
    const result = await runner.run(cases, {
      ...prepared, outputDir: join(root, 'eval-output'), runs: 1, ablation: 'with-without', model: 'fake-model',
    });
    assert.equal(calls, 2);
    assert.equal(result.status, 'passed');
    assert.equal(result.costUsd, null, 'cost remains unknown when the transcript reports none');
    assert.equal(result.cases[0].costUsd, null);
    assert.equal(result.cases[0].withScore, 1);
    assert.equal(result.cases[0].withoutScore, 1);
    for (const workspace of workspaces) assert.equal(existsSync(workspace), false);
    const replay = regradeRun({
      cases, tracesDir: join(root, 'traces'), parse: parseAcpTrace,
      canaryToken: prepared.canaryToken, requireReceipt: true,
    });
    assert.equal(replay[0].withScore, result.cases[0].withScore);
    assert.equal(replay[0].withoutScore, result.cases[0].withoutScore);
    const receipt = JSON.parse(readFileSync(join(root, 'traces', 'greeting', 'with-1.jsonl.receipt.json')));
    assert.equal(receipt.usage, null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const client of ['claude', 'copilot']) test(`${client} stages skill dependencies in both arms and grades only the skill under test`, async () => {
  const root = mkdtempSync(join(tmpdir(), 'acp-runner-deps-'));
  try {
    const source = join(root, 'skill');
    const helper = join(root, 'helper');
    for (const [dir, name] of [[source, 'demo'], [helper, 'helper']]) {
      mkdirSync(dir);
      writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\n---\n${name} body\n`);
    }
    const cases = compileFeature(feature, { uri: 'deps.feature' });
    const launches = [];
    const runner = createAcpRunner({
      client,
      launch: (options) => options,
      execute: async (options) => {
        const skills = join(options.cwd, client === 'claude' ? '.claude' : '.github', 'skills');
        launches.push({
          skillName: options.skillName, skillDependencies: options.skillDependencies,
          helper: readFileSync(join(skills, 'helper', 'SKILL.md'), 'utf8'),
          demo: existsSync(join(skills, 'demo')) ? readFileSync(join(skills, 'demo', 'SKILL.md'), 'utf8') : null,
        });
        // Loading the staged dependency is not a trigger of the skill under test.
        return { finalText: 'hello', toolCalls: [{ id: 't1', name: 'Skill', rawInput: { skill: 'helper' }, status: 'completed' }],
          raw: 'hello', complete: true, usage: null, errors: [] };
      },
    });
    const prepared = runner.prepare({ outDir: root, skillName: 'demo', skillSourceDir: source, cases,
      dependencies: [{ name: 'helper', sourceDir: helper }] });
    const result = await runner.run(cases, { ...prepared, outputDir: join(root, 'eval-output'), runs: 1, ablation: 'with-without', model: 'fake-model' });
    assert.deepEqual(launches, [
      { skillName: 'demo', skillDependencies: ['helper'], helper: '---\nname: helper\n---\nhelper body\n', demo: '---\nname: demo\n---\ndemo body\n' },
      { skillName: undefined, skillDependencies: ['helper'], helper: '---\nname: helper\n---\nhelper body\n', demo: null },
    ]);
    assert.equal(result.status, 'passed', JSON.stringify(result.caveats));
    assert.equal(result.cases[0].withoutScore, 1, 'a dependency Skill call does not fail the without arm');
    const replay = regradeRun({ cases, tracesDir: join(root, 'traces'), parse: parseAcpTrace,
      canaryToken: prepared.canaryToken, requireReceipt: true, dependencySkills: ['helper'] });
    assert.equal(replay[0].withoutScore, 1);
    const unaware = regradeRun({ cases, tracesDir: join(root, 'traces'), parse: parseAcpTrace,
      canaryToken: prepared.canaryToken, requireReceipt: true });
    assert.ok(unaware[0].withoutScore < 1, 'without the recorded dependencies every Skill call still counts');
    await assert.rejects(runner.run(cases, { ...prepared, outputDir: join(root, 'collision'), runs: 1, ablation: 'none', model: 'fake-model',
      dependencies: [{ name: 'demo', snapshot: prepared.dependencies[0].snapshot }] }), /own dependency/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('skill trigger evidence ignores only the recorded dependencies', () => {
  const [c] = compileFeature(feature, { uri: 'trigger.feature' });
  const transcript = (skill) => ({ finalText: 'hello', raw: 'hello', transport: 'acp',
    toolCalls: [{ id: 't1', name: 'Skill', rawInput: { skill } }] });
  assert.equal(gradeTranscript(c, transcript('helper'), { arm: 'without', dependencySkills: ['helper'] }).score, 1);
  assert.ok(gradeTranscript(c, transcript('demo'), { arm: 'without', dependencySkills: ['helper'] }).score < 1);
  assert.ok(gradeTranscript(c, transcript('helper'), { arm: 'without' }).score < 1);
});

for (const failedCleanup of ['workspace', 'home']) test(`ACP runner preserves completed evidence when ${failedCleanup} cleanup fails`, async () => {
  const root = mkdtempSync(join(tmpdir(), 'acp-cleanup-'));
  const workspaces = [];
  try {
    const source = join(root, 'skill');
    mkdirSync(source);
    writeFileSync(join(source, 'SKILL.md'), '---\nname: demo\n---\nGreet.\n');
    const cases = compileFeature(feature, { uri: 'cleanup.feature' });
    let calls = 0;
    const runner = createAcpRunner({
      client: 'copilot', launch: (options) => options,
      execute: async ({ cwd }) => {
        workspaces.push(cwd);
        calls++;
        return { finalText: 'hello', toolCalls: [], raw: '', complete: true, errors: [],
          ...(failedCleanup === 'home' ? { cleanupWarnings: ['locked home'] } : {}) };
      },
      cleanup: (path) => {
        if (failedCleanup === 'workspace') throw new Error('locked workspace');
        rmSync(path, { recursive: true, force: true });
      },
    });
    const prepared = runner.prepare({ outDir: root, skillName: 'demo', skillSourceDir: source, cases });
    const result = await runner.run(cases, { ...prepared, outputDir: join(root, 'output'), runs: 1, ablation: 'with-without', model: 'fake-model' });
    assert.equal(result.status, 'partial');
    assert.equal(calls, 1);
    assert.equal(result.cases[0].withScore, 1);
    assert.match(result.caveats.at(-1), /cleanup failed/);
    const receipt = JSON.parse(readFileSync(join(root, 'traces', 'greeting', 'with-1.jsonl.receipt.json')));
    assert.equal(receipt.valid, true);
    assert.match(receipt.cleanupError, /locked/);
    assert.equal(parseAcpTrace(readFileSync(join(root, 'traces', 'greeting', 'with-1.jsonl'), 'utf8')).finalText, 'hello');
  } finally {
    for (const workspace of workspaces) if (existsSync(workspace)) rmSync(workspace, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test('ACP runner stops consistently when bounded workspace cleanup fails', async () => {
  const root = mkdtempSync(join(tmpdir(), 'acp-deferred-cleanup-'));
  try {
    const source = join(root, 'skill');
    mkdirSync(source);
    writeFileSync(join(source, 'SKILL.md'), '---\nname: demo\n---\nGreet.\n');
    const cases = compileFeature(feature, { uri: 'cleanup.feature' });
    const attempts = new Map();
    const runner = createAcpRunner({
      client: 'copilot', launch: (options) => options,
      execute: async () => ({ finalText: 'hello', toolCalls: [], raw: '', complete: true, errors: [] }),
      cleanup: (path) => {
        const count = (attempts.get(path) ?? 0) + 1;
        attempts.set(path, count);
        if (attempts.size === 1 && count === 1) throw new Error('temporarily locked');
        rmSync(path, { recursive: true, force: true });
      },
    });
    const prepared = runner.prepare({ outDir: root, skillName: 'demo', skillSourceDir: source, cases });
    const result = await runner.run(cases, { ...prepared, outputDir: join(root, 'output'), runs: 1, ablation: 'with-without', model: 'fake-model' });
    assert.equal(result.status, 'partial');
    assert.equal(result.sessions, 1);
    assert.match(result.caveats.at(-1), /workspace cleanup failed/);
    assert.equal(result.cases[0].partial, true);
    assert.match(result.cases[0].partialReason, /temporarily locked/);
    assert.deepEqual([...attempts.values()], [1]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('returned cleanup warnings preserve completed receipts and stop remaining sessions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'acp-cleanup-'));
  try {
    const source = join(root, 'skill');
    mkdirSync(source);
    writeFileSync(join(source, 'SKILL.md'), '---\nname: demo\n---\nGreet.\n');
    const cases = compileFeature(feature, { uri: 'transport.feature' });
    const runner = createAcpRunner({
      client: 'copilot', launch: () => ({}),
      execute: async () => ({ finalText: 'hello world', toolCalls: [], raw: [], complete: true, errors: [],
        cleanupWarnings: ['home cleanup warning'] }),
      cleanup: (workspace) => {
        rmSync(workspace, { recursive: true, force: true });
        return 'synthetic EBUSY cleanup warning';
      },
    });
    const prepared = runner.prepare({ outDir: root, skillName: 'demo', skillSourceDir: source, cases });
    const result = await runner.run(cases, {
      ...prepared, outputDir: join(root, 'eval-output'), runs: 1, ablation: 'with-without', model: 'fake-model',
    });
    assert.equal(result.sessions, 1);
    assert.equal(result.status, 'partial');
    const receipt = JSON.parse(readFileSync(join(root, 'traces', 'greeting', 'with-1.jsonl.receipt.json'), 'utf8'));
    assert.equal(receipt.valid, true);
    assert.match(receipt.cleanupError, /EBUSY/);
    assert.deepEqual(receipt.cleanupWarnings, ['home cleanup warning', 'synthetic EBUSY cleanup warning']);
    assert.equal(existsSync(join(root, 'traces', 'greeting', 'without-1.jsonl')), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ACP runner archives failed evidence, excludes it, and never retries', async () => {
  const root = mkdtempSync(join(tmpdir(), 'acp-failure-'));
  try {
    const source = join(root, 'skill');
    mkdirSync(source);
    writeFileSync(join(source, 'SKILL.md'), '---\nname: demo\n---\nGreet.\n');
    const cases = compileFeature(feature, { uri: 'transport.feature' });
    let calls = 0;
    const runner = createAcpRunner({
      client: 'copilot', launch: () => ({}),
      execute: async () => { calls++; throw new Error('fake transport failure'); },
    });
    const prepared = runner.prepare({ outDir: root, skillName: 'demo', skillSourceDir: source, cases });
    const result = await runner.run(cases, {
      ...prepared, outputDir: join(root, 'eval-output'), runs: 3, ablation: 'with-without', model: 'fake-model',
    });
    assert.equal(calls, 1);
    assert.equal(result.status, 'partial');
    assert.equal(result.cases[0].withScore, null);
    assert.equal(result.cases[0].invalidRuns, 1);
    assert.equal(result.canaryTouched, null);
    assert.ok(result.caveats.some((caveat) => /Canary leak check was inconclusive/.test(caveat)));
    const replay = regradeRun({ cases, tracesDir: join(root, 'traces'), parse: parseAcpTrace, requireReceipt: true });
    assert.equal(replay[0].invalidRuns, 1);
    assert.equal(replay[0].withScore, null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ACP runner executes a branded launch through the actual SDK fake subprocess', async () => {
  const root = mkdtempSync(join(tmpdir(), 'acp-sdk-runner-'));
  try {
    const source = join(root, 'skill');
    mkdirSync(source);
    writeFileSync(join(source, 'SKILL.md'), '---\nname: demo\n---\nGreet.\n');
    const cases = compileFeature(feature, { uri: 'transport.feature' });
    const runner = createAcpRunner({
      client: 'copilot',
      launch: (options) => buildAcpLaunch({
        ...options, client: 'custom', profile: 'custom', command: process.execPath,
        args: [resolve(import.meta.dirname, 'fixtures/fake-acp.mjs')], env: { FAKE_ACP_MODE: 'normal' },
      }),
    });
    const prepared = runner.prepare({ outDir: root, skillName: 'demo', skillSourceDir: source, cases });
    const result = await runner.run(cases, {
      ...prepared, outputDir: join(root, 'eval-output'), runs: 1, ablation: 'with-without',
      model: 'synthetic-model', timeoutSeconds: 5,
    });
    assert.equal(result.status, 'passed', JSON.stringify(result.caveats));
    const path = join(root, 'traces', 'greeting', 'with-1.jsonl');
    const archived = readFileSync(path, 'utf8');
    assert.equal(Array.isArray(JSON.parse(archived).transcript.raw), true, 'preserve original protocol events');
    const parsed = parseAcpTrace(archived);
    assert.equal(typeof parsed.raw, 'string', 'adapt protocol events to the shared trace contract');
    assert.equal(parsed.finalText, 'hello world');
    assert.equal(parsed.toolCalls[0].name, 'Read');
    const replay = regradeRun({
      cases, tracesDir: join(root, 'traces'), parse: parseAcpTrace, requireReceipt: true, canaryToken: prepared.canaryToken,
    });
    assert.equal(replay[0].withScore, result.cases[0].withScore);
    assert.equal(replay[0].withoutScore, result.cases[0].withoutScore);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ACP trace parser restores Skill calls and usage from raw protocol evidence', () => {
  const trace = readFileSync(resolve(import.meta.dirname, 'fixtures/acp-skill-trace.json'), 'utf8');
  const parsed = parseAcpTrace(trace);
  assert.equal(parsed.toolCalls.length, 1);
  assert.equal(parsed.toolCalls[0].name, 'Skill');
  assert.equal(parsed.toolCalls[0].title, 'Using skill: demo');
  assert.equal(parsed.toolCalls[0].status, 'completed');
  assert.deepEqual(parsed.usage.context, { used: 42, size: 200000 });
  assert.deepEqual(parsed.usage.cost, { amount: 0.0042, currency: 'USD' });
});

test('runner surfaces reported USD usage cost in case and run results', async () => {
  const root = mkdtempSync(join(tmpdir(), 'acp-cost-'));
  try {
    const source = join(root, 'skill');
    mkdirSync(source);
    writeFileSync(join(source, 'SKILL.md'), '---\nname: demo\n---\nGreet.\n');
    const runner = createAcpRunner({
      client: 'copilot',
      launch: (options) => Object.freeze({ ...options }),
      execute: async () => ({
        finalText: 'hello', toolCalls: [], raw: [], complete: true, errors: [],
        usage: { inputTokens: 12, outputTokens: 5, context: null, cost: { amount: 0.0123, currency: 'USD' }, known: true },
      }),
    });
    const cases = compileFeature(feature, { uri: 'cost.feature' });
    const prepared = runner.prepare({ outDir: root, skillName: 'demo', skillSourceDir: source, cases });
    const result = await runner.run(cases, {
      ...prepared, outputDir: join(root, 'output'), runs: 1, ablation: 'none', model: 'fake-model',
    });
    assert.equal(result.costUsd, 0.0123);
    assert.equal(result.cases[0].costUsd, 0.0123);
    const receipt = JSON.parse(readFileSync(join(root, 'traces', 'greeting', 'with-1.jsonl.receipt.json')));
    assert.deepEqual(receipt.usage.cost, { amount: 0.0123, currency: 'USD' });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ACP replay checks canaries and trace assertions inside structured raw events', () => {
  const parsed = parseAcpTrace(JSON.stringify({
    type: 'ai-evals.acp', schemaVersion: 1, transcript: {
      finalText: 'hello', toolCalls: [], complete: true,
      raw: [{ direction: 'incoming', text: 'prefix-canary-secret-suffix' }],
    },
  }));
  const grade = gradeTranscript({
    schemaVersion: 2, id: 'raw-events', prompt: 'Say hello.', shouldTrigger: false,
    checks: [{ name: 'protocol-content', type: 'contains', target: 'trace', value: 'prefix-canary-secret-suffix' }],
  }, parsed, { arm: 'with', canaryToken: 'canary-secret' });
  assert.equal(grade.checks.find((check) => check.name === 'protocol-content').passed, true);
  assert.equal(grade.checks.find((check) => check.name === 'canary').passed, false);
});

test('Copilot native skill events and anonymous ACP reads grade identically live and replay', async () => {
  const root = mkdtempSync(join(tmpdir(), 'acp-copilot-tools-'));
  try {
    const source = join(root, 'skill');
    mkdirSync(source);
    writeFileSync(join(source, 'SKILL.md'), '---\nname: demo\n---\nGreet.\n');
    const cases = compileFeature(feature.replace('@should-not-trigger', '@should-trigger'), { uri: 'copilot-tools.feature' });
    const transcript = {
      finalText: 'hello', complete: true, errors: [], raw: [],
      toolCalls: [
        { title: 'Using skill: demo', kind: 'other', rawInput: { skill: 'demo' }, status: 'completed' },
        { title: 'Viewing input.txt', kind: 'read', rawInput: { path: 'input.txt' }, status: 'completed' },
        { title: 'Searching files', kind: 'search', rawInput: { pattern: '*.md' }, status: 'completed' },
      ],
    };
    const runner = createAcpRunner({
      client: 'copilot', launch: (options) => Object.freeze({ ...options }), execute: async () => transcript,
    });
    const prepared = runner.prepare({ outDir: root, skillName: 'demo', skillSourceDir: source, cases });
    const result = await runner.run(cases, {
      ...prepared, outputDir: join(root, 'eval-output'), runs: 1, ablation: 'none', model: 'fake-model',
    });
    assert.equal(result.status, 'passed', JSON.stringify(result.caveats));
    assert.equal(result.cases[0].withScore, 1);
    assert.equal(transcript.toolCalls[0].name, undefined, 'do not mutate the native evidence');
    const replay = regradeRun({
      cases, tracesDir: join(root, 'traces'), parse: parseAcpTrace,
      canaryToken: prepared.canaryToken, requireReceipt: true,
    });
    assert.equal(replay[0].withScore, 1);
    assert.equal(replay[0].invalidRuns, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('anonymous ACP reads preserve fixture-denial checks and do not imply native tool names', () => {
  const c = {
    schemaVersion: 2, id: 'native-read', prompt: 'Read fixture.', fixtures: true, shouldTrigger: false,
    checks: [{ name: 'answer', type: 'contains', value: 'hello' }],
  };
  const parse = (toolCalls) => parseAcpTrace(JSON.stringify({
    type: 'ai-evals.acp', schemaVersion: 1,
    transcript: { finalText: 'hello', complete: true, raw: [], toolCalls },
  }));
  const read = { kind: 'read', rawInput: { path: 'input.txt' }, status: 'completed' };
  const allowed = parse([read]);
  assert.equal(gradeTranscript(c, allowed, { arm: 'without' }).score, 1);
  assert.equal(allowed.toolCalls[0].name, undefined);
  const denied = gradeTranscript(c, parse([{ ...read, status: 'failed', rawOutput: 'Permission denied' }]), { arm: 'without' });
  assert.equal(denied.invalid, true);
  assert.match(denied.errors[0].diagnostic, /reads were refused/);
  const order = gradeTranscript({
    ...c, checks: [{ name: 'order', type: 'tool_order', before: 'Skill', after: 'view' }],
  }, allowed, { arm: 'without' });
  assert.equal(order.invalid, true, 'a category is not a fabricated native tool name');
});

test('unrecognized anonymous tools cannot be mistaken for skill evidence', () => {
  for (const call of [
    { kind: 'other', title: 'Using skill: demo' },
    { kind: 'other', title: 'Using skill: demo', rawInput: { skill: 'different' } },
    { kind: 'other', title: 'Some other tool', rawInput: { skill: 'demo' } },
    { kind: 'other', title: 'Using skill: ', rawInput: { skill: '' } },
  ]) {
    const parsed = parseAcpTrace(JSON.stringify({
      type: 'ai-evals.acp', schemaVersion: 1,
      transcript: { finalText: 'hello', complete: true, raw: [], toolCalls: [call] },
    }));
    const grade = gradeTranscript({
      schemaVersion: 2, id: 'skill', prompt: 'Invoke demo.', shouldTrigger: true,
      checks: [{ name: 'answer', type: 'contains', value: 'hello' }],
    }, parsed, { arm: 'with' });
    assert.equal(grade.invalid, true);
    assert.match(grade.errors[0].diagnostic, /tool-call evidence is missing/);
  }
});

for (const client of ['claude', 'copilot']) for (const withBaseline of [true, false]) test(`${client} ablates the instruction file ${withBaseline ? 'against a baseline' : 'against none'} without staging or grading a skill`, async () => {
  const root = mkdtempSync(join(tmpdir(), 'acp-runner-instructions-'));
  try {
    const candidate = join(root, 'candidate.md');
    const baseline = join(root, 'baseline.md');
    writeFileSync(candidate, 'Candidate guidance.\n');
    writeFileSync(baseline, 'Baseline guidance.\n');
    const contextRoot = join(root, 'checkout');
    mkdirSync(join(contextRoot, 'docs'), { recursive: true });
    writeFileSync(join(contextRoot, 'docs', 'guide.md'), 'Shared repository context.');
    const memoryFile = client === 'claude' ? 'CLAUDE.md' : 'AGENTS.md';
    const cases = compileFeature(feature.replace('@should-not-trigger', '@should-trigger'), { uri: 'instructions.feature' });
    const launches = [];
    const runner = createAcpRunner({
      client,
      launch: (options) => options,
      execute: async (options) => {
        const staged = join(options.cwd, memoryFile);
        launches.push({
          instructions: existsSync(staged) ? readFileSync(staged, 'utf8') : null,
          context: readFileSync(join(options.cwd, 'docs', 'guide.md'), 'utf8'),
          projectInstructions: options.projectInstructions,
          skillName: options.skillName,
          skills: readdirSync(join(options.cwd, client === 'claude' ? '.claude' : '.github', 'skills')),
        });
        return { finalText: 'hello', toolCalls: [], raw: 'hello', complete: true, usage: null, errors: [] };
      },
    });
    const prepared = runner.prepare({
      outDir: root, cases, ablationSubject: 'instructions',
      instructionFile: candidate, baselineInstructionFile: withBaseline ? baseline : null,
      context: { root: contextRoot, paths: ['docs'] },
    });
    assert.equal(prepared.skillSnapshot, null);
    assert.match(prepared.contextHash, /^[a-f0-9]{64}$/);
    assert.equal(prepared.skillHash, null);
    assert.equal(prepared.baselineInstructionHash === null, !withBaseline);
    const result = await runner.run(cases, { ...prepared, outputDir: join(root, 'eval-output'), runs: 1, ablation: 'with-without', model: 'fake-model' });
    assert.deepEqual(launches, [
      // Repository context is environment: only the instruction file differs between arms.
      { instructions: 'Candidate guidance.\n', context: 'Shared repository context.', projectInstructions: true, skillName: undefined, skills: [] },
      { instructions: withBaseline ? 'Baseline guidance.\n' : null, context: 'Shared repository context.', projectInstructions: withBaseline, skillName: undefined, skills: [] },
    ]);
    assert.equal(result.status, 'passed', JSON.stringify(result.caveats));
    const receipt = JSON.parse(readFileSync(join(root, 'traces', 'greeting', 'with-1.jsonl.receipt.json')));
    assert.equal(receipt.grade.checks.some((check) => check.name === 'skill-trigger'), false, 'no skill is under test');
    const replay = regradeRun({ cases, tracesDir: join(root, 'traces'), parse: parseAcpTrace,
      canaryToken: prepared.canaryToken, requireReceipt: true, ablationSubject: 'instructions' });
    assert.equal(replay[0].withScore, 1);
    const skillReplay = regradeRun({ cases, tracesDir: join(root, 'traces'), parse: parseAcpTrace,
      canaryToken: prepared.canaryToken, requireReceipt: true });
    assert.ok(skillReplay[0].withScore < 1, 'replaying as a skill suite would wrongly demand a Skill call');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('instructions ablation refuses skills and a missing candidate', async () => {
  const root = mkdtempSync(join(tmpdir(), 'acp-runner-instructions-bad-'));
  try {
    const cases = compileFeature(feature, { uri: 'bad.feature' });
    const runner = createAcpRunner({ client: 'claude', launch: (o) => o, execute: async () => { throw new Error('must not launch'); } });
    const source = join(root, 'skill');
    mkdirSync(source);
    writeFileSync(join(source, 'SKILL.md'), '---\nname: demo\n---\n');
    const candidate = join(root, 'c.md');
    writeFileSync(candidate, 'x\n');
    assert.throws(() => runner.prepare({ outDir: root, cases, ablationSubject: 'instructions' }), /requires a candidate/);
    assert.throws(() => runner.prepare({ outDir: root, cases, ablationSubject: 'instructions', instructionFile: candidate, skillName: 'demo', skillSourceDir: source }), /stages no skill/);
    assert.throws(() => runner.prepare({ outDir: root, cases, skillName: 'demo', skillSourceDir: source, baselineInstructionFile: candidate }), /requires an instructions ablation/);
    await assert.rejects(runner.run(cases, { ablationSubject: 'instructions', instructionSnapshot: null, outputDir: join(root, 'o'), runs: 1, ablation: 'with-without', model: 'm' }), /requires a candidate instruction file/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
