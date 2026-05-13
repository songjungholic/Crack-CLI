import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { parsePrLock } from "./pr-check";
import { loadPlanState } from "./plan-state";
import type { MarkdownState } from "./state";

export type LockMode = "conservative" | "per-plan";

export type ManagedPrLock = {
  path: string;
  planId?: string;
  branchName: string;
  prUrl: string;
  status: string;
  raw: string;
  legacy: boolean;
};

export class LockManager {
  readonly locksDir: string;

  constructor(private readonly state: MarkdownState) {
    this.locksDir = path.join(state.crackDir, "locks");
  }

  async readActiveLocks(): Promise<ManagedPrLock[]> {
    const locks: ManagedPrLock[] = [];
    const legacy = await this.readLegacyLock();
    if (legacy) {
      locks.push(legacy);
    }

    if (existsSync(this.locksDir)) {
      const entries = await readdir(this.locksDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.startsWith("pr-") || !entry.name.endsWith(".md")) {
          continue;
        }

        const lockPath = path.join(this.locksDir, entry.name);
        const raw = await readFile(lockPath, "utf8");
        const parsed = parsePrLock(raw);
        if (parsed) {
          locks.push({
            path: lockPath,
            planId: entry.name.slice("pr-".length, -".md".length),
            ...parsed,
            raw,
            legacy: false,
          });
        }
      }
    }

    return locks.sort((left, right) => left.path.localeCompare(right.path));
  }

  async hasBlockingLock(mode: LockMode, maxOpenPrs: number): Promise<boolean> {
    const locks = await this.readActiveLocks();
    if (mode === "conservative") {
      return locks.length > 0;
    }

    return locks.length >= maxOpenPrs;
  }

  async setPrLock(options: {
    mode: LockMode;
    planPath: string;
    branchName: string;
    prUrl: string;
    reason: string;
    status?: string;
  }): Promise<string> {
    if (options.mode === "conservative") {
      return this.state.setPrLock(options);
    }

    await mkdir(this.locksDir, { recursive: true });
    const planId = await this.planIdForPath(options.planPath);
    const lockPath = path.join(this.locksDir, `pr-${planId}.md`);
    const content = [
      "# PR Lock",
      "",
      `Plan: ${planId}`,
      `Branch: ${options.branchName.trim()}`,
      `PR: ${options.prUrl.trim()}`,
      `Status: ${(options.status ?? "reviewing").trim()}`,
      "",
      options.reason.trim(),
      "",
    ].join("\n");

    await writeFile(lockPath, content, "utf8");
    return lockPath;
  }

  async clearLock(lockPath: string): Promise<boolean> {
    if (!existsSync(lockPath)) {
      return false;
    }

    await unlink(lockPath);
    return true;
  }

  private async readLegacyLock(): Promise<ManagedPrLock | null> {
    const raw = await this.state.readPrLock();
    if (!raw) {
      return null;
    }

    const parsed = parsePrLock(raw);
    return parsed
      ? {
          path: this.state.prLockPath,
          ...parsed,
          raw,
          legacy: true,
        }
      : null;
  }

  private async planIdForPath(planPath: string): Promise<string> {
    const paths = this.state.existingPlanPaths(planPath);
    const content = await readFile(paths.plan, "utf8");
    return loadPlanState(content).state.id;
  }
}
