import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { PluginToolArguments } from "@tenonade/protocol/plugin-rpc";

type Job = {
  sessionId: string; jobId: string; pid: number; done: Promise<void>;
  output: string; start: number; exit?: number | string;
};

function stop(job: Job) {
  if (job.exit !== undefined) return;
  try { process.kill(-job.pid, "SIGKILL"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

async function result(job: Job, offset: number, wait: number, signal: AbortSignal) {
  const aborted = Promise.withResolvers<void>();
  const cancel = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(aborted.resolve, Math.min(wait * 1000, 2147483647));
  try {
    signal.throwIfAborted();
    if (wait) await Promise.race([job.done, aborted.promise]);
    const from = Math.max(offset, job.start);
    const output = job.output.slice(from - job.start, from - job.start + 32768);
    return { jobId: job.jobId, exit: job.exit, output, offset: from + output.length,
      truncated: from > offset, more: from + output.length < job.start + job.output.length };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

export class Jobs {
  jobs = new Map<string, Job>();
  changed: (active: boolean) => void;

  constructor(changed: (active: boolean) => void) { this.changed = changed; }

  private report() { this.changed([...this.jobs.values()].some(job => job.exit === undefined)); }

  async exec(sessionId: string, projectRoot: string, args: PluginToolArguments, signal: AbortSignal) {
    const root = await realpath(projectRoot);
    const dir = String(args.cwd ?? ".");
    if (isAbsolute(dir)) throw new Error("Expected a relative cwd");
    const cwd = await realpath(resolve(root, dir));
    const path = relative(root, cwd);
    if (path === ".." || path.startsWith("../")) throw new Error("cwd outside project");
    signal.throwIfAborted();
    const child = spawn("/bin/sh", ["-c", String(args.command)], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const finished = Promise.withResolvers<void>();
    const job: Job = { jobId: randomUUID(), sessionId, pid: child.pid!, done: finished.promise, output: "", start: 0 };
    child.once("error", error => { job.exit = error.message; });
    child.once("close", (code, reason) => {
      job.exit ??= code ?? reason ?? "unknown";
      finished.resolve();
      this.report();
      setTimeout(() => this.jobs.delete(job.jobId), 30 * 60_000).unref();
    });
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8").on("data", (text: string) => {
        job.output += text;
        if (job.output.length > 262144) {
          job.start += job.output.length - 262144;
          job.output = job.output.slice(-262144);
        }
      });
    }
    this.jobs.set(job.jobId, job);
    this.report();
    try { return await result(job, 0, Number(args.wait ?? 10), signal); }
    catch (error) { stop(job); throw error; }
  }

  async read(sessionId: string, args: PluginToolArguments, signal: AbortSignal) {
    const job = this.jobs.get(String(args.jobId));
    if (!job || job.sessionId !== sessionId) throw new Error("Unknown job");
    if (args.op === "cancel") stop(job);
    return result(job, Number(args.offset ?? 0), 1, signal);
  }

  close() { for (const job of this.jobs.values()) stop(job); }
}
