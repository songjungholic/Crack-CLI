import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export type VerifyCommandResult = {
  command: string;
  status: number;
  stdout: string;
  stderr: string;
};

export type VerifyResult =
  | {
      status: "passed";
      commands: VerifyCommandResult[];
    }
  | {
      status: "failed";
      commands: VerifyCommandResult[];
      failedCommand: VerifyCommandResult;
      outputPath?: string;
      summary: string;
    };

export type VerifyOptions = {
  cwd: string;
  commands: string[];
  logDir?: string;
};

export async function runVerifyCommands(options: VerifyOptions): Promise<VerifyResult> {
  const results: VerifyCommandResult[] = [];
  for (const command of options.commands) {
    const result = await runShellCommand(command, options.cwd);
    results.push(result);
    if (result.status !== 0) {
      const summary = summarizeVerifyFailure(result);
      const outputPath = options.logDir ? await writeVerifyOutput(options.logDir, result) : undefined;
      return {
        status: "failed",
        commands: results,
        failedCommand: result,
        outputPath,
        summary,
      };
    }
  }

  return { status: "passed", commands: results };
}

export function summarizeVerifyFailure(result: VerifyCommandResult): string {
  const output = [result.stderr, result.stdout].join("\n").trim();
  const firstLine = output.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim();
  return firstLine
    ? `Verify command failed (${result.command}, exit ${result.status}): ${firstLine}`
    : `Verify command failed (${result.command}, exit ${result.status}).`;
}

export function verifyOutputTail(result: VerifyCommandResult, maxLines = 20): string {
  return [result.stderr, result.stdout]
    .join("\n")
    .trim()
    .split(/\r?\n/)
    .slice(-maxLines)
    .join("\n");
}

async function runShellCommand(command: string, cwd: string): Promise<VerifyCommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      cwd,
      env: process.env,
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({ command, status: status ?? 1, stdout, stderr });
    });
  });
}

async function writeVerifyOutput(logDir: string, result: VerifyCommandResult): Promise<string> {
  await mkdir(logDir, { recursive: true });
  const outputPath = path.join(logDir, `verify-${Date.now()}.log`);
  await writeFile(
    outputPath,
    [
      `$ ${result.command}`,
      `exit code: ${result.status}`,
      "",
      "stderr:",
      result.stderr.trim(),
      "",
      "stdout:",
      result.stdout.trim(),
      "",
    ].join("\n"),
    "utf8",
  );

  return outputPath;
}
