import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

export type CrackConfig = {
  defaultBranch: string;
  branchPrefix: string;
  branchMode: "local" | "remote";
  agent: {
    command: string;
    extraArgs: string[];
  };
  verify: {
    enabled: boolean;
    commands: string[];
    maxFixAttempts: number;
  };
  concurrency: {
    mode: "single-worktree" | "worktree";
    maxParallelPlans: number;
  };
  locks: {
    mode: "conservative" | "per-plan";
    maxOpenPrs: number;
  };
  memory: {
    enabled: boolean;
    maxPromptChars: number;
    eviction: "priority" | "fifo";
  };
  planning: {
    maxUnitBodyChars: number;
    maxUnits: number;
    warnOnly: boolean;
  };
  state: {
    schemaVersion: number;
    handoffSizeWarnChars: number;
  };
};

export const DEFAULT_CRACK_CONFIG: CrackConfig = {
  defaultBranch: "main",
  branchPrefix: "codex/",
  branchMode: "local",
  agent: {
    command: "codex",
    extraArgs: [],
  },
  verify: {
    enabled: false,
    commands: [],
    maxFixAttempts: 1,
  },
  concurrency: {
    mode: "single-worktree",
    maxParallelPlans: 1,
  },
  locks: {
    mode: "conservative",
    maxOpenPrs: 1,
  },
  memory: {
    enabled: true,
    maxPromptChars: 32000,
    eviction: "priority",
  },
  planning: {
    maxUnitBodyChars: 4000,
    maxUnits: 8,
    warnOnly: true,
  },
  state: {
    schemaVersion: 2,
    handoffSizeWarnChars: 4000,
  },
};

export async function loadConfig(repoRoot: string): Promise<CrackConfig> {
  const configPath = findConfigPath(repoRoot);
  if (!configPath) {
    return cloneDefaultConfig();
  }

  const rawConfig = parseSimpleYaml(await readFile(configPath, "utf8"));
  return normalizeConfig(rawConfig);
}

export function findConfigPath(repoRoot: string): string | null {
  const crackConfig = path.join(repoRoot, ".crack", "config.yaml");
  if (existsSync(crackConfig)) {
    return crackConfig;
  }

  const rootConfig = path.join(repoRoot, ".crackrc.yaml");
  return existsSync(rootConfig) ? rootConfig : null;
}

export function normalizeConfig(rawConfig: Record<string, unknown>): CrackConfig {
  const config = cloneDefaultConfig();
  const defaultBranch = stringValue(rawConfig, "default_branch", "defaultBranch");
  const branchPrefix = stringValue(rawConfig, "branch_prefix", "branchPrefix");
  const branchMode = stringValue(rawConfig, "branch_mode", "branchMode");

  if (defaultBranch) {
    config.defaultBranch = defaultBranch;
  }
  if (branchPrefix) {
    config.branchPrefix = branchPrefix;
  }
  if (branchMode) {
    config.branchMode = parseEnum(branchMode, ["local", "remote"], "branch_mode");
  }

  const agent = objectValue(rawConfig, "agent");
  if (agent) {
    config.agent.command = stringValue(agent, "command") ?? config.agent.command;
    config.agent.extraArgs = stringArrayValue(agent, "extra_args", "extraArgs") ?? config.agent.extraArgs;
  }

  const verify = objectValue(rawConfig, "verify");
  if (verify) {
    config.verify.enabled = booleanValue(verify, "enabled") ?? config.verify.enabled;
    config.verify.commands = stringArrayValue(verify, "commands") ?? config.verify.commands;
    config.verify.maxFixAttempts = numberValue(verify, "max_fix_attempts", "maxFixAttempts")
      ?? config.verify.maxFixAttempts;
  }

  const concurrency = objectValue(rawConfig, "concurrency");
  if (concurrency) {
    const mode = stringValue(concurrency, "mode");
    if (mode) {
      config.concurrency.mode = parseEnum(mode, ["single-worktree", "worktree"], "concurrency.mode");
    }
    config.concurrency.maxParallelPlans = numberValue(concurrency, "max_parallel_plans", "maxParallelPlans")
      ?? config.concurrency.maxParallelPlans;
  }

  const locks = objectValue(rawConfig, "locks");
  if (locks) {
    const mode = stringValue(locks, "mode");
    if (mode) {
      config.locks.mode = parseEnum(mode, ["conservative", "per-plan"], "locks.mode");
    }
    config.locks.maxOpenPrs = numberValue(locks, "max_open_prs", "maxOpenPrs") ?? config.locks.maxOpenPrs;
  }

  const state = objectValue(rawConfig, "state");
  if (state) {
    config.state.schemaVersion = numberValue(state, "schema_version", "schemaVersion") ?? config.state.schemaVersion;
    config.state.handoffSizeWarnChars = numberValue(
      state,
      "handoff_size_warn_chars",
      "handoffSizeWarnChars",
    ) ?? config.state.handoffSizeWarnChars;
  }

  const memory = objectValue(rawConfig, "memory");
  if (memory) {
    config.memory.enabled = booleanValue(memory, "enabled") ?? config.memory.enabled;
    config.memory.maxPromptChars = numberValue(memory, "max_prompt_chars", "maxPromptChars")
      ?? config.memory.maxPromptChars;
    const eviction = stringValue(memory, "eviction");
    if (eviction) {
      config.memory.eviction = parseEnum(eviction, ["priority", "fifo"], "memory.eviction");
    }
  }

  const planning = objectValue(rawConfig, "planning");
  if (planning) {
    config.planning.maxUnitBodyChars = numberValue(planning, "max_unit_body_chars", "maxUnitBodyChars")
      ?? config.planning.maxUnitBodyChars;
    config.planning.maxUnits = numberValue(planning, "max_units", "maxUnits") ?? config.planning.maxUnits;
    config.planning.warnOnly = booleanValue(planning, "warn_only", "warnOnly") ?? config.planning.warnOnly;
  }

  return config;
}

