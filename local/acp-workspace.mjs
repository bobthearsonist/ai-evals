import { execFileSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupAcpDirectory } from './acp-isolation.mjs';

const WORKSPACES = new WeakSet();

export function createAcpWorkspace({ cleanup = cleanupAcpDirectory, exec = execFileSync } = {}) {
  const path = mkdtempSync(join(tmpdir(), 'ai-evals-acp-workspace-'));
  const workspace = Object.freeze({
    path,
    dispose() {
      if (!WORKSPACES.delete(workspace)) return null;
      return cleanup(path);
    },
  });
  WORKSPACES.add(workspace);
  try {
    // Bound parent configuration discovery without importing Git templates or
    // allowing an ambient GIT_DIR to redirect initialization to another repo.
    exec('git', ['-c', 'init.templateDir=', 'init', '--quiet', path], {
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))),
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    return workspace;
  } catch (error) {
    const warning = workspace.dispose();
    if (warning) error.cleanupWarnings = [...(error.cleanupWarnings ?? []), warning];
    throw error;
  }
}

export function assertAcpWorkspace(workspace, cwd) {
  if (!WORKSPACES.has(workspace) || workspace.path !== cwd) {
    throw new Error('Judge ACP launch requires an active, caller-owned sterile Git workspace');
  }
  if (!lstatSync(cwd).isDirectory() || !lstatSync(join(cwd, '.git')).isDirectory()
    || readdirSync(cwd).some((name) => name !== '.git')) {
    throw new Error('Judge ACP workspace must contain only its Git boundary');
  }
}
