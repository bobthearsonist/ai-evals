import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { acpAnswerText, authenticationRequired, buildAcpLaunch, executeAcp, validateAcpProfile } from '../local/acp.mjs';
import { ACP_CLIENTS } from '../local/acp-clients.mjs';
import { createAcpWorkspace } from '../local/acp-workspace.mjs';
import { prepareAcpEnvironment } from '../local/acp-isolation.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const fake = resolve(import.meta.dirname, 'fixtures', 'fake-acp.mjs');

test('Copilot judge requests tool exclusion without advertising a runtime guarantee', () => {
  const options = {
    client: 'copilot', mode: 'judge', profile: 'ai-evals-judge',
    cwd: root, model: 'judge-model', command: resolve(root, 'copilot.exe'),
    requiredCapabilities: ['tool-exclusion', 'skill-exclusion', 'mcp-exclusion', 'fixed-model'],
  };
  const profile = validateAcpProfile(options);
  assert.equal(profile.valid, true, profile.errors.join('; '));
  assert.equal(profile.command, options.command);
  assert.equal(profile.args[profile.args.indexOf('--available-tools') + 1], '--add-dir');
  assert.equal(profile.args.includes('--allow-tool'), false);
  assert.ok(profile.args.includes('--disable-builtin-mcps'));
  assert.ok(profile.args.includes('--no-custom-instructions'));
  assert.ok(validateAcpProfile({ ...options, projectInstructions: true }).args.includes('--no-custom-instructions'),
    'project instructions are a candidate input, never a judge input');
  assert.equal(profile.judgeIsolation.enforced, false);
  assert.equal(profile.judgeIsolation.configuration, 'cli-flags');
  assert.equal(profile.judgeIsolation.toolAudit, 'reject-observed-calls-and-permission-requests');
  for (const capability of ['tool-free', 'skills-free', 'mcp-free']) {
    assert.equal(validateAcpProfile({ ...options, requiredCapabilities: [capability] }).valid, false);
  }
  for (const override of [{ env: {} }, { args: [] }, { sessionMeta: {} }, { mcpServers: [{}] }]) {
    assert.equal(validateAcpProfile({ ...options, ...override }).valid, false);
  }
});

test('only the pinned Copilot standalone tool notice is excluded from answer text', () => {
  const notice = 'Info: Disabled tools: create, powershell, sql, tool2, mcp-tool';
  const profile = validateAcpProfile({ client: 'copilot', cwd: root });
  const initialize = { method: 'initialize', result: { agentInfo: { name: 'Copilot', version: profile.expectedAgentVersion } } };
  const chunk = (text) => ({ method: 'session/update', params: {
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  } });
  const events = [initialize, chunk(notice), chunk('5 x 9 + 3 = 48 books.')];
  assert.equal(acpAnswerText(events, notice + '5 x 9 + 3 = 48 books.'), '5 x 9 + 3 = 48 books.');
  assert.equal(acpAnswerText(events, 'already normalized'), 'already normalized');
  assert.equal(events[1].params.update.content.text, notice);
  for (const raw of [
    [chunk(notice), chunk('answer')],
    [initialize, chunk('answer'), chunk(notice)],
    [initialize, chunk(notice + '\nChange SQL settings.')],
    [initialize, chunk(notice)],
    [initialize, chunk('Info: Disabled tools: sql. Change SQL settings.'), chunk('answer')],
    [{ ...initialize, result: { agentInfo: { name: 'Copilot', version: 'unsupported' } } }, chunk(notice), chunk('answer')],
    [{ ...initialize, result: { agentInfo: { name: 'Another client', version: profile.expectedAgentVersion } } }, chunk(notice), chunk('answer')],
    [initialize, chunk('Info: Disabled tools: sql\n'), chunk('answer')],
  ]) {
    const fallback = raw.filter((event) => event.params?.update).map((event) => event.params.update.content.text).join('');
    assert.equal(acpAnswerText(raw, fallback), fallback);
  }
});

function fakeOptions(mode = 'normal', overrides = {}) {
  return buildAcpLaunch({
    client: 'custom',
    profile: 'custom',
    mode: 'candidate',
    command: process.execPath,
    args: [fake],
    cwd: root,
    prompt: 'Respond with a synthetic result.',
    timeoutMs: 2_000,
    env: { FAKE_ACP_MODE: mode },
    ...overrides,
  });
}

