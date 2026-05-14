import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { DEFAULT_CRACK_CONFIG } from "./config";
import type { GitStatusEntry, GitStatusSnapshot } from "./git";
import { GitCliCommitter } from "./git";
import { completedCommitUnitNumbers, parseCommitUnits } from "./implementer";
import type { CommitUnit } from "./implementer";
import { LockManager } from "./locks";
import type { CommitUnitState, HandoffState } from "./plan-state";
import { isHandoffEmpty, loadPlanState } from "./plan-state";
import { collectPlanningIssues } from "./planning-guards";
import type { PlanningPolicy } from "./planning-guards";
import { parsePrLock } from "./pr-check";
import type { PrLock } from "./pr-check";
import type { MarkdownState, QueuedRequest } from "./state";
import { parseQueuedRequests } from "./state";

export const DEFAULT_HANDOFF_HIGH_ATTEMPT_THRESHOLD = 3;

export type DashboardSnapshot = {
  schema_version: number;
  repoRoot: string;
  crackDir: string;
  initialized: boolean;
  inbox: DashboardRequestQueueSummary;
  prLock: DashboardPrLockSummary | null;
  locks: DashboardPrLockSummary[];
  plans: DashboardPlanSummary[];
  git: DashboardGitStatusSummary;
};

export type DashboardPlanSummary = {
  directory: string;
  planPath: string;
  queuePath: string;
  logPath: string;
  relativeDirectory: string;
  relativePlanPath: string;
  id: string;
  branchName: string;
  title: string;
  status: string;
  progress: {
    done: number;
    total: number;
  };
  nextUnit: DashboardCommitUnitSummary | null;
  worktreePath?: string;
  commitUnits: DashboardCommitUnitProgress;
  queuedRequestCount: number;
  recentLogEntries: DashboardLogEntry[];
  nextCommands: DashboardNextCommand[];
  handoff: DashboardHandoffMetrics;
  warnings: DashboardWarning[];
};

export type DashboardHandoffMetrics = {
  doneUnits: number;
  unitsWithHandoff: number;
  coveragePercent: number;
  maxAttempt: number;
  totalAttempts: number;
};

export type DashboardWarningCode =
  | "missing_handoff"
  | "oversized_handoff"
  | "high_attempt_count"
  | "too_many_units"
  | "oversized_unit";

export type DashboardWarning = {
  code: DashboardWarningCode;
  unitId: number;
  unitTitle: string;
  message: string;
  suggestedAction: string;
};

export type DashboardRequestQueueSummary = {
  path: string;
  count: number;
  requests: QueuedRequest[];
};

export type DashboardPrLockSummary =
  | (PrLock & {
      path: string;
      raw: string;
      valid: true;
    })
  | {
      path: string;
      raw: string;
      valid: false;
      branchName?: string;
      prUrl?: string;
      status?: string;
    };

export type DashboardCommitUnitProgress = {
  total: number;
  completed: number;
  remaining: number;
  completedNumbers: number[];
  next: DashboardCommitUnitSummary | null;
};

export type DashboardCommitUnitSummary = {
  number: number;
  title: string;
};

export type DashboardNextCommand = {
  kind: "run-next" | "run-all";
  command: string;
};

export type DashboardLogEntry = {
  loggedAt?: string;
  text: string;
};

export type DashboardGitStatusSummary = {
  raw: string;
  entries: GitStatusEntry[];
  isDirty: boolean;
  changedFileCount: number;
  stagedFileCount: number;
  unstagedFileCount: number;
  untrackedFileCount: number;
};

export interface GitStatusReader {
  status(): Promise<GitStatusSnapshot>;
}

export const DEFAULT_DASHBOARD_WATCH_INTERVAL_SECONDS = 2;
export const DASHBOARD_CLEAR_SCREEN = "\x1b[2J\x1b[H";

export type ReadDashboardSnapshotOptions = {
  gitStatusReader?: GitStatusReader;
  handoffSizeWarnChars?: number;
  highAttemptThreshold?: number;
  planningPolicy?: PlanningPolicy;
};

export type DashboardRefreshOptions = ReadDashboardSnapshotOptions & {
  clearScreen?: boolean;
};

export type DashboardWatchOptions = DashboardRefreshOptions & {
  intervalSeconds?: number;
  write?: (output: string) => void;
};

