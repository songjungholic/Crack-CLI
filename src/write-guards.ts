export type AgentRole = "router" | "planner" | "implementer" | "merge" | "replan";

export type WriteGuardViolation = {
  path: string;
  reason: string;
};

export type WriteGuardResult =
  | { allowed: true }
  | { allowed: false; violations: WriteGuardViolation[] };

export function validateWriteGuard(options: {
  role: AgentRole;
  changedPaths: string[];
  allowedPaths?: string[];
}): WriteGuardResult {
  const violations = options.changedPaths
    .map((changedPath) => violationForPath(options.role, normalizePath(changedPath), options.allowedPaths ?? []))
    .filter((violation): violation is WriteGuardViolation => violation !== null);

  return violations.length === 0 ? { allowed: true } : { allowed: false, violations };
}

export function assertWriteGuard(options: {
  role: AgentRole;
  changedPaths: string[];
  allowedPaths?: string[];
}): void {
  const result = validateWriteGuard(options);
  if (result.allowed) {
    return;
  }

  throw new Error(
    `Write guard violation for ${options.role}: ${
      result.violations.map((violation) => `${violation.path} (${violation.reason})`).join(", ")
    }`,
  );
}

function violationForPath(
  role: AgentRole,
  changedPath: string,
  allowedPaths: string[],
): WriteGuardViolation | null {
  const denied = deniedReason(changedPath);
  if (denied) {
    return { path: changedPath, reason: denied };
  }

  if (role === "router") {
    return { path: changedPath, reason: "router is read-only" };
  }

  if (role === "implementer" && (changedPath === ".crack" || changedPath.startsWith(".crack/"))) {
    return { path: changedPath, reason: ".crack is off-limits for implementer" };
  }

  if (role === "planner") {
    return allowedPaths.some((allowedPath) => normalizePath(allowedPath) === changedPath)
      ? null
      : { path: changedPath, reason: "planner may only write the selected plan" };
  }

  if (role === "merge") {
    return allowedPaths.some((allowedPath) => normalizePath(allowedPath) === changedPath)
      ? null
      : { path: changedPath, reason: "merge agent may only write conflicted files" };
  }

  if (role === "replan") {
    return allowedPaths.some((allowedPath) => normalizePath(allowedPath) === changedPath)
      ? null
      : { path: changedPath, reason: "replan agent may only write the selected plan" };
  }

  return null;
}

function deniedReason(changedPath: string): string | null {
  if (changedPath === ".git" || changedPath.startsWith(".git/")) {
    return ".git is denied";
  }
  if (changedPath === ".env" || changedPath.startsWith(".env")) {
    return "environment files are denied";
  }
  if (changedPath === "node_modules" || changedPath.startsWith("node_modules/")) {
    return "node_modules is denied";
  }
  if (changedPath === "dist" || changedPath.startsWith("dist/")) {
    return "dist is denied";
  }

  return null;
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\/+/, "");
}