async function assertProcessStopped(result) {
  const init = result.raw.find((event) => event.method === 'initialize' && event.result?.agentInfo?.name === 'fake-acp');
  assert.ok(init, 'fake agent initialization must be captured');
  const pid = Number(init.result.agentInfo.version);
  assert.ok(Number.isInteger(pid) && pid > 0);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.throws(() => process.kill(pid, 0));
}

test('buildAcpLaunch creates a side-effect-free launch and frozen judge isolation profile', () => {
  const valid = validateAcpProfile({
    client: 'claude',
    mode: 'judge',
    profile: 'ai-evals-judge',
    cwd: root,
    model: 'claude-test-model',
    requiredCapabilities: ['tool-exclusion', 'skill-exclusion', 'mcp-exclusion', 'fixed-model'],
  });
  assert.equal(valid.valid, true);
  assert.equal(valid.mode, 'judge');
  assert.deepEqual(valid.judgeIsolation, {
    profile: 'ai-evals-judge',
    enforced: false,
    tools: false,
    skills: false,
    mcp: false,
    configuration: 'adapter-options',
    workspacePolicy: 'sterile-git',
    toolAudit: 'reject-observed-calls-and-permission-requests',
  });
  assert.equal(valid.command, process.execPath);
  assert.match(valid.args[0], /local[\\/]claude-acp.mjs$/);
  assert.deepEqual(valid.mcpServers, []);
  assert.equal(valid.sessionMeta.disableBuiltInTools, true);
  assert.deepEqual(valid.sessionMeta.claudeCode.options.tools, []);
  assert.deepEqual(valid.sessionMeta.claudeCode.options.skills, []);
  assert.deepEqual(valid.sessionMeta.claudeCode.options.settingSources, []);
  assert.equal(valid.sessionMeta.claudeCode.options.strictMcpConfig, true);
  assert.equal(valid.sessionMeta.claudeCode.options.model, 'claude-test-model');
  assert.equal(valid.expectedAgentVersion, '0.94.0');

  assert.equal(validateAcpProfile({ client: 'copilot', mode: 'judge', profile: 'copilot', cwd: root, model: 'x' }).valid, false);
  assert.equal(validateAcpProfile({ client: 'copilot', mode: 'candidate', cwd: root, requiredCapabilities: ['mcp-exclusion'] }).valid, true);
  for (const client of ['copilot', 'claude']) {
    const candidate = validateAcpProfile({ client, mode: 'candidate', cwd: root, model: 'candidate-model', skillName: 'demo' });
    assert.equal(candidate.valid, true, candidate.errors.join(';'));
    assert.equal(candidate.isolatedClient, client);
    assert.equal(candidate.capabilities.mcpExclusion, true);
    assert.deepEqual(candidate.mcpServers, []);
    assert.equal(validateAcpProfile({ client, cwd: root, env: { HOME: 'ambient' } }).valid, false);
    assert.equal(validateAcpProfile({ client, cwd: root, sessionMeta: { override: true } }).valid, false);
    assert.equal(validateAcpProfile({ client, cwd: root, args: ['--unsafe'] }).valid, false);
    if (client === 'claude') {
      assert.deepEqual(candidate.sessionMeta.claudeCode.options.settingSources, ['project']);
      assert.deepEqual(candidate.sessionMeta.claudeCode.options.skills, ['demo']);
      assert.deepEqual(candidate.sessionMeta.claudeCode.options.tools, ['Read', 'Glob', 'Grep', 'Skill']);
      assert.equal(candidate.sessionMeta.claudeCode.options.strictMcpConfig, true);
    } else {
      for (const flag of ['--no-custom-instructions', '--disable-builtin-mcps', '--no-auto-update', '--no-bash-env']) {
        assert.ok(candidate.args.includes(flag), flag);
      }
      assert.ok(candidate.args.includes('skill'));
    }
  }
  const claudeSettings = (cwd) => validateAcpProfile({ client: 'claude', cwd, model: 'm' }).sessionMeta.claudeCode.options.settings;
  const generated = claudeSettings(join(root, 'ai-evals-acp-workspace-Ab12Cd'));
  assert.equal(generated.disableAllHooks, true);
  assert.deepEqual(generated.claudeMdExcludes, ['!**/ai-evals-acp-workspace-Ab12Cd/**'],
    'ancestor CLAUDE.md files, such as ~/.claude/CLAUDE.md above a profile temp directory, are excluded');
  assert.equal(generated.permissions.blockReadsOutsideWorkingDirectories, true);
  assert.deepEqual(claudeSettings(`${join(root, 'odd name (1)[x]')}${sep}`).claudeMdExcludes, ['!**/odd?name??1??x?/**']);
  assert.deepEqual(claudeSettings('C:\\').claudeMdExcludes, ['**'], 'a filesystem-root cwd keeps no memory files');
  assert.deepEqual(claudeSettings('/').claudeMdExcludes, ['**']);
  const withDependencies = validateAcpProfile({ client: 'claude', cwd: root, model: 'm', skillName: 'demo', skillDependencies: ['helper'] });
  assert.equal(withDependencies.valid, true, withDependencies.errors.join(';'));
  assert.deepEqual(withDependencies.sessionMeta.claudeCode.options.skills, ['demo', 'helper']);
  assert.deepEqual(validateAcpProfile({ client: 'claude', cwd: root, model: 'm', skillDependencies: ['helper'] })
    .sessionMeta.claudeCode.options.skills, ['helper'], 'the without arm still exposes its dependencies');
  for (const skillDependencies of ['helper', ['../escape'], ['demo']]) {
    assert.equal(validateAcpProfile({ client: 'claude', cwd: root, skillName: 'demo', skillDependencies }).valid, false);
  }
  assert.equal(validateAcpProfile({ client: 'opencode', cwd: root }).valid, false);
  const withInstructions = validateAcpProfile({ client: 'copilot', cwd: root, projectInstructions: true });
  assert.equal(withInstructions.valid, true);
  assert.ok(!withInstructions.args.includes('--no-custom-instructions'));
  assert.equal(validateAcpProfile({ client: 'copilot', cwd: root, projectInstructions: 'yes' }).valid, false);
  assert.throws(() => buildAcpLaunch({
    client: 'claude', mode: 'judge', profile: 'ai-evals-judge', cwd: root, model: 'x',
    sessionMeta: { disableBuiltInTools: false },
  }), /does not allow overriding/);
  assert.throws(() => buildAcpLaunch({
    client: 'claude', mode: 'judge', profile: 'ai-evals-judge', cwd: root, model: 'x',
    mcpServers: [{ name: 'ambient', type: 'http', url: 'https://example.invalid' }],
  }), /does not allow ACP MCP servers/);
  assert.throws(() => buildAcpLaunch({
    client: 'claude', mode: 'judge', profile: 'ai-evals-judge', cwd: root, model: 'x',
    sessionMeta: { claudeCode: { options: { mcpServers: [{ name: 'ambient' }] } } },
  }), /does not allow claudeCode.options.mcpServers/);
  assert.throws(() => buildAcpLaunch({
    client: 'opencode', mode: 'candidate', profile: 'opencode', cwd: root,
    prompt: 'p', requiredCapabilities: ['mcp-free'],
  }), /does not provide required capability: mcp-free/);
});