export async function readDashboardSnapshot(
  state: MarkdownState,
  options: ReadDashboardSnapshotOptions = {},
): Promise<DashboardSnapshot> {
  const thresholds: HandoffThresholds = {
    handoffSizeWarnChars: options.handoffSizeWarnChars ?? DEFAULT_CRACK_CONFIG.state.handoffSizeWarnChars,
    highAttemptThreshold: options.highAttemptThreshold ?? DEFAULT_HANDOFF_HIGH_ATTEMPT_THRESHOLD,
    planningPolicy: options.planningPolicy ?? DEFAULT_CRACK_CONFIG.planning,
  };

  const [inbox, prLock, plans, gitStatus] = await Promise.all([
    readRequestQueue(state.inboxPath),
    readPrLock(state.prLockPath),
    readPlans(state, thresholds),
    (options.gitStatusReader ?? new GitCliCommitter(state.repoRoot)).status(),
  ]);
  const managedLocks = await new LockManager(state).readActiveLocks();
  const locks = managedLocks.map((lock) => ({
    branchName: lock.branchName,
    prUrl: lock.prUrl,
    status: lock.status,
    path: lock.path,
    raw: lock.raw,
    valid: true as const,
  }));

  return {
    schema_version: 2,
    repoRoot: state.repoRoot,
    crackDir: state.crackDir,
    initialized: existsSync(state.crackDir),
    inbox,
    prLock,
    locks,
    plans,
    git: summarizeGitStatus(gitStatus),
  };
}

type HandoffThresholds = {
  handoffSizeWarnChars: number;
  highAttemptThreshold: number;
  planningPolicy: PlanningPolicy;
};

export function parseDashboardWatchInterval(value: string | boolean | undefined): number {
  if (value === undefined) {
    return DEFAULT_DASHBOARD_WATCH_INTERVAL_SECONDS;
  }

  if (typeof value !== "string") {
    throw new Error("--interval requires a positive number of seconds");
  }

  const seconds = Number(value.trim());
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error("--interval must be a positive number of seconds");
  }

  return seconds;
}

export async function refreshDashboard(
  state: MarkdownState,
  write: (output: string) => void,
  options: DashboardRefreshOptions = {},
): Promise<string> {
  const { clearScreen = true, ...snapshotOptions } = options;
  const snapshot = await readDashboardSnapshot(state, snapshotOptions);
  const output = `${clearScreen ? DASHBOARD_CLEAR_SCREEN : ""}${renderDashboard(snapshot)}\n`;
  write(output);

  return output;
}

export async function watchDashboard(
  state: MarkdownState,
  options: DashboardWatchOptions = {},
): Promise<never> {
  const {
    intervalSeconds = DEFAULT_DASHBOARD_WATCH_INTERVAL_SECONDS,
    write = (output: string) => {
      process.stdout.write(output);
    },
    ...refreshOptions
  } = options;
  const delayMs = dashboardWatchDelayMs(intervalSeconds);

  await refreshDashboard(state, write, refreshOptions);

  return new Promise<never>((_resolve, reject) => {
    const timer = setInterval(() => {
      void refreshDashboard(state, write, refreshOptions).catch((error) => {
        clearInterval(timer);
        reject(error);
      });
    }, delayMs);
  });
}

export async function watchDashboardJson(
  state: MarkdownState,
  options: DashboardWatchOptions = {},
): Promise<never> {
  const {
    intervalSeconds = DEFAULT_DASHBOARD_WATCH_INTERVAL_SECONDS,
    write = (output: string) => {
      process.stdout.write(output);
    },
    ...snapshotOptions
  } = options;
  const delayMs = dashboardWatchDelayMs(intervalSeconds);

  const refresh = async () => {
    const snapshot = await readDashboardSnapshot(state, snapshotOptions);
    write(`${JSON.stringify(snapshot)}\n`);
  };
  await refresh();

  return new Promise<never>((_resolve, reject) => {
    const timer = setInterval(() => {
      void refresh().catch((error) => {
        clearInterval(timer);
        reject(error);
      });
    }, delayMs);
  });
}

