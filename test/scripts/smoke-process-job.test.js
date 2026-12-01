import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { runProcess } from "../../scripts/smoke-process.mjs";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createSupervisor, helperHandle, lineReader, loadKernel } from "../../scripts/smoke-process-job.mjs";

const root = mkdtempSync(join(tmpdir(), "smoke-process-job-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const JOB_SCRIPT = join(import.meta.dir, "../../scripts/smoke-process-job.mjs");
const SMOKE_PROCESS = pathToFileURL(join(import.meta.dir, "../../scripts/smoke-process.mjs")).href;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
};
const waitDead = async (pid, ms = 5000) => {
  const stop = Date.now() + ms;
  while (alive(pid) && Date.now() < stop) await sleep(50);
  return !alive(pid);
};
const reap = (pid) => spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", timeout: 5000 });
const pidsOf = (stdout, tag) => [...stdout.matchAll(new RegExp(`${tag}:(\\d+)`, "g"))].map((m) => Number(m[1]));
const GRANDCHILD = `process.stdout.write("gc:"+process.pid+"\\n");setTimeout(()=>{},60000)`;
const SPAWN_GC = `require("node:child_process").spawn(process.execPath,["-e",${JSON.stringify(GRANDCHILD)}],{stdio:["ignore","inherit","inherit"]})`;
const ROOT_PID = `process.stdout.write("root:"+process.pid+"\\n");`;

/** After a run: every pid the target printed is gone (survivors are killed so a failure cannot leak). */
async function expectAllDead(stdout) {
  const pids = [...pidsOf(stdout, "root"), ...pidsOf(stdout, "gc"), ...pidsOf(stdout, "mid")];
  expect(pids.length).toBeGreaterThan(0);
  const survivors = [];
  for (const pid of pids) if (!(await waitDead(pid, 1500))) survivors.push(pid);
  for (const pid of survivors) reap(pid);
  expect(survivors).toEqual([]);
}

describe.skipIf(process.platform !== "win32")("windows job containment (real processes)", () => {
  test("a natural exit settles the job: an orphaned grandchild is terminated and the real exit code survives", async () => {
    const result = await runProcess(process.execPath, ["-e", `${ROOT_PID}${SPAWN_GC};setTimeout(()=>process.exit(3),900)`], { timeoutMs: 15000 });
    expect(result).toMatchObject({ code: 3, timedOut: false, cleanupVerified: true });
    expect(result.error).toBeUndefined();
    expect(result.stdout).toContain("gc:");
    await expectAllDead(result.stdout);
  }, 30000);

  test("a timeout terminates the whole tree, including an orphan whose entire parent chain already exited", async () => {
    const mid = `process.stdout.write("mid:"+process.pid+"\\n");${SPAWN_GC};setTimeout(()=>process.exit(0),700)`;
    const root_ = `${ROOT_PID}require("node:child_process").spawn(process.execPath,["-e",${JSON.stringify(mid)}],{stdio:["ignore","inherit","inherit"]});setTimeout(()=>{},60000)`;
    const result = await runProcess(process.execPath, ["-e", root_], { timeoutMs: 4000 });
    expect(result).toMatchObject({ timedOut: true, cleanupVerified: true });
    expect(pidsOf(result.stdout, "gc").length).toBe(1);
    await expectAllDead(result.stdout);
  }, 30000);

  test("abort terminates the tree, is reported as aborted (not timed out, not success) and is verified", async () => {
    const controller = new AbortController();
    const running = runProcess(process.execPath, ["-e", `${ROOT_PID}${SPAWN_GC};setTimeout(()=>{},60000)`], { timeoutMs: 60000, signal: controller.signal });
    setTimeout(() => controller.abort(), 2500);
    const started = Date.now();
    const result = await running;
    expect(result).toMatchObject({ aborted: true, timedOut: false, cleanupVerified: true });
    expect(Date.now() - started).toBeLessThan(15000);
    await expectAllDead(result.stdout);
  }, 40000);

  test("an already-aborted signal launches nothing", async () => {
    const marker = join(root, "pre-aborted-ran");
    const result = await runProcess(process.execPath, ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)},"x")`], { timeoutMs: 15000, signal: AbortSignal.abort() });
    expect(result).toMatchObject({ aborted: true, timedOut: false, cleanupVerified: true });
    await sleep(1500);
    expect(existsSync(marker)).toBe(false);
  }, 20000);

  test("an output budget overrun terminates the tree and is verified", async () => {
    const root_ = `${ROOT_PID}${SPAWN_GC};setTimeout(()=>process.stdout.write("x".repeat(5000)),1500);setTimeout(()=>{},60000)`;
    const result = await runProcess(process.execPath, ["-e", root_], { timeoutMs: 30000, maxStdoutBytes: 2000 });
    expect(result).toMatchObject({ outputLimit: "stdout", timedOut: false, cleanupVerified: true });
    await expectAllDead(result.stdout);
  }, 40000);

  test("a target that cannot be launched reports an error without hanging, and nothing is left", async () => {
    const result = await runProcess(join(root, "no-such-program.exe"), [], { timeoutMs: 15000 });
    expect(result).toMatchObject({ code: -1, timedOut: false, cleanupVerified: true });
    expect(typeof result.error).toBe("string");
  }, 20000);

  test("a supervisor that dies without a receipt is never a verification, and the kernel still kills the job", async () => {
    // The target kills its great-grandparent (the supervisor, outside the job) after looking its pid up.
    const target = `
      const { spawnSync } = require("node:child_process");
      process.stdout.write("root:" + process.pid + "\\n");
      const q = spawnSync("powershell", ["-NoProfile", "-Command", "(Get-CimInstance Win32_Process -Filter 'ProcessId=" + process.ppid + "').ParentProcessId"], { encoding: "utf8" });
      process.kill(Number(q.stdout.trim()), "SIGKILL");
      setTimeout(() => {}, 60000);
    `;
    const result = await runProcess(process.execPath, ["-e", target], { timeoutMs: 40000 });
    expect(result.cleanupVerified).toBe(false);
    await expectAllDead(result.stdout);
  }, 60000);

  test("the supervisor settles the job when its parent dies (pipe EOF), killing the tree", async () => {
    const pidFile = join(root, "parent-death-pid");
    const runner = join(root, "parent-death-runner.mjs");
    const target = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setTimeout(()=>{},60000)`;
    writeFileSync(runner, `import { runProcess } from ${JSON.stringify(SMOKE_PROCESS)};\nawait runProcess(process.execPath, ["-e", ${JSON.stringify(target)}], { timeoutMs: 120000 });\n`);
    const parent = spawn(process.execPath, [runner], { stdio: "ignore" });
    const stop = Date.now() + 20000;
    while (!existsSync(pidFile) && Date.now() < stop) await sleep(100);
    const targetPid = Number(readFileSync(pidFile, "utf8"));
    expect(alive(targetPid)).toBe(true);
    parent.kill("SIGKILL");
    const dead = await waitDead(targetPid, 15000);
    if (!dead) reap(targetPid);
    expect(dead).toBe(true);
  }, 60000);

  const payload = () => Buffer.from(JSON.stringify({ command: process.execPath, args: ["-e", `${ROOT_PID}${SPAWN_GC};setTimeout(()=>{},60000)`] })).toString("base64");
  /** Collects a spawned script's stdout until `gc:<pid>` appears (the target tree is then fully started). */
  const untilGrandchild = async (child) => {
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    const stop = Date.now() + 20000;
    while (!/gc:\d+/.test(out) && Date.now() < stop) await sleep(50);
    return out;
  };

  test("closing the last job handle kills every member (KILL_ON_JOB_CLOSE), independent of any supervisor logic", async () => {
    const kernel = await loadKernel();
    const name = `Local\\reflex-smoke-job-test-${crypto.randomUUID()}`;
    const job = kernel.createJob(name);
    expect(job).toBeTruthy();
    expect(kernel.createJob(name)).toBeUndefined(); // a colliding name is refused, never adopted
    const helper = spawn(process.execPath, [JOB_SCRIPT, "join", name, payload()], { stdio: ["ignore", "pipe", "inherit", "pipe"] });
    const out = await untilGrandchild(helper);
    const pids = [helper.pid, ...pidsOf(out, "root"), ...pidsOf(out, "gc")];
    try {
      expect(pids.length).toBe(3);
      expect(kernel.active(job)).toBe(3);
      kernel.close(job);
      for (const pid of pids) expect(await waitDead(pid, 5000)).toBe(true);
    } finally {
      for (const pid of pids) if (alive(pid)) reap(pid);
    }
  }, 40000);

  test("a helper that cannot join the job never starts the target", async () => {
    const marker = join(root, "unjoined-target-ran");
    const target = Buffer.from(JSON.stringify({ command: process.execPath, args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)},"x")`] })).toString("base64");
    const helper = spawn(process.execPath, [JOB_SCRIPT, "join", `Local\\reflex-smoke-job-absent-${crypto.randomUUID()}`, target], { stdio: ["ignore", "inherit", "inherit", "pipe"] });
    let fd3 = "";
    helper.stdio[3].on("data", (d) => (fd3 += d));
    const code = await new Promise((resolve) => helper.on("exit", resolve));
    await sleep(1000);
    expect(code).not.toBe(0);
    expect(fd3).toContain("failed:");
    expect(fd3).not.toContain("joined");
    expect(existsSync(marker)).toBe(false);
  }, 30000);

  test("parent-pipe EOF alone settles the job: the supervisor kills the tree and sends an empty receipt", async () => {
    const supervisor = spawn(process.execPath, [JOB_SCRIPT, "supervise", payload()], { stdio: ["pipe", "pipe", "inherit", "pipe"] });
    let receipt = "";
    supervisor.stdio[3].on("data", (d) => (receipt += d));
    const out = await untilGrandchild(supervisor);
    const pids = [...pidsOf(out, "root"), ...pidsOf(out, "gc")];
    try {
      expect(pids.length).toBe(2);
      supervisor.stdin.end(); // no 'terminate': the parent just went away
      const stop = Date.now() + 15000;
      while (!receipt.includes("\n") && Date.now() < stop) await sleep(50);
      expect(JSON.parse(receipt.trim())).toMatchObject({ ev: "receipt", empty: true });
      for (const pid of pids) expect(await waitDead(pid, 5000)).toBe(true);
    } finally {
      for (const pid of [supervisor.pid, ...pids]) if (alive(pid)) reap(pid);
    }
  }, 40000);

  const node = Bun.which("node");
  describe.skipIf(!node)("a Node parent", () => {
    const run = (name, path) => {
      const runner = join(root, `${name}.mjs`);
      const marker = join(root, `${name}-marker`);
      const target = `require("node:fs").writeFileSync(${JSON.stringify(marker)},"x");${ROOT_PID}${SPAWN_GC};setTimeout(()=>process.exit(0),700)`;
      writeFileSync(
        runner,
        `import { runProcess } from ${JSON.stringify(SMOKE_PROCESS)};\nconst r = await runProcess(${JSON.stringify(process.execPath)}, ["-e", ${JSON.stringify(target)}], { timeoutMs: 20000 });\nconsole.log(JSON.stringify(r));\n`,
      );
      const out = spawnSync(node, [runner], { encoding: "utf8", env: { ...process.env, PATH: path }, timeout: 60000 });
      return { result: JSON.parse(out.stdout.trim().split("\n").at(-1)), marker };
    };

    test("gets the same job guarantee through the Bun supervisor", async () => {
      const { result, marker } = run("node-parent-ok", process.env.PATH);
      expect(result).toMatchObject({ code: 0, cleanupVerified: true });
      expect(existsSync(marker)).toBe(true);
      await expectAllDead(result.stdout);
    }, 90000);

    test("terminates the whole tree on timeout and on abort, verified, through the Bun supervisor", async () => {
      const runner = join(root, "node-parent-cancel.mjs");
      const target = `${ROOT_PID}${SPAWN_GC};setTimeout(()=>{},60000)`;
      writeFileSync(
        runner,
        `import { runProcess } from ${JSON.stringify(SMOKE_PROCESS)};
const args = ["-e", ${JSON.stringify(target)}];
const timeout = await runProcess(${JSON.stringify(process.execPath)}, args, { timeoutMs: 3000 });
const controller = new AbortController();
setTimeout(() => controller.abort(), 2500);
const abort = await runProcess(${JSON.stringify(process.execPath)}, args, { timeoutMs: 60000, signal: controller.signal });
console.log(JSON.stringify({ timeout, abort }));
`,
      );
      const out = spawnSync(node, [runner], { encoding: "utf8", timeout: 90000 });
      const { timeout, abort } = JSON.parse(out.stdout.trim().split("\n").at(-1));
      expect(timeout).toMatchObject({ timedOut: true, cleanupVerified: true });
      expect(abort).toMatchObject({ aborted: true, timedOut: false, cleanupVerified: true });
      await expectAllDead(timeout.stdout);
      await expectAllDead(abort.stdout);
    }, 120000);

    test("fails closed before any target when Bun is not available", () => {
      const { result, marker } = run("node-parent-nobun", dirname(node).split(delimiter)[0]);
      expect(result.error).toMatch(/bun/i);
      expect(result.code).toBe(-1);
      expect(result.cleanupVerified).toBe(true); // nothing was ever started
      expect(existsSync(marker)).toBe(false);
    }, 90000);
  });
});

// The supervisor state machine with a scripted kernel and helper: no real processes, deterministic ordering.
function harness({ createJob = true, terminate = true, active = () => 0, exitsOn = "request", reapable = true } = {}) {
  const log = [];
  const receipts = [];
  let helperExit;
  const kernel = {
    createJob: () => (createJob ? 7 : undefined),
    terminate: () => (log.push("terminate"), terminate),
    active: () => active(log),
    close: () => void log.push("close"),
  };
  const events = {};
  const startHelper = (_name, e) => {
    log.push("start");
    Object.assign(events, e);
    return {
      exited: new Promise((resolve) => {
        helperExit = resolve;
      }),
      kill: () => {
        log.push("kill-helper");
        if (reapable) helperExit(1);
      },
    };
  };
  const supervisor = createSupervisor({ kernel, startHelper, report: (r) => receipts.push(r), name: "n", joinMs: 5000, reapMs: 60, activeMs: 120 });
  return { log, receipts, events, supervisor, exit: (code) => helperExit(code) };
}
const settled = (h) => h.supervisor.done.then(() => sleep(0));

describe("fd 3 line reader", () => {
  test("a line split across chunks is delivered once, whole", () => {
    const lines = [];
    const push = lineReader((line) => lines.push(line));
    push("joi");
    expect(lines).toEqual([]);
    push("ned\nfailed:could not");
    expect(lines).toEqual(["joined"]);
    push(" join\n");
    expect(lines).toEqual(["joined", "failed:could not join"]);
  });

  test("an unterminated line is never delivered and the retained part is bounded", () => {
    const lines = [];
    const push = lineReader((line) => lines.push(line));
    for (let i = 0; i < 100; i++) push("x".repeat(1000));
    push("\n");
    expect(lines.length).toBe(1);
    expect(lines[0].length).toBeLessThanOrEqual(4096 + 1000);
  });
});

describe("job supervisor state machine", () => {
  test("natural helper exit: the job is terminated and observed empty even though the exit code was 0", async () => {
    const h = harness();
    h.events.joined();
    h.exit(0);
    await settled(h);
    expect(h.log).toEqual(["start", "terminate", "close"]);
    expect(h.receipts).toEqual([{ code: 0, empty: true }]);
  });

  test("leftover members after the deadline are never reported empty", async () => {
    const h = harness({ active: () => 2 });
    h.events.joined();
    h.exit(0);
    await settled(h);
    expect(h.receipts[0]).toMatchObject({ code: 0, empty: false });
  });

  test("a failed ActiveProcesses query is never read as empty", async () => {
    const h = harness({ active: () => undefined });
    h.events.joined();
    h.exit(0);
    await settled(h);
    expect(h.receipts[0].empty).toBe(false);
  });

  test("a failed TerminateJobObject is never reported empty", async () => {
    const h = harness({ terminate: false });
    h.events.joined();
    h.exit(0);
    await settled(h);
    expect(h.receipts[0].empty).toBe(false);
  });

  test("ActiveProcesses is polled until it drains", async () => {
    // Freeze the clock so the drain deadline cannot expire: a loaded machine stretching the 25ms poll sleeps
    // must not cut polling short. Progress is driven by the read count alone.
    const spy = spyOn(Date, "now").mockImplementation(() => 1_000_000);
    let reads = 0;
    const h = harness({ active: () => (reads++ < 3 ? 1 : 0) });
    h.events.joined();
    h.exit(5);
    try { await settled(h); } finally { spy.mockRestore(); }
    expect(reads).toBeGreaterThan(3);
    expect(h.receipts).toEqual([{ code: 5, empty: true }]);
  });

  test("a request before the helper joined reaps the exact helper BEFORE touching the job and reports no launch", async () => {
    const h = harness();
    h.supervisor.request();
    await settled(h);
    expect(h.log).toEqual(["start", "kill-helper", "terminate", "close"]);
    expect(h.receipts[0]).toMatchObject({ code: -1, empty: true });
    expect(h.receipts[0].error).toBeString();
  });

  test("an unreapable helper is never reported empty", async () => {
    const h = harness({ reapable: false });
    h.supervisor.request();
    await settled(h);
    expect(h.receipts[0].empty).toBe(false);
  });

  test("a helper-reported failure (spawn error, join error) becomes the receipt error", async () => {
    const h = harness();
    h.events.failed("could not join the job (error 5)");
    h.exit(71);
    await settled(h);
    expect(h.receipts[0]).toMatchObject({ code: -1, empty: true, error: "could not join the job (error 5)" });
  });

  test("settling is idempotent across exit, request and EOF", async () => {
    const h = harness();
    h.events.joined();
    h.supervisor.request();
    h.supervisor.request();
    h.exit(0);
    await settled(h);
    expect(h.receipts.length).toBe(1);
    expect(h.log.filter((entry) => entry === "terminate").length).toBe(1);
  });

  test("a helper that never joins is reaped at the join timeout", async () => {
    const log = [];
    const receipts = [];
    let exit;
    const supervisor = createSupervisor({
      kernel: { createJob: () => 1, terminate: () => (log.push("terminate"), true), active: () => 0, close: () => { } },
      startHelper: () => ({ exited: new Promise((resolve) => (exit = resolve)), kill: () => (log.push("kill-helper"), exit(1)) }),
      report: (r) => receipts.push(r),
      name: "n",
      joinMs: 40,
      reapMs: 60,
      activeMs: 60,
    });
    await sleep(250);
    await supervisor.done;
    expect(log).toEqual(["kill-helper", "terminate"]);
    expect(receipts[0]).toMatchObject({ code: -1, empty: true });
    expect(receipts[0].error).toBeString();
  });

  test("a job that cannot be created launches no helper", () => {
    const h = harness({ createJob: false });
    expect(h.log).toEqual([]);
    expect(h.receipts[0]).toMatchObject({ code: -1, empty: true });
    expect(h.receipts[0].error).toBeString();
  });
});

// Lifecycle transitions against a FAKE child (no process is started, no signal is sent): an 'error' event is not
// an exit, and only a failure proven to precede any process may be called "nothing launched".
function fakeChild(opts = {}) {
  const child = new EventEmitter();
  child.pid = "pid" in opts ? opts.pid : 4242; // an explicit undefined is "no process was ever created"
  const stream = () => Object.assign(new PassThrough(), { unrefCalls: 0, unref() { this.unrefCalls++; return this; } });
  child.stdin = stream();
  child.stdout = stream();
  child.stderr = stream();
  child.stdio = [child.stdin, child.stdout, child.stderr, stream()];
  child.killCalls = [];
  child.kill = (signal) => (child.killCalls.push(signal), true);
  child.unrefCalls = 0;
  child.unref = () => void child.unrefCalls++;
  return child;
}
const eperm = () => Object.assign(new Error("kill EPERM"), { code: "EPERM" });

describe("helper adapter (fake helper)", () => {
  test("an error from a helper that exists is a failure, never an exit: the helper is not reaped", async () => {
    const helper = fakeChild();
    const failures = [];
    const handle = helperHandle(helper, { joined() { }, failed: (m) => failures.push(m) });
    helper.emit("spawn");
    helper.emit("error", eperm());
    const outcome = await Promise.race([handle.exited.then(() => "exited"), sleep(150).then(() => "pending")]);
    expect(outcome).toBe("pending");
    expect(failures).toEqual(["kill EPERM"]);
    helper.emit("exit", 9);
    expect(await handle.exited).toBe(9);
  });

  test("a spawn error with no process at all is the only error that counts as exited", async () => {
    const helper = fakeChild({ pid: undefined });
    const handle = helperHandle(helper, { joined() { }, failed() { } });
    helper.emit("error", new Error("spawn ENOENT"));
    expect(await handle.exited).toBe(-1);
  });

  test("an unreapable helper (kill error, no exit) is never reported empty by the supervisor", async () => {
    const helper = fakeChild();
    let events;
    const log = [];
    const receipts = [];
    const supervisor = createSupervisor({
      kernel: { createJob: () => 1, terminate: () => true, active: () => 0, close: () => { } },
      startHelper: (_name, e) => {
        events = e;
        const handle = helperHandle(helper, e);
        return { ...handle, kill: () => (log.push("kill"), helper.emit("error", eperm())) };
      },
      report: (r) => receipts.push(r),
      name: "n",
      joinMs: 5000,
      reapMs: 60,
      activeMs: 60,
    });
    helper.emit("spawn");
    events.joined();
    supervisor.request();
    await supervisor.done;
    expect(log).toEqual(["kill"]);
    expect(receipts[0].empty).toBe(false);
  });
});

describe("supervisor fd 3 drain", () => {
  test("a failed: line that trails the exit event is still the receipt error even though joined was already seen", async () => {
    const receipts = [];
    let events;
    let exit;
    const supervisor = createSupervisor({
      kernel: { createJob: () => 1, terminate: () => true, active: () => 0, close: () => { } },
      startHelper: (_name, e) => {
        events = e;
        return {
          exited: new Promise((resolve) => (exit = resolve)),
          kill() { },
          drain: async () => {
            await sleep(30);
            events.failed("spawn ENOENT"); // the line arrives only while draining
          },
        };
      },
      report: (r) => receipts.push(r),
      name: "n",
      joinMs: 5000,
      reapMs: 60,
      activeMs: 60,
    });
    events.joined();
    exit(127);
    await supervisor.done;
    expect(receipts[0]).toMatchObject({ code: -1, empty: true, error: "spawn ENOENT" });
  });
});

describe.skipIf(process.platform !== "win32")("runProcess parent lifecycle (fake supervisor child)", () => {
  const run = (child, opts = {}) => runProcess("unused", [], { timeoutMs: 20000, ...opts }, () => child);

  test("an error AFTER the spawn event is never the nothing-launched shortcut: no receipt means unverified", async () => {
    const child = fakeChild();
    child.stdin.on("finish", () => setTimeout(() => (child.emit("exit", 1), child.emit("close", 1)), 20)); // terminate request answered, no receipt
    const running = run(child);
    child.emit("spawn");
    child.emit("error", eperm());
    const result = await running;
    expect(result.cleanupVerified).toBe(false);
    expect(typeof result.error).toBe("string");
  }, 30000);

  test("an error before any process existed is a proven launch failure: nothing to clean up", async () => {
    const child = fakeChild({ pid: undefined });
    const running = run(child);
    child.emit("error", Object.assign(new Error("spawn bun ENOENT"), { code: "ENOENT" }));
    const result = await running;
    expect(result).toMatchObject({ code: -1, cleanupVerified: true });
    expect(result.error).toContain("ENOENT");
  }, 30000);

  test("a forced resolve (no receipt, no exit) is unverified and releases every owned pipe", async () => {
    const child = fakeChild();
    const result = await run(child, { timeoutMs: 100 });
    expect(result).toMatchObject({ timedOut: true, cleanupVerified: false });
    for (const stream of [child.stdin, child.stdout, child.stderr, child.stdio[3]]) {
      expect(stream.destroyed).toBe(true);
      expect(stream.unrefCalls).toBeGreaterThan(0);
    }
    expect(child.unrefCalls).toBeGreaterThan(0);
    expect(child.killCalls).toEqual(["SIGKILL"]);
  }, 30000);

  test("a receipt without the supervisor's exit event is never verification", async () => {
    const child = fakeChild();
    child.stdin.on("finish", () => setTimeout(() => (child.stdio[3].write(`${JSON.stringify({ ev: "receipt", code: 0, empty: true })}\n`), child.emit("close", 0)), 20));
    const result = await run(child, { timeoutMs: 50 });
    expect(result.cleanupVerified).toBe(false);
  }, 30000);

  // Bun's 'close' waits for stdin/stdout/stderr, not the extra fd 3 pipe: under load the receipt line arrives after
  // 'close'. Finishing on 'close' alone dropped it (Windows CI: verifier exit 1 reported as code 0, cleanup unverified).
  test("a receipt that trails the close event is still read", async () => {
    const child = fakeChild();
    const running = run(child);
    child.emit("spawn");
    child.emit("exit", 0);
    child.emit("close", 0);
    setTimeout(() => (child.stdio[3].write(`${JSON.stringify({ ev: "receipt", code: 1, empty: true })}\n`), child.stdio[3].end()), 50);
    expect(await running).toMatchObject({ code: 1, cleanupVerified: true });
  }, 30000);

  test("fd 3 ending without a receipt after close is unverified at once, and a silent fd 3 cannot hang the call", async () => {
    const ended = fakeChild();
    const first = run(ended);
    ended.emit("spawn"), ended.emit("exit", 0), ended.emit("close", 0);
    ended.stdio[3].end();
    expect(await first).toMatchObject({ code: 0, cleanupVerified: false });
    const silent = fakeChild();
    const started = Date.now();
    const second = run(silent);
    silent.emit("spawn"), silent.emit("exit", 0), silent.emit("close", 0); // fd 3 never ends
    expect(await second).toMatchObject({ cleanupVerified: false });
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 30000);
});

describe("helper join (scripted kernel32)", () => {
  const scripted = (overrides) => ({
    ptr: () => 1,
    symbols: { OpenJobObjectW: () => 7, AssignProcessToJobObject: () => 1, GetCurrentProcess: () => 3, CloseHandle: () => 1, GetLastError: () => 6, ...overrides },
  });
  test("joined means assigned AND the job handle closed", async () => {
    expect((await loadKernel(scripted({}))).assignSelf("n")).toEqual({ ok: true, error: 0 });
  });
  test("a job handle that could not be closed fails the join, so the target is never started", async () => {
    const closes = [];
    const result = (await loadKernel(scripted({ CloseHandle: (h) => (closes.push(h), 0) }))).assignSelf("n");
    expect(result.ok).toBe(false);
    expect(closes).toEqual([7]);
  });
  test("an assignment failure still closes the handle and fails the join", async () => {
    const closes = [];
    const result = (await loadKernel(scripted({ AssignProcessToJobObject: () => 0, CloseHandle: (h) => (closes.push(h), 1) }))).assignSelf("n");
    expect(result).toEqual({ ok: false, error: 6 });
    expect(closes).toEqual([7]);
  });
  test("a job that cannot be opened fails the join", async () => {
    expect((await loadKernel(scripted({ OpenJobObjectW: () => 0 }))).assignSelf("n").ok).toBe(false);
  });
});