test('native profile combinations reject mismatches while custom profiles remain explicit', () => {
  for (const client of Object.keys(ACP_CLIENTS)) {
    for (const profile of [...Object.keys(ACP_CLIENTS), 'ai-evals-judge']) {
      for (const mode of ['candidate', 'judge']) {
        const options = { client, profile, mode, cwd: root, model: 'selected-model',
          ...(profile === 'custom' ? { command: process.execPath, args: [fake] } : {}) };
        const expected = mode === 'judge'
          ? ['claude', 'copilot'].includes(client) && profile === 'ai-evals-judge'
          : profile === 'custom' || (profile === client && ['claude', 'copilot'].includes(client));
        assert.equal(validateAcpProfile(options).valid, expected, JSON.stringify(options));
      }
    }
  }
  for (const client of ['toString', '__proto__', 'missing', ['copilot'], null]) {
    assert.equal(validateAcpProfile({ client, cwd: root }).valid, false);
  }
});

test('judge launches reject an ambient cwd and recheck owned workspace state before spawning', async () => {
  const options = { client: 'copilot', mode: 'judge', profile: 'ai-evals-judge',
    model: 'synthetic-model', prompt: 'Judge.', cwd: root };
  assert.throws(() => buildAcpLaunch(options), /caller-owned sterile/);
  const workspace = createAcpWorkspace();
  try {
    const launch = buildAcpLaunch({ ...options, cwd: workspace.path, workspace });
    writeFileSync(resolve(workspace.path, 'SKILL.md'), 'ambient instruction');
    await assert.rejects(executeAcp(launch), /must contain only its Git boundary/);
  } finally { workspace.dispose(); }
  const disposed = createAcpWorkspace();
  const launch = buildAcpLaunch({ ...options, cwd: disposed.path, workspace: disposed });
  disposed.dispose();
  await assert.rejects(executeAcp(launch), /active, caller-owned/);
  assert.throws(() => buildAcpLaunch({ ...options, workspace: { path: root } }), /caller-owned sterile/);
});