export function renderDashboard(snapshot: DashboardSnapshot): string {
  const lines = [
    "Crack Dashboard",
    `Repo: ${snapshot.repoRoot}`,
    `State: ${snapshot.initialized ? "initialized" : ".crack not initialized"}`,
    `PR lock: ${formatPrLock(snapshot.prLock)}`,
    `Inbox: ${formatCount(snapshot.inbox.count, "request")}`,
    `Dirty files: ${formatGitStatus(snapshot.git)}`,
    "",
    "Plans:",
  ];

  if (snapshot.plans.length === 0) {
    const message = snapshot.initialized
      ? "No active plans."
      : "No active plans because .crack is not initialized.";
    lines.push(`  ${message}`);
  } else {
    for (const plan of snapshot.plans) {
      lines.push(
        `- ${plan.title}`,
        `  Branch: ${plan.branchName}`,
        `  Progress: ${plan.commitUnits.completed}/${plan.commitUnits.total} completed`,
        `  Next: ${formatNextCommitUnit(plan.commitUnits.next)}`,
        `  Queued requests: ${formatCount(plan.queuedRequestCount, "request")}`,
        `  Handoff: ${formatHandoffMetrics(plan.handoff)}`,
        `  Suggested command: ${formatSuggestedCommand(plan)}`,
      );

      if (plan.warnings.length > 0) {
        lines.push("  Warnings:");
        for (const warning of plan.warnings) {
          lines.push(`    - [${warning.code}] ${warning.message}`);
          lines.push(`      Suggested: ${warning.suggestedAction}`);
        }
      }
    }
  }

  lines.push("", "Recent activity:");

  if (snapshot.plans.length === 0) {
    lines.push("  No recent activity.");
  } else {
    for (const plan of snapshot.plans) {
      lines.push(`- ${plan.title}`);

      if (plan.recentLogEntries.length === 0) {
        lines.push("  No recent activity.");
        continue;
      }

      for (const entry of plan.recentLogEntries.slice(-3)) {
        lines.push(`  - ${formatLogEntry(entry)}`);
      }
    }
  }

  return lines.join("\n");
}

async function readRequestQueue(queuePath: string): Promise<DashboardRequestQueueSummary> {
  const content = await readTextIfExists(queuePath);
  const requests = parseQueuedRequests(content);

  return {
    path: queuePath,
    count: requests.length,
    requests,
  };
}

async function readPrLock(lockPath: string): Promise<DashboardPrLockSummary | null> {
  if (!existsSync(lockPath)) {
    return null;
  }

  const raw = await readFile(lockPath, "utf8");
  const parsed = parsePrLock(raw);
  if (!parsed) {
    return {
      path: lockPath,
      raw,
      valid: false,
    };
  }

  return {
    ...parsed,
    path: lockPath,
    raw,
    valid: true,
  };
}

async function readPlans(
  state: MarkdownState,
  thresholds: HandoffThresholds,
): Promise<DashboardPlanSummary[]> {
  if (!existsSync(state.plansDir)) {
    return [];
  }

  const entries = await readdir(state.plansDir, { withFileTypes: true });
  const plans = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map(async (entry) => {
        const directory = path.join(state.plansDir, entry.name);
        const planPath = path.join(directory, "plan.md");

        if (!existsSync(planPath)) {
          return null;
        }

        const queuePath = path.join(directory, "queue.md");
        const logPath = path.join(directory, "log.md");
        const [planContent, queueContent, logContent] = await Promise.all([
          readFile(planPath, "utf8"),
          readTextIfExists(queuePath),
          readTextIfExists(logPath),
        ]);

        return summarizePlan({
          repoRoot: state.repoRoot,
          directory,
          planPath,
          queuePath,
          logPath,
          planContent,
          queueContent,
          logContent,
          fallbackBranchName: entry.name,
          thresholds,
        });
      }),
  );

  return plans
    .filter((plan): plan is DashboardPlanSummary => plan !== null)
    .sort((left, right) => left.directory.localeCompare(right.directory));
}