export function parseSimpleYaml(content: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let section: Record<string, unknown> | null = null;
  let currentArray: { target: Record<string, unknown>; key: string; indent: number } | null = null;

  for (const rawLine of content.split(/\r?\n/)) {
    const withoutComment = stripComment(rawLine);
    if (!withoutComment.trim()) {
      continue;
    }

    const indent = leadingSpaces(withoutComment);
    const line = withoutComment.trim();

    if (line.startsWith("- ")) {
      if (!currentArray || indent <= currentArray.indent) {
        throw new Error(`Invalid YAML list item: ${rawLine}`);
      }

      const values = arrayAt(currentArray.target, currentArray.key);
      values.push(parseScalar(line.slice(2).trim()));
      continue;
    }

    const match = line.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/);
    if (!match) {
      throw new Error(`Invalid YAML line: ${rawLine}`);
    }

    const key = match[1];
    const value = match[2];
    currentArray = null;

    if (indent === 0) {
      if (!value) {
        const nextSection: Record<string, unknown> = {};
        root[key] = nextSection;
        section = nextSection;
        continue;
      }

      root[key] = parseScalar(value);
      section = null;
      continue;
    }

    if (!section) {
      throw new Error(`Nested YAML key without a section: ${rawLine}`);
    }

    if (!value) {
      section[key] = [];
      currentArray = { target: section, key, indent };
      continue;
    }

    section[key] = parseScalar(value);
  }

  return root;
}

function cloneDefaultConfig(): CrackConfig {
  return {
    ...DEFAULT_CRACK_CONFIG,
    agent: { ...DEFAULT_CRACK_CONFIG.agent, extraArgs: [...DEFAULT_CRACK_CONFIG.agent.extraArgs] },
    verify: { ...DEFAULT_CRACK_CONFIG.verify, commands: [...DEFAULT_CRACK_CONFIG.verify.commands] },
    concurrency: { ...DEFAULT_CRACK_CONFIG.concurrency },
    locks: { ...DEFAULT_CRACK_CONFIG.locks },
    memory: { ...DEFAULT_CRACK_CONFIG.memory },
    planning: { ...DEFAULT_CRACK_CONFIG.planning },
    state: { ...DEFAULT_CRACK_CONFIG.state },
  };
}

function stripComment(line: string): string {
  let quote: "\"" | "'" | null = null;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if ((character === "\"" || character === "'") && (index === 0 || line[index - 1] !== "\\")) {
      quote = quote === character ? null : quote ?? character;
      continue;
    }
    if (character === "#" && !quote) {
      return line.slice(0, index);
    }
  }

  return line;
}

function leadingSpaces(value: string): number {
  return value.match(/^ */)?.[0].length ?? 0;
}

function parseScalar(value: string): unknown {
  const trimmed = value.trim();
  if (trimmed === "true") {
    return true;
  }
  if (trimmed === "false") {
    return false;
  }
  if (/^-?\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10);
  }
  if (
    (trimmed.startsWith("\"") && trimmed.endsWith("\""))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed
      .slice(1, -1)
      .split(",")
      .map((entry) => parseScalar(entry.trim()))
      .filter((entry) => entry !== "");
  }

  return trimmed;
}

function arrayAt(target: Record<string, unknown>, key: string): unknown[] {
  const value = target[key];
  if (Array.isArray(value)) {
    return value;
  }

  const array: unknown[] = [];
  target[key] = array;
  return array;
}

function objectValue(source: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const value = source[key];
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stringValue(source: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }

  return undefined;
}

function stringArrayValue(source: Record<string, unknown>, ...keys: string[]): string[] | undefined {
  for (const key of keys) {
    const value = source[key];
    if (Array.isArray(value)) {
      return value.map((entry) => String(entry).trim()).filter(Boolean);
    }
  }

  return undefined;
}

function booleanValue(source: Record<string, unknown>, ...keys: string[]): boolean | undefined {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "boolean") {
      return value;
    }
  }

  return undefined;
}

function numberValue(source: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }

  return undefined;
}

function parseEnum<T extends string>(value: string, allowed: readonly T[], name: string): T {
  if (allowed.includes(value as T)) {
    return value as T;
  }

  throw new Error(`${name} must be one of: ${allowed.join(", ")}`);
}
