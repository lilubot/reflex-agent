import { describe, expect, test } from "bun:test";
import { compileGlob, matchGlob } from "../../src/core/glob.ts";

describe("glob (path_glob:)", () => {
  test("matches single-segment *, multi-segment **, ?, and character classes", () => {
    const star = compileGlob("src/*.ts");
    const globstar = compileGlob("src/**/*.ts");
    const qmark = compileGlob("src/v?/app.ts");
    const cls = compileGlob("src/[ab]/*.ts");
    const negCls = compileGlob("src/[!a]/*.ts");
    if (
      typeof star === "string" ||
      typeof globstar === "string" ||
      typeof qmark === "string" ||
      typeof cls === "string" ||
      typeof negCls === "string"
    ) {
      throw new Error("unexpected compile failure");
    }

    expect(matchGlob(star, "src/index.ts")).toBe(true);
    expect(matchGlob(star, "src/nested/index.ts")).toBe(false);

    expect(matchGlob(globstar, "src/index.ts")).toBe(true);
    expect(matchGlob(globstar, "src/a/b/c/index.ts")).toBe(true);
    expect(matchGlob(globstar, "docs/index.ts")).toBe(false);

    expect(matchGlob(qmark, "src/v1/app.ts")).toBe(true);
    expect(matchGlob(qmark, "src/v10/app.ts")).toBe(false);

    expect(matchGlob(cls, "src/a/x.ts")).toBe(true);
    expect(matchGlob(cls, "src/c/x.ts")).toBe(false);
    expect(matchGlob(negCls, "src/b/x.ts")).toBe(true);
    expect(matchGlob(negCls, "src/a/x.ts")).toBe(false);
  });

  test("normalizes Windows backslashes, leading ./, redundant slashes, and ASCII case", () => {
    const g = compileGlob("**\\src\\**\\*.TS");
    if (typeof g === "string") throw new Error(g);

    expect(matchGlob(g, "C:\\Work\\Repo\\src\\core\\App.ts")).toBe(true);
    expect(matchGlob(g, "./src//core/app.ts")).toBe(true);
    expect(matchGlob(g, "src/core/app.js")).toBe(false);
    expect(matchGlob(g, "")).toBe(false);
  });

  test("rejects empty, >300 chars, control chars, ***, and unclosed [", () => {
    expect(typeof compileGlob("")).toBe("string");
    expect(typeof compileGlob("   ")).toBe("string");
    expect(typeof compileGlob("src/***/a.ts")).toBe("string");
    expect(typeof compileGlob("src/[unclosed")).toBe("string");
    expect(typeof compileGlob("src/a\nb.ts")).toBe("string");
    expect(typeof compileGlob("a".repeat(301))).toBe("string");
    expect(typeof compileGlob("a".repeat(300))).toBe("object");
  });

  test("matches worst-case deep patterns linearly without backtracking and enforces INPUT_CAP", () => {
    const g = compileGlob("**/a/*/b/**/c/*.ts");
    const srcGlob = compileGlob("src/*.ts");
    if (typeof g === "string" || typeof srcGlob === "string") throw new Error("unexpected");

    const deepMiss = "a/x/".repeat(4998) + "miss.js";
    const t0 = performance.now();
    expect(matchGlob(g, deepMiss)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(100);

    const deepHit = "a/x/".repeat(4997) + "b/c/ok.ts";
    expect(matchGlob(g, deepHit)).toBe(true);

    const overCap = "src/ok.ts/" + "a".repeat(20_000);
    expect(matchGlob(srcGlob, overCap)).toBe(false);
    expect(matchGlob(g, "a/x/".repeat(5001) + "c/ok.ts")).toBe(false);
  });

  test("normalizes internal . and .. segments", () => {
    const src = compileGlob("src/**");
    const secrets = compileGlob("secrets/**");
    const srcTs = compileGlob("src/*.ts");
    if (typeof src === "string" || typeof secrets === "string" || typeof srcTs === "string") {
      throw new Error("unexpected");
    }

    expect(matchGlob(src, "src/../secrets/key.pem")).toBe(false);
    expect(matchGlob(secrets, "src/../secrets/key.pem")).toBe(true);
    expect(matchGlob(srcTs, "src/./a.ts")).toBe(true);
  });

  test("clamps .. at Windows drive roots", () => {
    const winEtc = compileGlob("C:/etc/passwd");
    if (typeof winEtc === "string") throw new Error(winEtc);
    expect(matchGlob(winEtc, "C:\\..\\etc\\passwd")).toBe(true);
    expect(matchGlob(winEtc, "C:\\a\\..\\..\\etc\\passwd")).toBe(true);
  });

  test("handles mixed-case character-class ranges like [Z-a] and rejects empty []/[!]/[^]", () => {
    const mixed = compileGlob("src/[Z-a]/*.ts");
    if (typeof mixed === "string") throw new Error(mixed);
    expect(matchGlob(mixed, "src/Z/x.ts")).toBe(true);
    expect(matchGlob(mixed, "src/z/x.ts")).toBe(true);
    expect(matchGlob(mixed, "src/a/x.ts")).toBe(true);
    expect(matchGlob(mixed, "src/A/x.ts")).toBe(true);
    expect(matchGlob(mixed, "src/_/x.ts")).toBe(true);
    expect(matchGlob(mixed, "src/b/x.ts")).toBe(false);
    expect(matchGlob(mixed, "src/Y/x.ts")).toBe(false);

    expect(typeof compileGlob("src/[]/*.ts")).toBe("string");
    expect(typeof compileGlob("src/[!]/*.ts")).toBe("string");
    expect(typeof compileGlob("src/[^]/*.ts")).toBe("string");
  });
});