function summarizePlan(input: {
  repoRoot: string;
  directory: string;
  planPath: string;
  queuePath: string;
  logPath: string;
  planContent: string;
  queueContent: string;
  logContent: string;
  fallbackBranchName: string;
  thresholds: HandoffThresholds;
}): DashboardPlanSummary {
  const units = parseCommitUnits(input.planContent);
  const loadedState = loadPlanState(input.planContent, input.logContent).state;
  const stateCompleted = new Set(
    loadedState.units
      .filter((unit) => unit.status === "done" || unit.status === "skipped")
      .map((unit) => unit.id),
  );
  const completed = stateCompleted.size > 0 ? stateCompleted : completedCommitUnitNumbers(input.logContent);
  const remainingUnits = units.filter((unit) => !completed.has(unit.number));
  const completedNumbers = units
    .filter((unit) => completed.has(unit.number))
    .map((unit) => unit.number);
  const relativePlanPath = relativePath(input.repoRoot, input.planPath);

  const handoff = computeHandoffMetrics(loadedState.units);
  const warnings = [
    ...computeHandoffWarnings(loadedState.units, input.thresholds),
    ...computePlanningWarnings(input.planContent, input.thresholds.planningPolicy),
  ];

  return {
    directory: input.directory,
    planPath: input.planPath,
    queuePath: input.queuePath,
    logPath: input.logPath,
    relativeDirectory: relativePath(input.repoRoot, input.directory),
    relativePlanPath,
    id: loadedState.id,
    branchName: loadedState.branch || branchNameFromPlan(input.planContent) || input.fallbackBranchName,
    title: loadedState.title || titleFromPlan(input.planContent) || input.fallbackBranchName,
    status: loadedState.status,
    progress: {
      done: completedNumbers.length,
      total: units.length,
    },
    nextUnit: remainingUnits[0] ? commitUnitSummary(remainingUnits[0]) : null,
    worktreePath: path.join(input.repoRoot, ".crack", "worktrees", loadedState.id),
    commitUnits: {
      total: units.length,
      completed: completedNumbers.length,
      remaining: remainingUnits.length,
      completedNumbers,
      next: remainingUnits[0] ? commitUnitSummary(remainingUnits[0]) : null,
    },
    queuedRequestCount: parseQueuedRequests(input.queueContent).length,
    recentLogEntries: recentLogEntries(input.logContent),
    nextCommands: remainingUnits.length > 0 ? nextCommands(relativePlanPath) : [],
    handoff,
    warnings,
  };
}

function computeHandoffMetrics(units: CommitUnitState[]): DashboardHandoffMetrics {
  let doneUnits = 0;
  let unitsWithHandoff = 0;
  let maxAttempt = 0;
  let totalAttempts = 0;

  for (const unit of units) {
    const attempt = unit.attempt ?? 0;
    totalAttempts += attempt;
    if (attempt > maxAttempt) {
      maxAttempt = attempt;
    }

    if (unit.status !== "done") {
      continue;
    }

    doneUnits += 1;
    if (unit.handoff && !isHandoffEmpty(unit.handoff)) {
      unitsWithHandoff += 1;
    }
  }

  const coveragePercent = doneUnits === 0 ? 100 : Math.round((unitsWithHandoff / doneUnits) * 100);

  return {
    doneUnits,
    unitsWithHandoff,
    coveragePercent,
    maxAttempt,
    totalAttempts,
  };
}

function computeHandoffWarnings(
  units: CommitUnitState[],
  thresholds: HandoffThresholds,
): DashboardWarning[] {
  const warnings: DashboardWarning[] = [];

  for (const unit of units) {
    if (unit.status === "done") {
      if (!unit.handoff || isHandoffEmpty(unit.handoff)) {
        warnings.push({
          code: "missing_handoff",
          unitId: unit.id,
          unitTitle: unit.title,
          message: `Done unit ${unit.id} ("${unit.title}") has no handoff context recorded.`,
          suggestedAction:
            "Re-run the unit or run rollback-unit + retry-unit so the agent emits COMMIT_UNIT_READY with a handoff JSON block.",
        });
      } else {
        const size = handoffSize(unit.handoff);
        if (size > thresholds.handoffSizeWarnChars) {
          warnings.push({
            code: "oversized_handoff",
            unitId: unit.id,
            unitTitle: unit.title,
            message: `Handoff for unit ${unit.id} ("${unit.title}") is ${size} chars (warn threshold ${thresholds.handoffSizeWarnChars}).`,
            suggestedAction:
              "Shorten api_notes/risk_notes/test_notes in the next pass, or raise state.handoff_size_warn_chars in .crack/config.yaml.",
          });
        }
      }
    }

    const attempt = unit.attempt ?? 0;
    if (attempt >= thresholds.highAttemptThreshold) {
      warnings.push({
        code: "high_attempt_count",
        unitId: unit.id,
        unitTitle: unit.title,
        message: `Unit ${unit.id} ("${unit.title}") has ${attempt} attempts.`,
        suggestedAction:
          "Open the plan and split the unit, or run replan to revise scope before retrying.",
      });
    }
  }

  return warnings;
}

function handoffSize(handoff: HandoffState): number {
  return JSON.stringify(handoff).length;
}

function computePlanningWarnings(planContent: string, policy: PlanningPolicy): DashboardWarning[] {
  return collectPlanningIssues(planContent, policy).map((issue) => ({
    code: issue.code,
    unitId: issue.unitNumber ?? 0,
    unitTitle: issue.unitTitle ?? "Plan",
    message: issue.message,
    suggestedAction: issue.suggestedAction,
  }));
}

