import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { runProcess } from "../../scripts/smoke-process.mjs";

const root = mkdtempSync(join(tmpdir(), "smoke-process-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("a timeout stops descendants holding the captured output pipes", async () => {
  const descendant = `
    process.stdout.write("descendant-ready\\n");
    setTimeout(() => process.stdout.write("descendant-survived\\n"), 6000);
  `;
  const parent = `
    const { spawn } = require("node:child_process");
    spawn(process.execPath, ["-e", ${JSON.stringify(descendant)}], { stdio: "inherit" });
    setInterval(() => {}, 1000);
  `;
  const result = await runProcess(process.execPath, ["-e", parent], { timeoutMs: 3000 });
  expect(result.timedOut).toBe(true);
  expect(result.stdout).toContain("descendant-ready");
  expect(result.stdout).not.toContain("descendant-survived");
}, 12000);

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const reap = (pid) => {
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", timeout: 5000 });
  else {
    try {
      process.kill(pid, "SIGKILL");
    } catch { }
  }
};
const waitDead = (pid, ms) => {
  const deadline = Date.now() + ms;
  while (alive(pid) && Date.now() < deadline) Bun.sleepSync(100);
  return !alive(pid);
};

// Contract under test: the result carries `cleanupVerified`, true only when every owned process is
// confirmed gone. A direct child that exits while a grandchild keeps the captured pipes open must not leave
// the orphan running: Windows settles the Job Object at the direct child's exit (the orphan is terminated
// and the job observed empty before the result); POSIX kills the surviving process group on the timeout.
test("a direct child that exits while a grandchild survives is found, killed, and only then reported as verified cleanup", async () => {
  const grandchild = `
    process.stdout.write("gc:" + process.pid + "\\n");
    setTimeout(() => process.exit(0), 30000);
  `;
  const parent = `
    const { spawn } = require("node:child_process");
    // Bun on Windows ties a non-detached child to its parent's lifetime (the grandchild would die with
    // the parent and the case would never arise); detaching makes it a true orphan. POSIX orphans survive anyway.
    spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "inherit", detached: process.platform === "win32" });
    setTimeout(() => process.exit(0), 1000);
  `;
  let pid = 0;
  try {
    const result = await runProcess(process.execPath, ["-e", parent], { timeoutMs: 3000 });
    pid = Number(/gc:(\d+)/.exec(result.stdout)?.[1] ?? 0);
    if (!pid) throw new Error(`grandchild never started: ${JSON.stringify(result)}`);
    // Windows: the job is settled when the direct child exits, so the orphan never outlives the result and the
    // run ends on its own (code 0) instead of waiting for the orphan's pipes; POSIX settles the owned group
    // either way — through the timeout kill or at the natural-exit settlement — so the endpoint is not asserted.
    if (process.platform === "win32") expect(result.code).toBe(0);
    // let a just-signalled grandchild finish dying before reading its liveness
    const dead = waitDead(pid, 3000);
    expect(dead).toBe(true); // the orphan is found and killed within the runner's bound
    expect(result.cleanupVerified).toBe(true);
  } finally {
    if (pid) {
      reap(pid);
      waitDead(pid, 5000);
    }
  }
}, 30000);

// Absolute bound: a wedged `powershell.exe` / `taskkill` on PATH (fakes that never return) must neither stretch the
// call past timeoutMs + the 8 s kill/verify/drain allowance (+3 s scheduling slack) nor be needed by it: containment
// is a Job Object, not a helper process. POSIX signals cannot block.
test.skipIf(process.platform !== "win32")("a hung tree-kill helper cannot stretch the call past timeout plus one bounded drain", async () => {
  const dir = join(root, "fake-bin");
  mkdirSync(dir, { recursive: true });
  const js = join(dir, "hang-stub.js");
  writeFileSync(js, "setTimeout(() => {}, 30000);");
  const built = spawnSync(process.execPath, ["build", "--compile", js, "--outfile", join(dir, "powershell.exe")], { encoding: "utf8", timeout: 60000 });
  if (built.status !== 0 || !existsSync(join(dir, "powershell.exe"))) throw new Error(`could not compile the fake helper: ${built.stdout}${built.stderr}`);
  copyFileSync(join(dir, "powershell.exe"), join(dir, "taskkill.exe"));
  const target = `process.stdout.write("pid:" + process.pid + "\\n"); setTimeout(() => process.exit(0), 40000);`;
  const realPath = process.env.PATH;
  const timeoutMs = 2000;
  let pid = 0;
  let elapsed = 0;
  try {
    process.env.PATH = `${dir}${delimiter}${realPath}`;
    const started = Date.now();
    const result = await runProcess(process.execPath, ["-e", target], { timeoutMs });
    elapsed = Date.now() - started;
    pid = Number(/pid:(\d+)/.exec(result.stdout)?.[1] ?? 0);
    expect(result.timedOut).toBe(true);
  } finally {
    process.env.PATH = realPath; // restore first: the reaping below must use the real helpers
    if (pid) {
      reap(pid);
      waitDead(pid, 5000);
    }
  }
  expect(elapsed).toBeLessThanOrEqual(timeoutMs + 8000 + 3000);
}, 60000);

