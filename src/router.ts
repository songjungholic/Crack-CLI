import { readFile } from "node:fs/promises";

import { changedPathsSince, GitCliBranchManager, GitCliCommitter } from "./git";
import type { BranchManager } from "./git";
import { LockManager } from "./locks";
import type { LockMode } from "./locks";
import { CodexPlannerAgent } from "./planner-agent";
import type { PlannerAgent } from "./planner-agent";
import { DEFAULT_CRACK_CONFIG } from "./config";
import { assertPlanWithinPlanningLimits } from "./planning-guards";
import type { PlanningPolicy } from "./planning-guards";
import { CodexRouterAgent } from "./router-agent";
import type { RouterAgent, RouterAgentDecision } from "./router-agent";
import { MarkdownState, slugify, titleFromPrompt } from "./state";
import { assertWriteGuard } from "./write-guards";

export type RouteAction = "pause_for_pr_review" | "route_to_existing_plan" | "create_new_plan";

export type RouteDecision = {
  action: RouteAction;
  target: string;
  reason: string;
};

export type RouteOptions = {
  planPath?: string;
  branchName?: string;
  planTitle?: string;
  reason?: string;
  receivedAt?: string;
};

export class Router {
  private readonly state: MarkdownState;
  private readonly agent: RouterAgent;
  private readonly planner: PlannerAgent;
  private readonly branchManager: BranchManager;
  private readonly branchPrefix: string;
  private readonly lockMode: LockMode;
  private readonly maxOpenPrs: number;
  private readonly planningPolicy: PlanningPolicy;

  constructor(
    state: MarkdownState,
    agent: RouterAgent = new CodexRouterAgent(),
    planner: PlannerAgent = new CodexPlannerAgent(),
    branchManager?: BranchManager,
    branchPrefix = "codex/",
    lockMode: LockMode = "conservative",
    maxOpenPrs = 1,
    planningPolicy: PlanningPolicy = DEFAULT_CRACK_CONFIG.planning,
  ) {
    this.state = state;
    this.agent = agent;
    this.planner = planner;
    this.branchManager = branchManager ?? new GitCliBranchManager(state.repoRoot);
    this.branchPrefix = branchPrefix;
    this.lockMode = lockMode;
    this.maxOpenPrs = maxOpenPrs;
    this.planningPolicy = planningPolicy;
  }

  async route(prompt: string, options: RouteOptions = {}): Promise<RouteDecision> {
    await this.state.initialize();

    const lockManager = new LockManager(this.state);
    const prLock = await this.state.readPrLock();
    if (await lockManager.hasBlockingLock(this.lockMode, this.maxOpenPrs)) {
      const reason = options.reason ?? "PR review lock is active, so new requests are paused.";
      const target = await this.state.appendInbox(prompt, reason, options.receivedAt);
      return { action: "pause_for_pr_review", target, reason };
    }

    if (options.planPath) {
      const reason = options.reason ?? "Caller selected an existing active plan.";
      const target = await this.state.appendQueue(options.planPath, prompt, reason, options.receivedAt);
      return { action: "route_to_existing_plan", target, reason };
    }

    if (!options.branchName && !options.planTitle) {
      const activePlans = await this.state.listActivePlans();

      if (activePlans.length > 0) {
        const decision = await this.agent.decide({
          repoRoot: this.state.repoRoot,
          prompt,
          prLock,
          activePlans,
        });

        return this.applyAgentDecision(prompt, decision, options.receivedAt);
      }
    }

    const title = options.planTitle ?? titleFromPrompt(prompt);
    const branchName = options.branchName ?? this.defaultBranchName(title);
    const reason = options.reason ?? "No PR lock or selected active plan; created a new plan.";
    const paths = await this.createNewPlan({
      branchName,
      planTitle: title,
      prompt,
      reason,
      receivedAt: options.receivedAt,
    });

    return { action: "create_new_plan", target: paths, reason };
  }

  private async applyAgentDecision(
    prompt: string,
    decision: RouterAgentDecision,
    receivedAt: string | undefined,
  ): Promise<RouteDecision> {
    if (decision.action === "pause_for_pr_review") {
      const target = await this.state.appendInbox(prompt, decision.reason, receivedAt);
      return { action: "pause_for_pr_review", target, reason: decision.reason };
    }

    if (decision.action === "existing_plan") {
      const target = await this.state.appendQueue(decision.planPath, prompt, decision.reason, receivedAt);
      return { action: "route_to_existing_plan", target, reason: decision.reason };
    }

    const title = decision.planTitle ?? titleFromPrompt(prompt);
    const branchName = decision.branchName ?? this.defaultBranchName(title);
    const planPath = await this.createNewPlan({
      branchName,
      planTitle: title,
      prompt,
      reason: decision.reason,
      receivedAt,
    });

    return { action: "create_new_plan", target: planPath, reason: decision.reason };
  }

  private async createNewPlan(options: {
    branchName: string;
    planTitle: string;
    prompt: string;
    reason: string;
    receivedAt?: string;
  }): Promise<string> {
    await this.branchManager.prepareBranch(options.branchName);

    const paths = await this.state.createPlan(options);
    const plannerCommitter = new GitCliCommitter(this.state.repoRoot);
    const beforePlannerStatus = await plannerCommitter.status().catch(() => null);
    await this.planner.writePlan({
      repoRoot: this.state.repoRoot,
      branchName: options.branchName,
      planTitle: options.planTitle,
      planPath: paths.plan,
      queuePath: paths.queue,
      logPath: paths.log,
      prompt: options.prompt,
      reason: options.reason,
      planning: this.planningPolicy,
    });
    const afterPlannerStatus = beforePlannerStatus ? await plannerCommitter.status().catch(() => null) : null;
    if (beforePlannerStatus && afterPlannerStatus) {
      assertWriteGuard({
        role: "planner",
        changedPaths: changedPathsSince(beforePlannerStatus, afterPlannerStatus),
        allowedPaths: [relativePath(this.state.repoRoot, paths.plan)],
      });
    }

    assertPlanWithinPlanningLimits(await readFile(paths.plan, "utf8"), this.planningPolicy);

    await this.state.appendPlanLog(
      paths,
      [
        `Created or switched to branch \`${options.branchName}\`.`,
        `Planner wrote \`${relativePath(this.state.repoRoot, paths.plan)}\`.`,
      ],
      options.receivedAt,
    );

    return paths.plan;
  }

  private defaultBranchName(title: string): string {
    return `${this.branchPrefix}${slugify(title).toLowerCase()}`;
  }
}

function relativePath(repoRoot: string, filePath: string): string {
  return filePath.startsWith(repoRoot)
    ? filePath.slice(repoRoot.length + 1).split(/[\\/]/).join("/")
    : filePath;
}