for (const client of ['claude', 'copilot']) test(`${client} judge transport uses its supplied sterile cwd and preserves cleanup warnings`, async () => {
  const workspace = createAcpWorkspace();
  try {
    const launch = buildAcpLaunch({
      client, mode: 'judge', profile: 'ai-evals-judge',
      cwd: workspace.path, workspace, prompt: 'Judge.', model: 'synthetic-model',
    });
    let home;
    const result = await executeAcp(launch, {
      prepareEnvironment: (selected) => {
        assert.equal(selected, client);
        const isolated = prepareAcpEnvironment(client, { credentials: {} });
        home = isolated.home;
        return { ...isolated, cleanup: () => { isolated.cleanup(); return 'synthetic home cleanup warning'; } };
      },
      spawnProcess: (command, args, options) => {
        assert.equal(command, launch.command);
        assert.deepEqual(args, launch.args);
        return spawn(process.execPath, [fake, '--mode=judge-workspace', `--version=${launch.expectedAgentVersion}`], options);
      },
    });
    assert.equal(result.complete, true, result.errors.join('; '));
    assert.deepEqual(JSON.parse(result.finalText), { cwd: workspace.path, sessionCwd: workspace.path, files: ['.git'] });
    assert.deepEqual(result.cleanupWarnings, ['synthetic home cleanup warning']);
    assert.equal(existsSync(home), false);
    assert.equal(existsSync(workspace.path), true, 'the transport must not dispose caller resources');
  } finally { workspace.dispose(); }
});

test('judge transport rejects observed tool calls, permission attempts, and mismatched versions', async () => {
  for (const [mode, version, expected] of [
    ['normal', ACP_CLIENTS.copilot.expectedVersion, /tool calls or permission requests/],
    ['permission-only', ACP_CLIENTS.copilot.expectedVersion, /tool calls or permission requests/],
    ['normal', 'unsupported', /requires agent/],
  ]) {
    const workspace = createAcpWorkspace();
    try {
      const launch = buildAcpLaunch({ client: 'copilot', mode: 'judge', profile: 'ai-evals-judge',
        cwd: workspace.path, workspace, prompt: 'Judge.', model: 'synthetic-model' });
      const result = await executeAcp(launch, {
        prepareEnvironment: () => prepareAcpEnvironment('copilot', { credentials: {} }),
        spawnProcess: (_command, _args, options) => spawn(process.execPath, [fake, `--mode=${mode}`, `--version=${version}`], options),
      });
      assert.equal(result.complete, false);
      assert.match(result.errors.join('; '), expected);
      if (version === 'unsupported') assert.equal(result.raw.some((event) => event.method === 'session/prompt'), false);
      if (mode === 'permission-only') {
        assert.equal(result.toolCalls.length, 0);
        assert.ok(result.raw.some((event) => event.result?.outcome?.outcome === 'cancelled'));
      }
    } finally { workspace.dispose(); }
  }
});

test('missing ACP executable returns an actionable client, profile and path error', async () => {
  const executable = resolve(root, 'missing-acp.exe');
  const result = await executeAcp(fakeOptions('normal', { command: executable }));
  assert.equal(result.complete, false);
  assert.match(result.errors.join('; '), /ACP client custom \(profile custom\)/);
  assert.ok(result.errors.join('; ').includes(executable));
  assert.match(result.errors.join('; '), /Verify the executable exists/);
});

test('isolated-home cleanup errors are returned without mutating the frozen transcript', async () => {
  const options = buildAcpLaunch({
    client: 'copilot', mode: 'candidate', command: process.execPath,
    cwd: root, prompt: 'Synthetic cleanup test.', timeoutMs: 2_000,
  });
  const transcript = Object.freeze({ finalText: 'ok', complete: true, errors: Object.freeze([]) });
  const result = await executeAcp(options, {
    prepareEnvironment: () => ({ env: {}, cleanup() { throw new Error('locked home'); } }),
    executeConfigured: async () => transcript,
  });
  assert.notEqual(result, transcript);
  assert.match(result.cleanupWarnings.join('; '), /locked home/);
  assert.equal(result.finalText, 'ok');
  assert.equal(Object.isFrozen(transcript), true);
});

