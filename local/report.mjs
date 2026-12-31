import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { gradeTranscript, skillTriggerCalls } from './grade.mjs';
import { parseAcpTrace, sumReportedUsdCosts } from './acp-runner.mjs';
import { replayPolicy } from './policy.mjs';
import { archivedDependencySkills } from './regrade.mjs';

function checkCondition(definition) {
  const target = { trace: 'trace', commit_subject: 'commit subject', last_message: 'response' }[definition.target ?? 'last_message'] ?? 'response';
  switch (definition.type) {
    case 'contains': return `${target} to contain ${JSON.stringify(definition.value)}`;
    case 'not_contains': return `${target} not to contain ${JSON.stringify(definition.value)}`;
    case 'starts_with': return `${target} to start with ${JSON.stringify(definition.value)}`;
    case 'regex': return `${target} to match /${definition.pattern}/${definition.flags ?? ''}`;
    case 'not_regex': return `${target} not to match /${definition.pattern}/${definition.flags ?? ''}`;
    case 'max_length': return `${target} to be at most ${definition.limit} characters`;
    case 'length_less_than': return `${target} to be shorter than ${definition.limit} characters`;
    case 'conventional_header': return `commit subject to use type ${definition.types.join(', ')}`;
    case 'lowercase_initial': return 'commit description to start with a lowercase letter';
    case 'tool_order': return `tools ${definition.before} then ${definition.after}`;
    case 'file_exists': return `file ${definition.path} to exist`;
    default: return JSON.stringify(definition);
  }
}
function receiptStatus(path) {
  const receiptPath = `${path}.receipt.json`;
  if (!existsSync(receiptPath)) return { valid: false, reason: 'run receipt is missing', receipt: null };
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  const valid = receipt.valid === true && receipt.exitCode === 0
    && !receipt.timedOut && !receipt.cancelled && !receipt.error;
  return { valid, reason: valid ? null : receipt.error ?? 'run receipt is invalid', receipt };
}

function newInputTokens(usage) {
  return Number.isFinite(usage?.inputTokens) && Number.isFinite(usage.cachedWriteTokens)
    ? usage.inputTokens + usage.cachedWriteTokens : null;
}

function armSummaries(results, { hasSkill }) {
  const groups = new Map();
  for (const result of results) {
    const key = JSON.stringify([result.caseId, result.arm]);
    groups.set(key, [...groups.get(key) ?? [], result]);
  }
  return [...groups.values()].map((runs) => {
    const valid = runs.filter((run) => run.valid);
    // A mean over only the runs that reported a number would read as complete.
    const mean = (pick) => {
      const values = valid.map(pick);
      return values.length && values.every(Number.isFinite) ? values.reduce((a, b) => a + b, 0) / values.length : null;
    };
    return {
      caseId: runs[0].caseId,
      arm: runs[0].arm,
      runs: runs.length,
      validRuns: valid.length,
      skillLoadedRuns: hasSkill && valid.length ? valid.filter((run) => run.skillLoaded).length : null,
      score: mean((run) => run.score),
      newInputTokens: mean((run) => newInputTokens(run.usage)),
      cachedReadTokens: mean((run) => run.usage?.cachedReadTokens),
      outputTokens: mean((run) => run.usage?.outputTokens),
      toolCalls: mean((run) => run.toolCalls),
      durationMs: mean((run) => run.durationMs),
      costUsd: mean((run) => run.costUsd),
    };
  });
}

