import { fileURLToPath } from 'node:url';
import manifest from '../package.json' with { type: 'json' };

const unchanged = (_events, text) => text;
const adapter = fileURLToPath(new URL('./claude-acp.mjs', import.meta.url));

function copilotAnswer(events, fallback) {
  const chunks = events.filter((event) => event.method === 'session/update'
    && event.params?.update?.sessionUpdate === 'agent_message_chunk'
    && event.params.update.content?.type === 'text')
    .map((event) => event.params.update.content.text);
  // Only remove a standalone leading runtime notice from an unnormalized
  // stream. Raw evidence and nonmatching caller-supplied answers stay intact.
  if (chunks.length > 1 && fallback === chunks.join('')
    && /^Info: Disabled tools: [a-z_][a-z0-9_-]*(?:, [a-z_][a-z0-9_-]*)*$/.exec(chunks[0])?.[0] === chunks[0]) {
    return chunks.slice(1).join('');
  }
  return fallback;
}

// The project setting source loads CLAUDE.md, .claude/CLAUDE.md and
// .claude/rules from every ancestor of cwd up to the filesystem root, not only
// up to the repository root. A temporary workspace under the user's profile
// (the Windows default) would therefore load ~/.claude/CLAUDE.md as project
// memory. claudeMdExcludes matches picomatch globs against forward-slash
// absolute paths after converting every backslash, so escaping is impossible;
// keep only files below the workspace's own (generated, unique) directory name.
function workspaceOnlyMemory(cwd) {
  const name = cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
  if (!name || /^[A-Za-z]:$/.test(name)) return '**';
  return `!**/${name.replace(/[^A-Za-z0-9._-]/g, '?')}/**`;
}

function mergeJudgeMeta(sessionMeta, model) {
  const supplied = sessionMeta ?? {};
  if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)) {
    throw new TypeError('sessionMeta must be an object');
  }
  for (const key of Object.keys(supplied)) {
    if (!['aiEvals', 'disableBuiltInTools', 'claudeCode'].includes(key)) {
      throw new Error(`ai-evals-judge does not allow session metadata key ${key}`);
    }
  }
  if (supplied.claudeCode && Object.keys(supplied.claudeCode).some((key) => key !== 'options')) {
    throw new Error('ai-evals-judge only accepts claudeCode.options metadata');
  }
  const existing = supplied.claudeCode?.options ?? {};
  const expected = { tools: [], skills: [], settingSources: [], strictMcpConfig: true, model };
  for (const key of Object.keys(existing)) {
    if (!Object.hasOwn(expected, key)) throw new Error(`ai-evals-judge does not allow claudeCode.options.${key}`);
    if (JSON.stringify(existing[key]) !== JSON.stringify(expected[key])) {
      throw new Error(`ai-evals-judge does not allow overriding claudeCode.options.${key}`);
    }
  }
  if (Object.hasOwn(supplied, 'disableBuiltInTools') && supplied.disableBuiltInTools !== true) {
    throw new Error('ai-evals-judge does not allow overriding disableBuiltInTools');
  }
  return { ...supplied, disableBuiltInTools: true, claudeCode: { options: { ...expected } } };
}

export const ACP_CLIENTS = Object.freeze({
  copilot: Object.freeze({
    agentName: 'Copilot',
    expectedVersion: '1.0.102',
    nativeCandidate: true,
    judge: true,
    executableOverride: true,
    judgeMetadata: false,
    modelAtLaunch: true,
    workspacePolicy: Object.freeze({ candidate: 'temporary-git', judge: 'sterile-git' }),
    exclusionControl: 'cli-flags',
    normalizeAnswer: copilotAnswer,
    launch({ command = 'copilot', mode, cwd, model, projectInstructions }) {
      const tools = mode === 'judge' ? [] : ['view', 'glob', 'grep', 'skill'];
      return {
        command,
        args: [
          '--acp', '--stdio', '--no-auto-update',
          // Judges never load instructions; candidates load only a staged AGENTS.md.
          ...(projectInstructions && mode !== 'judge' ? [] : ['--no-custom-instructions']),
          '--disable-builtin-mcps', '--no-ask-user', '--no-bash-env',
          '--available-tools', ...tools,
          ...tools.flatMap((tool) => ['--allow-tool', tool]),
          '--add-dir', cwd, ...(model ? ['--model', model] : []),
        ],
        sessionMeta: {},
      };
    },
  }),
  claude: Object.freeze({
    expectedVersion: manifest.dependencies['@agentclientprotocol/claude-agent-acp'],
    nativeCandidate: true,
    judge: true,
    executableOverride: false,
    judgeMetadata: true,
    modelAtLaunch: true,
    workspacePolicy: Object.freeze({ candidate: 'temporary-git', judge: 'sterile-git' }),
    exclusionControl: 'adapter-options',
    normalizeAnswer: unchanged,
    launch({ mode, cwd, model, sessionMeta, skillName, skillDependencies = [] }) {
      return {
        command: process.execPath,
        args: [adapter],
        sessionMeta: mode === 'judge' ? mergeJudgeMeta(sessionMeta, model) : {
          claudeCode: { options: {
            ...(model ? { model } : {}),
            tools: ['Read', 'Glob', 'Grep', 'Skill'],
            allowedTools: ['Read', 'Glob', 'Grep', 'Skill'],
            // This allowlist hides every other skill, so staged dependencies must be listed too.
            skills: [...(skillName ? [skillName] : []), ...skillDependencies],
            settingSources: ['project'],
            strictMcpConfig: true,
            allowDangerouslySkipPermissions: false,
            settings: {
              disableAllHooks: true,
              claudeMdExcludes: [workspaceOnlyMemory(cwd)],
              // The read-only tools are otherwise allowed on any path, including
              // the user's installed skills and plugins.
              permissions: { blockReadsOutsideWorkingDirectories: true },
            },
          } },
        },
      };
    },
  }),
  opencode: Object.freeze({
    nativeCandidate: false,
    judge: false,
    modelAtLaunch: true,
    normalizeAnswer: unchanged,
    unsupported: 'native opencode candidate profile has no verified ambient skills/MCP isolation; use an explicitly configured custom ACP profile',
  }),
  custom: Object.freeze({
    nativeCandidate: false,
    judge: false,
    modelAtLaunch: false,
    normalizeAnswer: unchanged,
    launch({ command, args, sessionMeta }) {
      return { command, args: [...args], sessionMeta: sessionMeta ?? {} };
    },
  }),
});

export function acpClient(client) {
  return typeof client === 'string' && Object.hasOwn(ACP_CLIENTS, client) ? ACP_CLIENTS[client] : undefined;
}

export function judgeIsolationFor(client) {
  const definition = acpClient(client);
  if (!definition?.judge) return null;
  return {
    profile: 'ai-evals-judge',
    enforced: false,
    tools: false,
    skills: false,
    mcp: false,
    configuration: definition.exclusionControl,
    workspacePolicy: definition.workspacePolicy.judge,
    toolAudit: 'reject-observed-calls-and-permission-requests',
  };
}

export function acpAnswerText(events, fallback) {
  const agent = events.find((event) => event.method === 'initialize' && event.result?.agentInfo)?.result.agentInfo;
  const definition = Object.values(ACP_CLIENTS).find((client) => client.agentName === agent?.name
    && client.expectedVersion === agent?.version);
  return definition ? definition.normalizeAnswer(events, fallback) : fallback;
}
