import { $ } from 'bun';
import path from 'node:path';
import { mkdir, rm } from 'node:fs/promises';

export interface ProvisionOptions {
  workspaceId: string;
  repoUrl?: string;
  branchName?: string;
}

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_BRANCH_RE = /^[A-Za-z0-9._/-]+$/;

function assertSafeArgs(opts: ProvisionOptions): void {
  if (!SAFE_ID_RE.test(opts.workspaceId) || opts.workspaceId.includes('..')) {
    throw new Error('Invalid workspaceId: only letters, digits, ".", "_" and "-" are allowed');
  }
  if (opts.repoUrl !== undefined) {
    if (!opts.repoUrl || opts.repoUrl.startsWith('-') || /[\u0000-\u001f\u007f\s]/.test(opts.repoUrl)) {
      throw new Error('Invalid repoUrl');
    }
  }
  if (opts.branchName !== undefined) {
    if (!SAFE_BRANCH_RE.test(opts.branchName) || opts.branchName.startsWith('-') || opts.branchName.includes('..')) {
      throw new Error('Invalid branchName');
    }
  }
}

export class GitWorktreeProvider {
  constructor(private baseDir: string = './workspaces') {}

  async provision(opts: ProvisionOptions) {
    assertSafeArgs(opts);
    const worktreePath = path.join(process.cwd(), this.baseDir, opts.workspaceId);
    await mkdir(path.join(process.cwd(), this.baseDir), { recursive: true });

    if (opts.repoUrl) {
       // Shared repo pattern: clone to a 'cache' if not exists, then worktree from there
       const cachePath = path.join(process.cwd(), 'artifacts/repo_cache', opts.workspaceId);
       await mkdir(path.dirname(cachePath), { recursive: true });

       await $`git clone --bare -- ${opts.repoUrl} ${cachePath}`.quiet().nothrow();
       await $`git -C ${cachePath} worktree add -- ${worktreePath} ${opts.branchName ?? 'main'}`.quiet();
    } else {
       // Local directory pattern: just mkdir and git init
       await mkdir(worktreePath, { recursive: true });
       await $`git -C ${worktreePath} init`.quiet();
       await $`git -C ${worktreePath} checkout -b main`.quiet().nothrow();
    }

    return { rootPath: worktreePath };
  }

  async cleanup(workspaceId: string) {
    if (!SAFE_ID_RE.test(workspaceId) || workspaceId.includes('..')) {
      throw new Error('Invalid workspaceId: only letters, digits, ".", "_" and "-" are allowed');
    }
    const worktreePath = path.join(process.cwd(), this.baseDir, workspaceId);
    await $`git worktree remove -- ${worktreePath}`.quiet().nothrow();
    await rm(worktreePath, { recursive: true, force: true });
  }
}
