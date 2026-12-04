import os from "os";
import { execFile } from "child_process";

// CI-only Vitest reporter for the pull-request gate (bead kgiv). Several gate
// shards have stopped reporting after 55 to 63 minutes on a job that normally
// takes 10 to 25, with "hosted runner lost communication" and no log. This
// reporter adds the evidence such a run needs, alongside the default and
// GitHub Actions reporters:
//
// - a line when a worker starts each test file and when the file ends, with
//   its project and duration;
// - every SAMPLE_MS, the machine's free memory, load and the processes using
//   the most memory, plus each test file that is still running and for how
//   long, so a file that hangs or grows is named while the runner is alive;
// - at the end of a run that finishes, the slowest test files. A run stopped
//   by the step's time limit ends without that summary: the evidence then is
//   the last "begin" with no "end", and the samples before it.
//
// It only prints. Used from .github/workflows/pull-request-gate.yml; never
// part of a local run.
const SAMPLE_MS = 30_000;
const TOP_PROCESSES = 5;
const SLOWEST_FILES = 15;
const PS_TIMEOUT_MS = 5_000;

const started = Date.now();
const elapsed = (from = started) => `${((Date.now() - from) / 1000).toFixed(0)}s`;
const mib = bytes => `${Math.round(bytes / 1024 / 1024)} MiB`;
const print = line => process.stdout.write(`[shard-progress +${elapsed()}] ${line}\n`);

// Asynchronous, so a slow ps under memory pressure cannot hold Vitest's own
// process; a sample whose ps has not answered is simply printed without it.
function printTopProcesses() {
  if (process.platform !== "linux") return;
  execFile("ps", ["-eo", "pid,rss,etimes,comm", "--sort=-rss", "--no-headers"], {
    encoding: "utf8",
    timeout: PS_TIMEOUT_MS,
  }, (error, out) => {
    if (error) {
      print(`  ps failed: ${error.message}`);
      return;
    }
    for (const row of out.split("\n").filter(Boolean).slice(0, TOP_PROCESSES)) {
      const [pid, rssKiB, seconds, ...command] = row.trim().split(/\s+/);
      print(`  ${command.join(" ")} pid ${pid} rss ${Math.round(Number(rssKiB) / 1024)} MiB up ${seconds}s`);
    }
  }).unref();
}

function label(testModule) {
  const root = testModule.project?.config?.root;
  const id = testModule.moduleId;
  const file = root && id.startsWith(`${root}/`) ? id.slice(root.length + 1) : id;
  const project = testModule.project?.name;
  return project ? `${file} [${project}]` : file;
}

export default class ShardProgressReporter {
  // Keyed by the test module's id, which is unique per file and project.
  running = new Map();
  finished = [];
  timer = null;

  onTestRunStart() {
    print(`start: vitest pid ${process.pid}, ${os.cpus().length} CPUs, ${mib(os.totalmem())} memory, ${mib(os.freemem())} free`);
    this.timer = setInterval(() => this.sample(), SAMPLE_MS);
    this.timer.unref();
  }

  sample() {
    const [one, five] = os.loadavg();
    print(`memory ${mib(os.freemem())} free of ${mib(os.totalmem())}; load ${one.toFixed(2)} ${five.toFixed(2)}`);
    for (const { name, since } of this.running.values()) print(`  running ${name} for ${elapsed(since)}`);
    printTopProcesses();
  }

  onTestModuleQueued(testModule) {
    const name = label(testModule);
    this.running.set(testModule.id, { name, since: Date.now() });
    print(`begin ${name}`);
  }

  onTestModuleEnd(testModule) {
    const entry = this.running.get(testModule.id) ?? { name: label(testModule), since: Date.now() };
    this.running.delete(testModule.id);
    const ms = Date.now() - entry.since;
    const state = testModule.state();
    this.finished.push({ name: entry.name, ms, state });
    print(`end ${entry.name} ${state} in ${(ms / 1000).toFixed(1)}s; ${mib(os.freemem())} free`);
  }

  onTestRunEnd() {
    if (this.timer) clearInterval(this.timer);
    const slowest = [...this.finished].sort((a, b) => b.ms - a.ms).slice(0, SLOWEST_FILES);
    print(`slowest ${slowest.length} of ${this.finished.length} test files:`);
    for (const { name, ms, state } of slowest) print(`  ${(ms / 1000).toFixed(1)}s ${state} ${name}`);
  }
}