function summarizeGitStatus(status: GitStatusSnapshot): DashboardGitStatusSummary {
  let stagedFileCount = 0;
  let unstagedFileCount = 0;
  let untrackedFileCount = 0;

  for (const entry of status.entries) {
    if (entry.status === "??") {
      untrackedFileCount += 1;
      continue;
    }

    if (entry.status[0] && entry.status[0] !== " ") {
      stagedFileCount += 1;
    }

    if (entry.status[1] && entry.status[1] !== " ") {
      unstagedFileCount += 1;
    }
  }

  return {
    raw: status.raw,
    entries: status.entries,
    isDirty: status.entries.length > 0,
    changedFileCount: status.entries.length,
    stagedFileCount,
    unstagedFileCount,
    untrackedFileCount,
  };
}

async function readTextIfExists(filePath: string): Promise<string> {
  if (!existsSync(filePath)) {
    return "";
  }

  return readFile(filePath, "utf8");
}

function commitUnitSummary(unit: CommitUnit): DashboardCommitUnitSummary {
  return {
    number: unit.number,
    title: unit.title,
  };
}

function nextCommands(planPath: string): DashboardNextCommand[] {
  const planArg = shellQuote(planPath);

  return [
    {
      kind: "run-next",
      command: `crack run-next --plan ${planArg}`,
    },
    {
      kind: "run-all",
      command: `crack run-all --plan ${planArg}`,
    },
  ];
}

function recentLogEntries(logContent: string, limit = 3): DashboardLogEntry[] {
  const entries: DashboardLogEntry[] = [];
  let loggedAt: string | undefined;

  for (const line of logContent.split(/\r?\n/)) {
    const heading = line.match(/^##\s+(.+?)\s*$/);
    if (heading) {
      loggedAt = heading[1].trim();
      continue;
    }

    const bullet = line.match(/^-\s+(.+?)\s*$/);
    if (bullet) {
      entries.push({ loggedAt, text: bullet[1].trim() });
    }
  }

  return entries.slice(-limit);
}

function branchNameFromPlan(content: string): string | undefined {
  return content.match(/^Branch:\s*(.+)\s*$/m)?.[1]?.trim() || undefined;
}

function titleFromPlan(content: string): string | undefined {
  return content.match(/^#\s+Plan:\s*(.+)\s*$/m)?.[1]?.trim() || undefined;
}

function relativePath(repoRoot: string, filePath: string): string {
  return path.relative(repoRoot, filePath).split(path.sep).join("/");
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(value)) {
    return value;
  }

  return `'${value.replace(/'/g, "'\\''")}'`;
}

function formatPrLock(lock: DashboardPrLockSummary | null): string {
  if (!lock) {
    return "none";
  }

  if (!lock.valid) {
    return `invalid (${lock.path})`;
  }

  const parts = [`branch ${lock.branchName}`];
  if (lock.status) {
    parts.push(`status ${lock.status}`);
  }
  parts.push(lock.prUrl);

  return `active - ${parts.join(", ")}`;
}

function formatGitStatus(git: DashboardGitStatusSummary): string {
  if (!git.isDirty) {
    return "0";
  }

  return [
    `${git.changedFileCount}`,
    `(staged ${git.stagedFileCount}, unstaged ${git.unstagedFileCount}, untracked ${git.untrackedFileCount})`,
  ].join(" ");
}

function formatNextCommitUnit(unit: DashboardCommitUnitSummary | null): string {
  if (!unit) {
    return "none";
  }

  return `Commit ${unit.number} - ${unit.title}`;
}

function formatHandoffMetrics(metrics: DashboardHandoffMetrics): string {
  const coverage = `${metrics.unitsWithHandoff}/${metrics.doneUnits} done units have handoff (${metrics.coveragePercent}%)`;
  const attempts = metrics.maxAttempt > 0
    ? `, max attempts ${metrics.maxAttempt} (total ${metrics.totalAttempts})`
    : "";
  return `${coverage}${attempts}`;
}

function formatSuggestedCommand(plan: DashboardPlanSummary): string {
  return plan.nextCommands.find((command) => command.kind === "run-all")?.command
    ?? plan.nextCommands[0]?.command
    ?? "none";
}

function formatLogEntry(entry: DashboardLogEntry): string {
  return entry.loggedAt ? `[${entry.loggedAt}] ${entry.text}` : entry.text;
}

function formatCount(count: number, label: string): string {
  return `${count} ${label}${count === 1 ? "" : "s"}`;
}

function dashboardWatchDelayMs(intervalSeconds: number): number {
  if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) {
    throw new Error("--interval must be a positive number of seconds");
  }

  return Math.max(1, Math.round(intervalSeconds * 1000));
}
