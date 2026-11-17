import { ACP_CLIENTS, acpClient, judgeIsolationFor } from './acp-clients.mjs';
import { assertAcpWorkspace } from './acp-workspace.mjs';

const CAPABILITY_KEYS = Object.freeze({
  'tool-free': 'toolFree', 'skills-free': 'skillsFree', 'mcp-free': 'mcpFree',
  'tool-exclusion': 'toolExclusion', 'skill-exclusion': 'skillExclusion', 'mcp-exclusion': 'mcpExclusion',
  'fixed-model': 'fixedModel', 'session-cancel': 'sessionCancel',
});
const BUILT_LAUNCHES = new WeakMap();

export function validateAcpProfile({
  client, mode = 'candidate', model, cwd, profile, requiredCapabilities = [],
  command, args, env, sessionMeta, mcpServers, skillName, skillDependencies = [], projectInstructions = false,
} = {}) {
  const selectedProfile = profile ?? client;
  const definition = acpClient(client);
  const custom = selectedProfile === 'custom';
  const judge = selectedProfile === 'ai-evals-judge';
  const nativeCandidate = !custom && !judge && definition?.nativeCandidate && mode === 'candidate';
  const strategy = custom ? ACP_CLIENTS.custom : definition;
  const errors = [];
  if (!['candidate', 'judge'].includes(mode)) errors.push(`unsupported ACP mode: ${mode}`);
  if (!definition) errors.push(`unsupported ACP client: ${client}`);
  if (typeof cwd !== 'string' || !cwd || !isAbsolutePath(cwd)) errors.push('cwd must be an absolute path');
  if (model !== undefined && (typeof model !== 'string' || !model.trim())) errors.push('model must be a non-empty string');
  if (mcpServers !== undefined && !Array.isArray(mcpServers)) errors.push('mcpServers must be an array');
  if (typeof projectInstructions !== 'boolean') errors.push('projectInstructions must be a boolean');
  if (!Array.isArray(requiredCapabilities) || requiredCapabilities.some((capability) => typeof capability !== 'string')) {
    errors.push('requiredCapabilities must be an array of capability names');
  }
  if (args !== undefined && !Array.isArray(args)) errors.push('args must be an array');
  if (env !== undefined && (!env || typeof env !== 'object' || Array.isArray(env))) errors.push('env must be an object');
  if (mode === 'judge' && !judge) errors.push('judge mode requires the ai-evals-judge profile');
  if (!custom && !judge && selectedProfile !== client) errors.push('native ACP client must match its profile');
  if (!custom && !judge && !Object.hasOwn(ACP_CLIENTS, selectedProfile)) errors.push(`unsupported ACP profile: ${selectedProfile}`);
  if (!custom && !judge && definition?.unsupported) errors.push(definition.unsupported);
  if (nativeCandidate) {
    if (args || env || sessionMeta || mcpServers?.length) errors.push('native ACP candidate profiles do not allow args, env, sessionMeta or MCP overrides');
    if (skillName !== undefined && !/^[a-z0-9][a-z0-9-]*$/.test(skillName)) errors.push('skillName must be kebab-case');
    if (!Array.isArray(skillDependencies) || skillDependencies.some((name) => typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(name))) {
      errors.push('skillDependencies must be an array of kebab-case skill names');
    } else if (skillName !== undefined && skillDependencies.includes(skillName)) {
      errors.push('skillDependencies must not include skillName');
    }
  }
  if (judge) {
    if (!definition?.judge) errors.push('ai-evals-judge requires a supported native ACP runtime');
    if (mode !== 'judge') errors.push('ai-evals-judge requires mode: judge');
    if (!model) errors.push('ai-evals-judge requires an explicit model');
    if (args || env) errors.push('ai-evals-judge does not allow args or env overrides');
    if (sessionMeta && !definition?.judgeMetadata) errors.push(`${client} ai-evals-judge does not allow session metadata overrides`);
    if (mcpServers?.length) errors.push('ai-evals-judge does not allow ACP MCP servers');
  }
  if (!custom && command && !definition?.executableOverride) errors.push(`${client} ACP uses the pinned adapter; command overrides are not supported`);
  if (custom && (!command || !Array.isArray(args))) errors.push('custom ACP profile requires command and args');

  const configured = Boolean((judge && definition?.judge) || nativeCandidate);
  const capabilities = {
    // Configuration and transcript audits cannot guarantee runtime behavior.
    toolFree: false, skillsFree: false, mcpFree: false,
    toolExclusion: Boolean(judge && configured),
    skillExclusion: Boolean(judge && configured),
    mcpExclusion: configured,
    fixedModel: Boolean(!custom && definition?.modelAtLaunch),
    sessionCancel: true,
  };
  for (const requirement of Array.isArray(requiredCapabilities) ? requiredCapabilities : []) {
    if (!Object.hasOwn(CAPABILITY_KEYS, requirement)) errors.push(`unknown required ACP capability: ${requirement}`);
    else if (!capabilities[CAPABILITY_KEYS[requirement]]) errors.push(`ACP profile ${selectedProfile} does not provide required capability: ${requirement}`);
  }

  let launch = { ...(command ? { command } : {}), args: Array.isArray(args) ? [...args] : [], sessionMeta: sessionMeta ?? {} };
  if (!errors.length) {
    try {
      launch = strategy.launch({ command, args, mode, cwd, model, sessionMeta, skillName, skillDependencies, projectInstructions });
    }
    catch (error) { errors.push(error.message); }
  }
  return {
    valid: errors.length === 0, client, mode, profile: selectedProfile, ...launch, cwd,
    ...(env ? { env: { ...env } } : {}),
    mcpServers: mcpServers ?? [], model: model ?? null,
    ...(configured && !errors.length ? { isolatedClient: client, expectedAgentVersion: definition.expectedVersion } : {}),
    capabilities,
    ...(judge && definition?.judge && !errors.length ? { judgeIsolation: judgeIsolationFor(client) } : {}),
    workspacePolicy: configured ? definition.workspacePolicy[mode] : 'caller',
    modelAtLaunch: Boolean(!custom && definition?.modelAtLaunch),
    errors,
  };
}

export function buildAcpLaunch(options = {}) {
  const validation = validateAcpProfile(options);
  if (!validation.valid) throw new Error(`Invalid ACP profile: ${validation.errors.join('; ')}`);
  if (!validation.command) throw new Error('ACP profile did not resolve a command');
  if (typeof options.prompt !== 'string' || !options.prompt) throw new TypeError('ACP prompt is required');
  const timeoutMs = options.timeoutMs ?? 120_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('ACP timeoutMs must be positive');
  if (validation.workspacePolicy === 'sterile-git') assertAcpWorkspace(options.workspace, validation.cwd);

  const launch = structuredClone({ ...validation, prompt: options.prompt, timeoutMs });
  freezeDeep(launch);
  BUILT_LAUNCHES.set(launch, options.workspace);
  return launch;
}

export function assertAcpLaunchWorkspace(launch) {
  if (launch.workspacePolicy === 'sterile-git') assertAcpWorkspace(BUILT_LAUNCHES.get(launch), launch.cwd);
}

function isAbsolutePath(value) {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
}

function freezeDeep(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeDeep(child);
  return Object.freeze(value);
}

export function isBuiltAcpLaunch(options) {
  return Boolean(options && BUILT_LAUNCHES.has(options));
}