// The process-table helper's latency is NOT bounded by this runner: on a loaded workstation one
// `powershell Get-CimInstance Win32_Process` snapshot was measured at 3-6 s (a bare `powershell -Command 1`
// 0.5-2 s, `taskkill` of a nonexistent pid 2-4 s, `tasklist` 4-8 s), while an in-process native
// enumeration takes tens of ms. A kill that must wait for such a helper reaches a descendant only after
// the helper returns, so a descendant that outlives the timeout by a few seconds survives, and verification
// (two snapshots) cannot finish inside the allowance. These tests put a controlled 4 s of latency in front of
// the PowerShell helper (a stub resolved from PATH that waits, then runs the real PowerShell) and require the
// runner to still stop descendants promptly and verify the cleanup: it must not depend on that helper.
// Regression for bugKey windows-helper-latency-exhausts-process-cleanup.
const SLOW_HELPER_MS = 4000;
const slowHelperDir = () => {
  const dir = join(root, "slow-helper");
  if (existsSync(join(dir, "powershell.exe"))) return dir;
  mkdirSync(dir, { recursive: true });
  const js = join(dir, "slow-helper.js");
  writeFileSync(
    js,
    `const { spawn } = require("node:child_process");
          setTimeout(() => {
              const real = (process.env.SystemRoot ?? "C:\\\\Windows") + "\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe";
              const child = spawn(real, process.argv.slice(2), { stdio: ["ignore", "inherit", "ignore"] });
              child.on("close", (code) => process.exit(code ?? 1));
          }, ${SLOW_HELPER_MS});`,
  );
  const built = spawnSync(process.execPath, ["build", "--compile", js, "--outfile", join(dir, "powershell.exe")], { encoding: "utf8", timeout: 60000 });
  if (built.status !== 0 || !existsSync(join(dir, "powershell.exe"))) throw new Error(`could not compile the slow helper: ${built.stdout}${built.stderr}`);
  return dir;
};
const withSlowHelper = async (body) => {
  const dir = slowHelperDir();
  const realPath = process.env.PATH;
  try {
    process.env.PATH = `${dir}${delimiter}${realPath}`;
    return await body();
  } finally {
    process.env.PATH = realPath;
  }
};

test.skipIf(process.platform !== "win32")("a slow process-table helper does not let a descendant outlive the timeout", async () => {
  const descendant = `
        process.stdout.write("descendant-ready\\n");
        setTimeout(() => process.stdout.write("descendant-survived\\n"), 6000);
    `;
  const parent = `
        const { spawn } = require("node:child_process");
        spawn(process.execPath, ["-e", ${JSON.stringify(descendant)}], { stdio: "inherit" });
        setInterval(() => {}, 1000);
    `;
  const result = await withSlowHelper(() => runProcess(process.execPath, ["-e", parent], { timeoutMs: 3000 }));
  expect(result.timedOut).toBe(true);
  expect(result.stdout).toContain("descendant-ready");
  expect(result.stdout).not.toContain("descendant-survived");
  expect(result.cleanupVerified).toBe(true);
}, 30000);

test.skipIf(process.platform !== "win32")("a slow process-table helper does not prevent verified cleanup of an orphaned grandchild", async () => {
  const grandchild = `
        process.stdout.write("gc:" + process.pid + "\\n");
        setTimeout(() => process.exit(0), 30000);
    `;
  const parent = `
        const { spawn } = require("node:child_process");
        spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "inherit", detached: true });
        setTimeout(() => process.exit(0), 1000);
    `;
  let pid = 0;
  try {
    const result = await withSlowHelper(() => runProcess(process.execPath, ["-e", parent], { timeoutMs: 3000 }));
    pid = Number(/gc:(\d+)/.exec(result.stdout)?.[1] ?? 0);
    if (!pid) throw new Error(`grandchild never started: ${JSON.stringify(result)}`);
    // Windows: the job is settled when the direct child exits, so the orphan never outlives the result and the
    // run ends on its own (code 0) instead of waiting for the orphan's pipes; POSIX still ends by the timeout.
    expect(result.timedOut).toBe(process.platform !== "win32");
    if (process.platform === "win32") expect(result.code).toBe(0);
    expect(waitDead(pid, 3000)).toBe(true);
    expect(result.cleanupVerified).toBe(true);
  } finally {
    if (pid) {
      reap(pid);
      waitDead(pid, 5000);
    }
  }
}, 40000);