test('native instruction input evidence is retained before isolated-home cleanup', async () => {
  const options = buildAcpLaunch({
    client: 'copilot', cwd: root, model: 'synthetic-model',
    prompt: 'Synthetic instruction capture.', timeoutMs: 2_000,
  });
  const order = [];
  const result = await executeAcp(options, {
    prepareEnvironment: () => ({ env: { COPILOT_HOME: 'isolated-home' }, cleanup() { order.push('cleanup'); } }),
    executeConfigured: async () => ({
      finalText: 'ok', complete: true, errors: [],
      raw: [{ direction: 'in', method: 'session/new', result: { sessionId: 'native-session' } }],
    }),
    captureInstructions: (input) => {
      assert.deepEqual(input, { cwd: root, copilotHome: 'isolated-home', sessionId: 'native-session' });
      order.push('capture');
      return { status: 'observed-model-input', events: [] };
    },
  });
  assert.deepEqual(order, ['capture', 'cleanup']);
  assert.equal(result.nativeInstructions.status, 'observed-model-input');
  let cleaned = false;
  const unavailable = await executeAcp(options, {
    prepareEnvironment: () => ({ env: {}, cleanup() { cleaned = true; } }),
    executeConfigured: async () => ({ finalText: 'ok', complete: true, errors: [], raw: [] }),
    captureInstructions: () => { throw new Error('unreadable native evidence'); },
  });
  assert.equal(cleaned, true);
  assert.equal(unavailable.nativeInstructions.status, 'unavailable');
});

test('real ACP child process streams text, tool calls, usage and protocol events', async () => {
  const result = await executeAcp(fakeOptions());
  assert.equal(result.complete, true, JSON.stringify(result));
  assert.equal(result.finalText, 'hello world');
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(result.toolCalls.length, 1);
  assert.deepEqual(result.toolCalls[0], {
    id: 'tool-1',
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tool-1',
    name: 'Read',
    title: 'Read input',
    rawInput: { path: 'input.txt' },
    status: 'completed',
    rawOutput: 'fixture data',
  });
  assert.deepEqual(result.usage, {
    inputTokens: null,
    outputTokens: null,
    context: { used: 17, size: 1000 },
    cost: { amount: 0.002, currency: 'USD' },
    known: true,
  });
  assert.ok(result.raw.some((event) => event.method === 'initialize' && event.direction === 'out'));
  assert.ok(result.raw.some((event) => event.method === 'session/new'));
  assert.ok(result.raw.some((event) => event.method === 'session/prompt'));
  assert.ok(Object.isFrozen(result.raw));
  assert.ok(Object.isFrozen(result.raw[0]));
  await assertProcessStopped(result);
});

test('permissions are denied by default; unknown usage is null rather than fabricated zero', async () => {
  const permission = await executeAcp(fakeOptions('permission'));
  assert.equal(permission.complete, true);
  const request = permission.raw.find((event) => event.method === 'session/request_permission');
  assert.ok(request);
  assert.ok(permission.raw.some((event) => event.direction === 'in' && event.method === 'session/request_permission'));
  assert.ok(permission.raw.some((event) => (
    event.direction === 'out' &&
    event.method === 'session/request_permission' &&
    event.result?.outcome?.outcome === 'cancelled'
  )));
  assert.deepEqual(permission.usage, {
    inputTokens: null,
    outputTokens: null,
    context: { used: 17, size: 1000 },
    cost: { amount: 0.002, currency: 'USD' },
    known: true,
  });

  const unknown = await executeAcp(fakeOptions('unknown-usage'));
  assert.equal(unknown.complete, true);
  assert.deepEqual(unknown.usage, {
    inputTokens: null,
    outputTokens: null,
    context: null,
    cost: null,
    known: false,
  });
  await assertProcessStopped(permission);
  await assertProcessStopped(unknown);
});

test('protocol errors and abnormal stop reasons fail the ACP completion result', async () => {
  const errored = await executeAcp(fakeOptions('error'));
  assert.equal(errored.complete, false);
  assert.ok(errored.errors.length > 0);

  const refused = await executeAcp(fakeOptions('refusal'));
  assert.equal(refused.complete, false);
  assert.equal(refused.stopReason, 'refusal');
  assert.match(refused.errors.join(' '), /stop reason: refusal/);
  await assertProcessStopped(errored);
  await assertProcessStopped(refused);
});

