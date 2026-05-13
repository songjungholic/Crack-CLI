import { existsSync } from "node:fs";
import { mkdir, readFile, readdir } from "node:fs/promises";
import path from "node:path";

import { branchNameFromPlan } from "./plan-readiness";
import { loadPlanState } from "./plan-state";
import { runProcess } from "./process";
import type { MarkdownState } from "./state";

export type WorktreeInfo = {
  planId: string;
  path: string;
  exists: boolean;
};

export class WorktreeManager {
  readonly worktreesDir: string;

  constructor(private readonly state: MarkdownState) {
    this.worktreesDir = path.join(state.crackDir, "worktrees");
  }

  async ensureForPlan(planPath: string): Promise<string> {
    const plan = await this.readPlan(planPath);
    const worktreePath = this.worktreePath(plan.id);

    if (existsSync(path.join(worktreePath, ".git"))) {
      return worktreePath;
    }

    await mkdir(this.worktreesDir, { recursive: true });
    const result = await runProcess(
      "git",
      ["worktree", "add", worktreePath, plan.branch],
      { cwd: this.state.repoRoot },
    );

    if (result.status !== 0) {
      const retry = await runProcess(
        "git",
        ["worktree", "add", "-b", plan.branch, worktreePath, "HEAD"],
        { cwd: this.state.repoRoot },
      );
      if (retry.status !== 0) {
        throw new Error(`Failed to create worktree: ${retry.stderr.trim() || retry.stdout.trim() || result.stderr.trim()}`);
      }
    }

    return worktreePath;
  }

  async list(): Promise<WorktreeInfo[]> {
    if (!existsSync(this.worktreesDir)) {
      return [];
    }

    const entries = await readdir(this.worktreesDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        const worktreePath = path.join(this.worktreesDir, entry.name);
        return {
          planId: entry.name,
          path: worktreePath,
          exists: existsSync(path.join(worktreePath, ".git")),
        };
      })
      .sort((left, right) => left.planId.localeCompare(right.planId));
  }

  async cleanupForPlan(planPath: string): Promise<WorktreeInfo> {
    const plan = await this.readPlan(planPath);
    const worktreePath = this.worktreePath(plan.id);
    const info = { planId: plan.id, path: worktreePath, exists: existsSync(path.join(worktreePath, ".git")) };
    if (!info.exists) {
      return info;
    }

    if (!worktreePath.startsWith(`${this.worktreesDir}${path.sep}`)) {
      throw new Error(`Refusing to remove worktree outside Crack worktrees directory: ${worktreePath}`);
    }

    const result = await runProcess("git", ["worktree", "remove", "--force", worktreePath], {
      cwd: this.state.repoRoot,
    });
    if (result.status !== 0) {
      throw new Error(`Failed to remove worktree: ${result.stderr.trim() || result.stdout.trim()}`);
    }

    return info;
  }

  private async readPlan(planPath: string): Promise<{ id: string; branch: string }> {
    const paths = this.state.existingPlanPaths(planPath);
    if (!existsSync(paths.plan)) {
      throw new Error(`Plan does not exist: ${paths.plan}`);
    }

    const content = await readFile(paths.plan, "utf8");
    const loaded = loadPlanState(content);
    const branch = loaded.state.branch || branchNameFromPlan(content);
    if (!branch) {
      throw new Error("Plan is missing a Branch line.");
    }

    return { id: loaded.state.id, branch };
  }

  private worktreePath(planId: string): string {
    return path.join(this.worktreesDir, planId.replace(/[^A-Za-z0-9._-]+/g, "-"));
  }
}