// Late descendants of an intermediate. R -> A -> B_k: A keeps spawning detached long-lived B_k, so some B_k is
// created just before A is killed. Every B_k is a member of the job from birth, so the runner must kill them
// all, or, failing that, never claim verified cleanup beside a live B_k. POSIX detached (setsid) grandchildren
// leave the owned process group by design, so this is a Windows containment contract.
test.skipIf(process.platform !== "win32")("a descendant spawned by a known intermediate before it is killed is killed too, or cleanup is not reported verified", async () => {
  const dir = mkdtempSync(join(root, "late-"));
  const intermediate = `
    const { spawn } = require("node:child_process");
    const fs = require("node:fs");
    const path = require("node:path");
    let n = 0;
    const timer = setInterval(() => {
      const b = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { detached: true, stdio: "ignore" });
      fs.writeFileSync(path.join(${JSON.stringify(dir)}, "b." + b.pid), "");
      if (++n >= 16) clearInterval(timer);
    }, 300);
    setTimeout(() => process.exit(0), 20000);
  `;
  const root_ = `
    const { spawn } = require("node:child_process");
    spawn(process.execPath, ["-e", ${JSON.stringify(intermediate)}], { stdio: "inherit" });
    setInterval(() => {}, 1000);
  `;
  const recorded = () => readdirSync(dir).map((f) => Number(f.split(".")[1]));
  const killNative = (pid) => {
    try {
      process.kill(pid, "SIGKILL");
    } catch { }
  };
  try {
    const result = await runProcess(process.execPath, ["-e", root_], { timeoutMs: 3000 });
    const bs = recorded();
    if (bs.length === 0) throw new Error(`intermediate never spawned a descendant: ${JSON.stringify(result)}`);
    expect(result.timedOut).toBe(true);
    const survivors = bs.filter((pid) => !waitDead(pid, 1500));
    // sound outcomes: every descendant dead, or an honest "not verified"; never verified beside a live one
    if (survivors.length > 0) expect(result.cleanupVerified).toBe(false);
  } finally {
    for (const pid of recorded()) killNative(pid);
  }
}, 60000);

// POSIX: the runner owns the child's whole process group (detached leader). A leader that ends ON ITS OWN —
// pipes closed, no runner kill — can still leave a same-group descendant alive, so a natural exit is not
// evidence of cleanup: either the runner settles the group before reporting (kills the survivor) or it must
// report `cleanupVerified: false`. Never `true` beside a live descendant.
test.skipIf(process.platform === "win32")("POSIX natural leader exit cannot report verified cleanup beside a live same-group descendant", async () => {
  const dir = mkdtempSync(join(root, "natural-"));
  const grandchild = "setTimeout(() => {}, 30000);";
  const parent = `
    const { spawn } = require("node:child_process");
    const fs = require("node:fs");
    const path = require("node:path");
    // same process group (not detached) and pipes NOT inherited: the leader exits on its own while the
    // grandchild keeps the owned group alive
    const gc = spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "ignore" });
    fs.writeFileSync(path.join(${JSON.stringify(dir)}, "gc." + gc.pid), "");
    process.exit(0);
  `;
  const recorded = () => readdirSync(dir).map((f) => Number(f.split(".")[1]));
  try {
    const result = await runProcess(process.execPath, ["-e", parent], { timeoutMs: 10_000 });
    expect(result.timedOut).toBe(false); // the leader ended on its own
    expect(result.code).toBe(0);
    const pids = recorded();
    if (pids.length === 0) throw new Error(`grandchild never started: ${JSON.stringify(result)}`);
    const survivors = pids.filter((pid) => !waitDead(pid, 8_000));
    if (survivors.length > 0) expect(result.cleanupVerified).toBe(false);
  } finally {
    for (const pid of recorded()) reap(pid);
    for (const pid of recorded()) waitDead(pid, 5_000);
  }
}, 60_000);