test('deadline sends session/cancel and reaps the child process', async () => {
  const timed = await executeAcp(fakeOptions('timeout', { timeoutMs: 2_500 }));
  assert.equal(timed.complete, false);
  assert.equal(timed.stopReason, 'cancelled');
  assert.ok(timed.raw.some((event) => event.direction === 'out' && event.method === 'session/cancel'));
  assert.match(timed.errors.join(' '), /timeout/);
  await assertProcessStopped(timed);
});

test('model selection uses ACP session config options and execution validates required inputs', async () => {
  const result = await executeAcp(fakeOptions('normal', { model: 'selected-model' }));
  assert.equal(result.complete, true, JSON.stringify(result));
  assert.equal(result.model, 'selected-model');
  assert.ok(result.raw.some((event) => event.method === 'session/set_config_option'));
  const selection = result.raw.find((event) => event.method === 'session/set_config_option' && event.direction === 'out');
  assert.equal(selection.params.value, 'selected-model');
  await assert.rejects(
    executeAcp({
      command: 'x',
      args: [],
      cwd: root,
      prompt: 'p',
      timeoutMs: 10,
      mode: 'judge',
      profile: 'ai-evals-judge',
      judgeIsolation: { profile: 'ai-evals-judge', enforced: true, tools: false, skills: false, mcp: false },
    }),
    /must come from buildAcpLaunch/,
  );
});

test('ACP model selection handles grouped values and refuses unavailable models before prompting', async () => {
  const grouped = await executeAcp(fakeOptions('grouped-models', { model: 'selected-model' }));
  assert.equal(grouped.complete, true, JSON.stringify(grouped.errors));
  assert.equal(grouped.model, 'selected-model');
  const unavailable = await executeAcp(fakeOptions('normal', { model: 'unavailable-model' }));
  assert.equal(unavailable.complete, false);
  assert.match(unavailable.errors.join('; '), /did not expose a selectable model/);
  assert.equal(unavailable.raw.some((event) => event.method === 'session/prompt'), false);
  await assertProcessStopped(grouped);
  await assertProcessStopped(unavailable);
});

test('every native execution resolves the credential again and passes it only to the child', async () => {
  const options = buildAcpLaunch({
    client: 'claude', cwd: root, model: 'synthetic-model', prompt: 'Synthetic credential test.', timeoutMs: 2_000,
  });
  const issued = [];
  const seen = [];
  const execute = () => executeAcp(options, {
    // Synthetic values only; no real credential is read.
    resolveCredentials: (client) => {
      assert.equal(client, 'claude');
      issued.push(`synthetic-token-${issued.length + 1}`);
      return { CLAUDE_CODE_OAUTH_TOKEN: issued.at(-1) };
    },
    executeConfigured: async (launch, environment) => {
      // Record which issued value arrived (0 for anything else), never the value.
      seen.push({ issued: issued.indexOf(environment.CLAUDE_CODE_OAUTH_TOKEN) + 1, home: environment.HOME });
      return { finalText: 'ok', toolCalls: [], raw: [], complete: true, errors: [] };
    },
  });
  const results = [await execute(), await execute()];
  assert.deepEqual(seen.map(({ issued: number }) => number), [1, 2]);
  assert.notEqual(seen[0].home, seen[1].home, 'each execution gets its own temporary home');
  for (const { home } of seen) assert.equal(existsSync(home), false, 'the temporary home is removed');
  assert.equal(JSON.stringify(results).includes('synthetic-token'), false, 'the credential is not in the transcript');
});

test('an ACP auth_required rejection keeps its JSON-RPC code and counts as an authentication failure', async () => {
  const rejected = await executeAcp(fakeOptions('auth-required'));
  assert.equal(rejected.complete, false);
  assert.equal(rejected.finalText, 'Failed to authenticate: OAuth token revoked.');
  assert.match(rejected.errors.join('; '), /Authentication required/);
  assert.ok(rejected.raw.some((event) => event.direction === 'error' && event.code === -32000));
  assert.equal(authenticationRequired(rejected), true);

  const errored = await executeAcp(fakeOptions('error'));
  assert.ok(errored.raw.some((event) => event.direction === 'error' && Number.isInteger(event.code) && event.code !== -32000));
  assert.equal(authenticationRequired(errored), false, 'other protocol errors are not authentication failures');
  const answered = await executeAcp(fakeOptions());
  assert.equal(authenticationRequired(answered), false);
  await assertProcessStopped(rejected);
  await assertProcessStopped(errored);
  await assertProcessStopped(answered);
});
