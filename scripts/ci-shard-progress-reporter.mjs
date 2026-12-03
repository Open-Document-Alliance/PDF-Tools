import os from "os";
import { execFileSync } from "child_process";

// CI-only Vitest reporter for the pull-request gate (bead kgiv). Several gate
// shards have stopped reporting after about 55 minutes on a job that normally
// takes 12 to 15, with "hosted runner lost communication" and no log. This
// reporter adds the evidence such a run needs, alongside the default reporter:
//
// - a line when each test file is queued to run (before it is imported) and
//   when it ends, with its duration;
// - every SAMPLE_MS, the machine's free memory, load and the processes using
//   the most memory, plus each test file that is still running and for how
//   long, so a file that hangs or grows is named while the runner is alive;
// - at the end, the slowest test files.
//
// It only prints. Used from .github/workflows/pull-request-gate.yml; never
// part of a local run.
const SAMPLE_MS = 30_000;
const TOP_PROCESSES = 5;
const SLOWEST_FILES = 15;

const started = Date.now();
const elapsed = (from = started) => `${((Date.now() - from) / 1000).toFixed(0)}s`;
const mib = bytes => `${Math.round(bytes / 1024 / 1024)} MiB`;
const print = line => process.stdout.write(`[shard-progress +${elapsed()}] ${line}\n`);

function topProcesses() {
  if (process.platform !== "linux") return [];
  try {
    const out = execFileSync("ps", ["-eo", "pid,rss,etimes,comm", "--sort=-rss", "--no-headers"], {
      encoding: "utf8",
      timeout: 5_000,
    });
    return out.split("\n").filter(Boolean).slice(0, TOP_PROCESSES).map(row => {
      const [pid, rssKiB, seconds, ...command] = row.trim().split(/\s+/);
      return `${command.join(" ")} pid ${pid} rss ${Math.round(Number(rssKiB) / 1024)} MiB up ${seconds}s`;
    });
  } catch (error) {
    return [`ps failed: ${error.message}`];
  }
}

function fileName(testModule) {
  const root = testModule.project?.config?.root;
  const id = testModule.moduleId;
  return root && id.startsWith(`${root}/`) ? id.slice(root.length + 1) : id;
}

export default class ShardProgressReporter {
  running = new Map();
  finished = [];
  timer = null;

  onTestRunStart() {
    print(`start: ${os.cpus().length} CPUs, ${mib(os.totalmem())} memory, ${mib(os.freemem())} free`);
    this.timer = setInterval(() => this.sample(), SAMPLE_MS);
    this.timer.unref();
  }

  sample() {
    const [one, five] = os.loadavg();
    print(`memory ${mib(os.freemem())} free of ${mib(os.totalmem())}; load ${one.toFixed(2)} ${five.toFixed(2)}`);
    for (const [name, since] of this.running) print(`  running ${name} for ${elapsed(since)}`);
    for (const line of topProcesses()) print(`  ${line}`);
  }

  onTestModuleQueued(testModule) {
    const name = fileName(testModule);
    this.running.set(name, Date.now());
    print(`begin ${name}`);
  }

  onTestModuleEnd(testModule) {
    const name = fileName(testModule);
    const since = this.running.get(name) ?? Date.now();
    this.running.delete(name);
    const ms = Date.now() - since;
    this.finished.push({ name, ms, state: testModule.state() });
    print(`end ${name} ${testModule.state()} in ${(ms / 1000).toFixed(1)}s; ${mib(os.freemem())} free`);
  }

  onTestRunEnd() {
    if (this.timer) clearInterval(this.timer);
    const slowest = [...this.finished].sort((a, b) => b.ms - a.ms).slice(0, SLOWEST_FILES);
    print(`slowest ${slowest.length} of ${this.finished.length} test files:`);
    for (const { name, ms, state } of slowest) print(`  ${(ms / 1000).toFixed(1)}s ${state} ${name}`);
  }
}
