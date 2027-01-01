import { execFile } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";

export async function gitWorktree(cwd: string, signal: AbortSignal) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  const git = async (...args: string[]) =>
    (
      await promisify(execFile)("git", ["--no-optional-locks", ...args], {
        cwd,
        env,
        signal,
        timeout: 3000,
        maxBuffer: 16384,
      })
    ).stdout.replace(/\n$/, "");
  const optional = async (...args: string[]) => {
    try {
      return await git(...args);
    } catch (e) {
      if ((e as { code?: unknown }).code === 1) return null;
      throw e;
    }
  };
  try {
    const root = await git("rev-parse", "--show-toplevel");
    const branch = await optional("symbolic-ref", "--quiet", "--short", "HEAD");
    const commit = await optional("rev-parse", "--verify", "--quiet", "HEAD");
    return {
      git: true as const,
      root,
      repository: basename(root),
      branch,
      commit,
      detached: branch === null,
    };
  } catch {
    signal.throwIfAborted();
    return {
      git: false as const,
      reason: "No accessible Git worktree in MCP working directory",
    };
  }
}

export async function gitContext(cwd: string, signal: AbortSignal) {
  const { root, ...context } = await gitWorktree(cwd, signal);
  return context;
}
