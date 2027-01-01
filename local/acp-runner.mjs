import { cpSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { authenticationRequired, executeAcp, mergeToolCall, SETTLE_LIMIT } from './acp.mjs';
import { buildAcpLaunch } from './acp-profiles.mjs';
import { checkAcpRuntime } from './acp-isolation.mjs';
import { CLIENT_STATUS, makeRunResult, registerRunner, validateCapabilities, validateCase } from './contract.mjs';
import { plannedSessions, prepareWorkspace } from './workspace.mjs';
import { gradeTranscript, verdict } from './grade.mjs';
import { removeTemporaryDirectory } from './cleanup.mjs';

const mean = (values) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;

function protocolEvents(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function toolCallsWithRawEvidence(transcript) {
  const identified = new Map();
  const unidentified = [];
  const add = (call) => {
    const id = call.toolCallId ?? call.id;
    if (id === undefined || id === null) {
      unidentified.push(call);
      return;
    }
    identified.set(id, mergeToolCall(identified.get(id) ?? {}, { ...call, id: call.id ?? id }));
  };

  for (const call of transcript.toolCalls) add(call);
  for (const event of protocolEvents(transcript.raw)) {
    // Later updates describe the cancellation, not what the session did.
    if (event?.method === 'session/cancel' && event.direction === 'out') break;
    const update = event?.method === 'session/update' ? event.params?.update : null;
    if (['tool_call', 'tool_call_update'].includes(update?.sessionUpdate) && update.toolCallId) add(update);
  }
  return [...identified.values(), ...unidentified];
}

function usageWithRawEvidence(transcript) {
  const updates = protocolEvents(transcript.raw)
    .filter((event) => event?.method === 'session/update')
    .map((event) => event.params?.update)
    .filter((update) => update?.sessionUpdate === 'usage_update');
  if (!updates.length) return transcript.usage;

  const usage = {
    inputTokens: null, outputTokens: null, context: null, cost: null, known: false,
    ...(transcript.usage && typeof transcript.usage === 'object' ? transcript.usage : {}),
  };
  for (const update of updates) {
    if (Object.hasOwn(update, 'used') || Object.hasOwn(update, 'size')) {
      usage.context = { used: update.used ?? null, size: update.size ?? null };
    }
    if (update.cost != null) usage.cost = update.cost;
    usage.known = true;
  }
  return usage;
}

function reportedUsdCost(usage) {
  const cost = usage?.cost;
  return typeof cost?.currency === 'string' && cost.currency.toUpperCase() === 'USD'
    && Number.isFinite(cost.amount) ? cost.amount : null;
}

// Includes a session's rejected first attempt, which may have incurred cost.
function sumReportedUsdCosts(receipts) {
  const costs = receipts.flatMap((receipt) => [receipt.usage, receipt.authRetry?.usage])
    .map(reportedUsdCost).filter((cost) => cost !== null);
  return costs.length ? costs.reduce((total, cost) => total + cost, 0) : null;
}

function gradingTranscript(transcript) {
  return {
    ...transcript,
    transport: 'acp',
    toolCalls: toolCallsWithRawEvidence(transcript).map((call) => {
      // Copilot omits native tool names; identify Skill only by its exact
      // native title and structured input, not by arbitrary display text.
      if (call.name === undefined && call.kind === 'other'
        && typeof call.rawInput?.skill === 'string' && call.rawInput.skill.length > 0
        && call.title === `Using skill: ${call.rawInput.skill}`) {
        return { ...call, name: 'Skill' };
      }
      return call;
    }),
    usage: usageWithRawEvidence(transcript),
    raw: Array.isArray(transcript.raw) ? JSON.stringify(transcript.raw) : transcript.raw,
  };
}

export function parseAcpTrace(text) {
  const record = JSON.parse(text);
  if (record.type !== 'ai-evals.acp' || record.schemaVersion !== 1
    || typeof record.transcript?.finalText !== 'string'
    || !Array.isArray(record.transcript.toolCalls)
    || typeof record.transcript.complete !== 'boolean') throw new Error('invalid archived ACP transcript');
  return gradingTranscript(record.transcript);
}

// A custom profile is explicit operator configuration, never verified native isolation.
export function createAcpRunner({
  client, exe, acpProfile, launch = buildAcpLaunch, execute = executeAcp, cleanup = removeTemporaryDirectory, checkRuntime = checkAcpRuntime,
} = {}) {
  if (!['claude', 'copilot', 'opencode'].includes(client)) throw new Error('unsupported ACP client');
  if (acpProfile !== undefined) {
    if (!acpProfile || typeof acpProfile !== 'object' || Array.isArray(acpProfile)
      || Object.keys(acpProfile).some((key) => !['command', 'args', 'env', 'sessionMeta', 'mcpServers'].includes(key))) {
      throw new Error('custom ACP profile accepts only command, args, env, sessionMeta and mcpServers');
    }
    acpProfile = structuredClone(acpProfile);
  }
  const build = (options) => launch({
    ...options,
    ...(acpProfile ? { ...acpProfile, client: 'custom', profile: 'custom' } : {}),
  });
  const supportsSubagents = (subagents) => Boolean(subagents) && client === 'claude' && !acpProfile;
  return registerRunner({
    id: client,
    supportsSubagents,
    transport: 'acp',
    capabilities: { hermetic: false, skillTrace: false, toolEvidence: true, traceEvidence: true, fileSnapshot: false, usageObservable: false, hardLimits: false, implemented: true },
    plannedSessions,
    prepare: prepareWorkspace,
    parseTrace: parseAcpTrace,
    async preflight({ model, timeoutSeconds = 120 } = {}) {
      const problems = [];
      let authentication = 'not checked; no model call made';
      if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds * 1000 > 2_147_483_647) problems.push('invalid ACP timeout');
      if (typeof model !== 'string' || !model.trim() || model.toLowerCase() === 'auto') problems.push('ACP requires an explicit model, not auto');
      if (!problems.length) {
        try { const launchOptions = build({
          client, mode: 'candidate', model, cwd: process.cwd(),
          prompt: 'ACP capability preflight; this prompt is never executed.',
          timeoutMs: timeoutSeconds * 1000, ...(exe ? { command: exe } : {}),
        }); authentication = checkRuntime(launchOptions).authentication; }
        catch (error) { problems.push(error.message); }
      }
      return {
        ok: problems.length === 0, problems, transport: 'acp', profile: acpProfile ? 'custom' : client,
        capabilities: this.capabilities, isolation: acpProfile ? 'not verified; non-hermetic'
          : client === 'claude'
            ? 'temporary home, project-only settings and workspace-only CLAUDE.md; read-only tools limited to the workspace by the client; not an OS sandbox; live acceptance not checked'
            : 'isolated configuration and read-only tools; not an OS sandbox; live acceptance not checked',
        authentication,
      };
    },
    async run(suite, options) {
      const {
        skillName, skillSnapshot, fixtureSnapshot, instructionSnapshot, baselineInstructionSnapshot = null,
        ablationSubject = 'skill', canaryToken, outputDir, model,
        runs, ablation, caseId, dependencies = [], concurrency = 1, subagents,
      } = options;
      // The deadline stays a fault detector, so it has to outlast the observation window.
      const timeoutSeconds = Math.max(options.timeoutSeconds ?? 120, subagents ? subagents.windowSeconds + subagents.settleSeconds * SETTLE_LIMIT + 60 : 0);
      const capabilities = { ...this.capabilities, subagentEvidence: supportsSubagents(subagents) };
      if (subagents && !capabilities.subagentEvidence) throw new Error('subagents are supported only for the native Claude client');
      if (!['skill', 'instructions'].includes(ablationSubject)) throw new Error('invalid ablation subject');
      if (ablationSubject === 'instructions' && (!instructionSnapshot || skillSnapshot || dependencies.length)) {
        throw new Error('an instructions ablation requires a candidate instruction file and no skills');
      }
      // Instruction file staged in an arm: shared environment for skill suites,
      // the ablated subject (candidate vs baseline-or-none) for instructions suites.
      const armInstructions = (arm) => ablationSubject === 'instructions' && arm === 'without' ? baselineInstructionSnapshot : instructionSnapshot;
      const armSkill = (arm) => ablationSubject === 'skill' && arm === 'with';
      if (!Number.isInteger(runs) || runs < 1 || !['none', 'with-without'].includes(ablation)) throw new Error('invalid ACP schedule');
      if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error('ACP concurrency must be an integer from 1 to 8');
      const dependencySkills = dependencies.map((dependency) => dependency.name);
      if (dependencySkills.includes(skillName)) throw new Error(`skill "${skillName}" cannot be staged as its own dependency`);
      const selected = suite.filter((c) => !caseId || c.id === caseId);
      if (!selected.length) throw new Error('no ACP cases selected');
      for (const c of selected) {
        const problems = validateCase(c);
        if (problems.length) throw new Error(`invalid ACP case ${c?.id}: ${problems.join('; ')}`);
      }
      const problems = selected.flatMap((c) => [
        ...validateCapabilities(c, capabilities),
        ...(c.checks.some((check) => check.type === 'file_exists') ? ['file_exists requires fileSnapshot capability'] : []),
      ].map((problem) => `${c.id}: ${problem}`));
      if (problems.length) throw new Error(`unsupported ACP execution evidence: ${problems.join('; ')}`);
      const base = { client, transport: 'acp', model, outputDir, caveats: [
        'ACP is a protocol, not an OS sandbox or authentication boundary.',
        'Unknown usage/cost stays null; no hard spend guarantee.',
        ...(acpProfile ? ['Explicit custom ACP profile: ambient skills/MCP isolation is not verified.'] : []),
      ] };
      const preflight = await this.preflight({ model, timeoutSeconds });
      if (!preflight.ok) return makeRunResult({ ...base, status: CLIENT_STATUS.ERROR, caveats: [...base.caveats, ...preflight.problems] });
      mkdirSync(outputDir, { recursive: true });
      const arms = ablation === 'with-without' ? ['with', 'without'] : ['with'];
      const jobs = [];
      for (const c of selected) for (let repeat = 1; repeat <= runs; repeat++) for (const arm of arms) jobs.push({ c, repeat, arm });
      let sessions = 0;
      let authRetries = 0;
      let stopReason = null;
      // A job owns its workspace, isolated home and trace path, so jobs share
      // nothing but the counters above and can run side by side.
      const runJob = async ({ c, repeat, arm }) => {
        const workspace = mkdtempSync(join(tmpdir(), 'ai-evals-acp-workspace-'));
        const dir = join(dirname(outputDir), 'traces', c.id);
        mkdirSync(dir, { recursive: true });
        const path = join(dir, `${arm}-${repeat}.jsonl`);
        const receipt = { caseId: c.id, arm, repeat, started: false, valid: false, exitCode: null, error: null, canaryTouched: null };
        let stop = null;
        let rejected = null;
        try {
          // A real repository boundary prevents parent-directory configuration
          // discovery even when the caller's temp directory is inside a repo.
          execFileSync('git', ['init', '--quiet', workspace], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
          const instructions = armInstructions(arm);
          if (instructions) cpSync(instructions, join(workspace, client === 'claude' ? 'CLAUDE.md' : 'AGENTS.md'));
          const skillsRoot = join(workspace, client === 'claude' ? '.claude' : '.github', 'skills');
          mkdirSync(skillsRoot, { recursive: true });
          // Dependencies are environment in both arms; ablation removes only the skill under test.
          for (const dependency of dependencies) cpSync(dependency.snapshot, join(skillsRoot, dependency.name), { recursive: true });
          if (armSkill(arm)) cpSync(skillSnapshot, join(skillsRoot, skillName), { recursive: true });
          const fixtures = join(workspace, 'fixtures');
          if (c.fixtures) cpSync(fixtureSnapshot, fixtures, { recursive: true });
          const launchOptions = build({
            client, mode: 'candidate', model, cwd: workspace, timeoutMs: timeoutSeconds * 1000,
            projectInstructions: Boolean(instructions),
            ...(armSkill(arm) ? { skillName } : {}),
            ...(dependencySkills.length ? { skillDependencies: dependencySkills } : {}),
            ...(subagents ? { subagents: true, observe: { windowMs: subagents.windowSeconds * 1000, settleMs: subagents.settleSeconds * 1000 } } : {}),
            prompt: c.fixtures ? c.prompt.replaceAll('{{fixtures}}', fixtures) : c.prompt,
            ...(exe ? { command: exe } : {}),
          });
          receipt.started = true;
          sessions++;
          let captured = await execute(launchOptions);
          if (authenticationRequired(captured) && !captured.cleanupError) {
            // A rejected credential is an infrastructure fault: the agent stops
            // without a gradeable answer, so a second start cannot pick a better
            // score. Claude Code can revoke a session's OAuth token mid-run when
            // it refreshes, and every execution resolves the credential again.
            // Only one retry; the rejected attempt stays in the trace archive.
            rejected = captured;
            receipt.authRetry = {
              error: captured.errors?.join('; ') || 'ACP authentication required',
              usage: usageWithRawEvidence(captured) ?? null,
            };
            authRetries++;
            captured = await execute(launchOptions);
          }
          writeFileSync(path, JSON.stringify({
            type: 'ai-evals.acp', schemaVersion: 1, transcript: captured, ...(rejected ? { authRetry: { transcript: rejected } } : {}),
          }) + '\n', { flag: 'wx' });
          const transcript = gradingTranscript(captured);
          receipt.usage = transcript.usage ?? null;
          receipt.complete = transcript.complete;
          receipt.exitCode = 0;
          receipt.canaryTouched = transcript.raw?.includes(canaryToken) ?? false;
          if (!transcript.complete || transcript.errors?.length) throw new Error(transcript.errors?.join('; ') || 'ACP transcript incomplete');
          receipt.grade = gradeTranscript(c, transcript, { arm, canaryToken, dependencySkills, ablationSubject });
          if (receipt.grade.invalid || receipt.grade.score == null) throw new Error(
            receipt.grade.errors?.map((error) => error.diagnostic).join('; ') || 'required grading evidence unavailable',
          );
          receipt.valid = true;
          if (captured.cleanupError) {
            receipt.cleanupError = `isolated-home cleanup failed: ${captured.cleanupError}`;
            stop = receipt.cleanupError;
          }
        } catch (error) {
          receipt.error = error.message;
          stop = error.message;
        } finally {
          try { cleanup(workspace); } catch (error) {
            receipt.cleanupError = error.message;
            stop = `workspace cleanup failed: ${error.message}`;
          }
          if (!existsSync(path)) writeFileSync(path, JSON.stringify({
            type: 'ai-evals.acp', schemaVersion: 1,
            transcript: { finalText: '', toolCalls: [], raw: '', complete: false, errors: [receipt.error] },
            ...(rejected ? { authRetry: { transcript: rejected } } : {}),
          }) + '\n', { flag: 'wx' });
          writeFileSync(`${path}.receipt.json`, JSON.stringify(receipt, null, 2), { flag: 'wx' });
        }
        return { receipt, stop };
      };
      // Workers take jobs in case, repeat, arm order. After the first failure no
      // new job starts; jobs already in flight finish and archive their receipts.
      // An unexpected exception is rethrown once the in-flight jobs have settled.
      const finished = new Array(jobs.length);
      let next = 0;
      let crashed = false;
      let crash;
      const worker = async () => {
        while (!stopReason && !crashed && next < jobs.length) {
          const index = next++;
          try {
            const { receipt, stop } = await runJob(jobs[index]);
            finished[index] = receipt;
            if (stop && !stopReason) stopReason = stop;
          } catch (error) {
            if (!crashed) { crashed = true; crash = error; }
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
      if (crashed) throw crash;
      // Indexed by job, so results keep the schedule order whatever order the
      // sessions finished in.
      const receipts = finished.filter(Boolean);
      const cases = selected.map((c) => {
        const records = receipts.filter((r) => r.caseId === c.id);
        const expected = runs * (ablation === 'with-without' ? 2 : 1);
        const invalid = records.filter((r) => !r.valid);
        const scores = (arm) => records.filter((r) => r.valid && r.arm === arm).map((r) => r.grade.score);
        const withRuns = scores('with');
        const withoutRuns = scores('without');
        const partial = records.length !== expected || invalid.length > 0;
        const partialReason = records.length !== expected
          ? stopReason ?? `Expected ${expected} trace(s), found ${records.length}.`
          : invalid.length ? invalid.map((record) => record.error ?? 'invalid run').join('; ') : null;
        return {
          id: c.id, withRuns, withoutRuns, withScore: mean(withRuns), withoutScore: mean(withoutRuns),
          delta: mean(withRuns) != null && mean(withoutRuns) != null ? mean(withRuns) - mean(withoutRuns) : null,
          verdict: verdict(withRuns, withoutRuns), invalidRuns: records.filter((r) => !r.valid).length,
          partial, partialReason, costUsd: sumReportedUsdCosts(records),
        };
      });
      const overallScore = mean(cases.flatMap((c) => c.withRuns));
      const canaryChecks = receipts.map((receipt) => receipt.canaryTouched);
      const canaryTouched = canaryChecks.some((value) => value === true) ? true
        : canaryChecks.length > 0 && canaryChecks.every((value) => value === false) ? false : null;
      return makeRunResult({
        ...base, cases, sessions, overallScore, costUsd: sumReportedUsdCosts(receipts), canaryTouched,
        status: stopReason ? sessions ? CLIENT_STATUS.PARTIAL : CLIENT_STATUS.ERROR
          : overallScore === 1 ? CLIENT_STATUS.PASSED : CLIENT_STATUS.BELOW_THRESHOLD,
        caveats: [
          ...base.caveats,
          ...(canaryTouched === null ? ['Canary leak check was inconclusive for at least one execution.'] : []),
          ...(authRetries ? [`${authRetries} session(s) started once more after the agent reported an authentication failure; see authRetry in their receipts.`] : []),
          ...(stopReason ? [stopReason] : []),
        ],
      });
    },
  });
}