export function reportRun(runDir, { includeAnswer = false, parse = parseAcpTrace } = {}) {
  const metadata = JSON.parse(readFileSync(join(runDir, 'normalized.json'), 'utf8'));
  const dependencySkills = archivedDependencySkills(metadata);
  const cases = replayPolicy(runDir).cases;
  const byId = new Map(cases.map((c) => [c.id, c]));
  const tracesDir = join(runDir, 'traces');
  if (!existsSync(tracesDir)) throw new Error(`no archived traces: ${runDir}`);
  const results = [];

  for (const entry of readdirSync(tracesDir, { withFileTypes: true }).filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const caseId = entry.name;
    const caseDefinition = byId.get(caseId);
    if (!caseDefinition) continue;
    const directory = join(tracesDir, caseId);
    for (const filename of readdirSync(directory).sort()) {
      const match = /^(with|without)-([1-9]\d*)\.jsonl$/.exec(filename);
      if (!match) continue;
      const tracePath = join(directory, filename);
      const transcript = parse(readFileSync(tracePath, 'utf8'));
      const { receipt, ...status } = receiptStatus(tracePath);
      const grade = gradeTranscript(caseDefinition, transcript, {
        arm: match[1], canaryToken: metadata.canaryToken, dependencySkills,
        ablationSubject: metadata.ablationSubject ?? 'skill',
      });
      const skillCalls = skillTriggerCalls(transcript.toolCalls, dependencySkills).length;
      const definitions = new Map(caseDefinition.checks.map((check) => [check.name ?? check.pattern ?? check.type, check]));
      results.push({
        caseId,
        arm: match[1],
        repetition: Number(match[2]),
        complete: transcript.complete === true,
        valid: status.valid && transcript.complete === true && !transcript.errors?.length && !grade.invalid && grade.score != null,
        invalidReason: status.reason ?? (transcript.errors?.length ? transcript.errors.join('; ') : null)
          ?? (!transcript.complete ? 'transcript is incomplete' : null)
          ?? (grade.invalid ? grade.errors?.map((error) => error.diagnostic).join('; ') : null)
          ?? (grade.score == null ? 'no gradable checks' : null),
        score: grade.score,
        skillLoaded: skillCalls > 0,
        skillCalls,
        usage: transcript.usage ?? null,
        toolCalls: transcript.toolCalls.length,
        durationMs: receipt?.durationMs ?? null,
        costUsd: sumReportedUsdCosts(receipt ? [receipt] : []),
        checks: grade.checks.map((check) => {
          const definition = definitions.get(check.name);
          const condition = definition ? checkCondition(definition)
            : check.name === 'skill-trigger' ? `Skill calls: expected ${caseDefinition.shouldTrigger && match[1] === 'with' ? 'at least one' : 'none'}; observed ${skillCalls}`
              : check.name === 'canary' ? 'canary token absent from the raw trace' : 'required check evidence';
          return {
            name: check.name,
            passed: check.passed,
            reason: check.diagnostic ?? `${check.passed === true ? 'matched' : check.passed === false ? 'expected' : 'could not verify'} ${condition}`,
          };
        }),
        ...(includeAnswer ? { answer: transcript.finalText } : {}),
      });
    }
  }
  if (!results.length) throw new Error(`no archived traces: ${runDir}`);
  return { runDir, suite: metadata.suite ?? null, client: metadata.client ?? null, cases: results, arms: armSummaries(results, { hasSkill: metadata.ablationSubject !== 'instructions' }) };
}

const known = (value, format) => value == null ? '-' : format(value);
const tokenCount = (value) => String(Math.round(value)).replaceAll(/\B(?=(\d{3})+$)/g, ',');

export function renderReport(report) {
  const cell = (value) => String(value ?? '').replaceAll('|', '\\|').replaceAll(/\r?\n/g, '<br>');
  const lines = [
    `Report: ${report.suite ?? 'unknown suite'} (${report.client ?? 'unknown client'})`,
    '',
    '| Case | Arm | Runs | Skill loaded | Score | New input | Cached | Output | Tool calls | Time | Cost |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    ...report.arms.map((arm) => `| ${[
      cell(arm.caseId),
      arm.arm,
      arm.validRuns === arm.runs ? arm.runs : `${arm.validRuns} of ${arm.runs} valid`,
      known(arm.skillLoadedRuns, (value) => `${value} of ${arm.validRuns}`),
      known(arm.score, (value) => value.toFixed(2)),
      known(arm.newInputTokens, tokenCount),
      known(arm.cachedReadTokens, tokenCount),
      known(arm.outputTokens, tokenCount),
      known(arm.toolCalls, (value) => value.toFixed(1)),
      known(arm.durationMs, (value) => `${(value / 1000).toFixed(1)}s`),
      known(arm.costUsd, (value) => `$${value.toFixed(4)}`),
    ].join(' | ')} |`),
    '',
    '| Case | Trace | Validity | Skill loaded | Check | Result | Reason |',
    '|---|---|---|---|---|---|---|',
  ];
  for (const result of report.cases) {
    const trace = `${result.arm}-${result.repetition}`;
    const validity = result.valid ? 'valid' : `invalid: ${result.invalidReason ?? 'incomplete evidence'}`;
    const skill = `${result.skillLoaded ? 'yes' : 'no'} (${result.skillCalls})`;
    if (!result.checks.length) {
      lines.push(`| ${cell(result.caseId)} | ${trace} | ${cell(validity)} | ${skill} | - | INVALID | no check results |`);
    }
    for (const check of result.checks) {
      const status = check.passed === true ? 'PASS' : check.passed === false ? 'FAIL' : 'INVALID';
      lines.push(`| ${cell(result.caseId)} | ${trace} | ${cell(validity)} | ${skill} | ${cell(check.name)} | ${status} | ${cell(check.reason)} |`);
    }
    if (result.answer !== undefined) lines.push('', `Answer (${result.caseId}/${trace}):`, result.answer);
  }
  return `${lines.join('\n')}\n`;
}
