import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix, win32 } from "node:path";
import { parseStrictJSON } from "../../src/core/json.ts";
import { parsePackManifest } from "../../src/core/pack-manifest.ts";
import { parseProfiles } from "../../src/core/profile.ts";

const REPO = join(import.meta.dir, "..", "..");
const SCHEMAS_DIR = join(REPO, "schemas");
const PACKS_DIR = join(REPO, "packs");
const CONFORMANCE_DIR = join(REPO, "conformance");

type JsonSchema = Record<string, unknown>;

const ALLOWED_KEYWORDS = new Set([
  "$schema",
  "$id",
  "$comment",
  "$defs",
  "$ref",
  "title",
  "description",
  "default",
  "type",
  "const",
  "enum",
  "properties",
  "patternProperties",
  "additionalProperties",
  "propertyNames",
  "required",
  "items",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "multipleOf",
  "anyOf",
  "oneOf",
  "allOf",
  "not",
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === null || proto === Object.prototype;
}

function assertValidDraft202012Schema(rawText: string, expectedFile: string): JsonSchema {
  const root = parseStrictJSON(rawText);
  expect(isPlainObject(root)).toBe(true);
  const schema = root as JsonSchema;
  expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
  expect(typeof schema.$id).toBe("string");
  expect(schema.$id).toMatch(/^https:\/\/reflex\.dev\/schemas\/[a-z0-9-]+\.schema\.json$/);
  expect(schema.$id).toBe(`https://reflex.dev/schemas/${expectedFile}`);

  const defs = isPlainObject(schema.$defs) ? (schema.$defs as Record<string, unknown>) : {};

  const checkNode = (node: unknown, path: string): void => {
    expect(isPlainObject(node), `${path} must be object`).toBe(true);
    const obj = node as JsonSchema;
    for (const k of Object.keys(obj)) {
      expect(ALLOWED_KEYWORDS.has(k), `${path}: unsupported keyword "${k}"`).toBe(true);
    }
    if (typeof obj.$ref === "string") {
      const m = /^#\/\$defs\/([A-Za-z0-9_-]+)$/.exec(obj.$ref);
      expect(m !== null && Object.hasOwn(defs, m[1]!), `${path}: unresolved $ref "${obj.$ref}"`).toBe(true);
    }
    if (typeof obj.pattern === "string") {
      expect(() => new RegExp(obj.pattern as string, "u"), `${path}: invalid ECMA-262 u regex`).not.toThrow();
    }
    if (typeof obj.minLength === "number" && typeof obj.maxLength === "number") {
      expect(obj.minLength <= obj.maxLength, `${path}: minLength > maxLength`).toBe(true);
    }
    if (typeof obj.minItems === "number" && typeof obj.maxItems === "number") {
      expect(obj.minItems <= obj.maxItems, `${path}: minItems > maxItems`).toBe(true);
    }
    if (typeof obj.minimum === "number" && typeof obj.maximum === "number") {
      expect(obj.minimum <= obj.maximum, `${path}: minimum > maximum`).toBe(true);
    }
    if (isPlainObject(obj.properties)) {
      for (const [k, v] of Object.entries(obj.properties)) checkNode(v, `${path}.properties.${k}`);
    }
    if (isPlainObject(obj.patternProperties)) {
      for (const [pat, v] of Object.entries(obj.patternProperties)) {
        expect(() => new RegExp(pat, "u"), `${path}.patternProperties.${pat}: invalid regex`).not.toThrow();
        checkNode(v, `${path}.patternProperties[${pat}]`);
      }
    }
    if (isPlainObject(obj.additionalProperties)) {
      checkNode(obj.additionalProperties, `${path}.additionalProperties`);
    }
    if (obj.propertyNames !== undefined) checkNode(obj.propertyNames, `${path}.propertyNames`);
    if (obj.items !== undefined) checkNode(obj.items, `${path}.items`);
    if (obj.not !== undefined) checkNode(obj.not, `${path}.not`);
    for (const comb of ["anyOf", "oneOf", "allOf"] as const) {
      const arr = obj[comb];
      if (arr !== undefined) {
        expect(Array.isArray(arr) && arr.length > 0, `${path}.${comb} must be non-empty array`).toBe(true);
        for (let i = 0; i < (arr as unknown[]).length; i++) checkNode((arr as unknown[])[i], `${path}.${comb}[${i}]`);
      }
    }
  };

  checkNode(schema, expectedFile);
  for (const [defName, defVal] of Object.entries(defs)) {
    checkNode(defVal, `${expectedFile}.$defs.${defName}`);
  }
  return schema;
}

function jsonTypeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

function validateSchema(schema: JsonSchema, value: unknown, root: JsonSchema): boolean {
  if (typeof schema.$ref === "string") {
    const m = /^#\/\$defs\/([A-Za-z0-9_-]+)$/.exec(schema.$ref);
    if (!m) return false;
    const defs = root.$defs as Record<string, JsonSchema> | undefined;
    if (!defs || !Object.hasOwn(defs, m[1]!)) return false;
    if (!validateSchema(defs[m[1]!]!, value, root)) return false;
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string];
    const actual = jsonTypeOf(value);
    const matches = types.some((t) => t === actual || (t === "number" && actual === "integer"));
    if (!matches) return false;
  }

  if (Object.hasOwn(schema, "const")) {
    if (JSON.stringify(value) !== JSON.stringify(schema.const)) return false;
  }

  if (Array.isArray(schema.enum)) {
    const serialized = JSON.stringify(value);
    if (!schema.enum.some((item) => JSON.stringify(item) === serialized)) return false;
  }

  if (typeof value === "string") {
    const cpLen = [...value].length;
    if (typeof schema.minLength === "number" && cpLen < schema.minLength) return false;
    if (typeof schema.maxLength === "number" && cpLen > schema.maxLength) return false;
    if (typeof schema.pattern === "string") {
      if (!new RegExp(schema.pattern, "u").test(value)) return false;
    }
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) return false;
    if (typeof schema.minimum === "number" && value < schema.minimum) return false;
    if (typeof schema.maximum === "number" && value > schema.maximum) return false;
    if (typeof schema.multipleOf === "number" && value % schema.multipleOf !== 0) return false;
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) return false;
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return false;
    if (isPlainObject(schema.items)) {
      for (const item of value) {
        if (!validateSchema(schema.items as JsonSchema, item, root)) return false;
      }
    }
  }

  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required as string[]) {
        if (!Object.hasOwn(value, reqKey)) return false;
      }
    }
    if (isPlainObject(schema.propertyNames)) {
      for (const key of keys) {
        if (!validateSchema(schema.propertyNames as JsonSchema, key, root)) return false;
      }
    }
    const props = isPlainObject(schema.properties) ? (schema.properties as Record<string, JsonSchema>) : undefined;
    const patProps = isPlainObject(schema.patternProperties)
      ? Object.entries(schema.patternProperties as Record<string, JsonSchema>).map(
          ([pat, sub]) => [new RegExp(pat, "u"), sub] as const,
        )
      : [];

    for (const key of keys) {
      const val = value[key];
      let matched = false;
      if (props && Object.hasOwn(props, key)) {
        matched = true;
        if (!validateSchema(props[key]!, val, root)) return false;
      }
      for (const [re, sub] of patProps) {
        if (re.test(key)) {
          matched = true;
          if (!validateSchema(sub, val, root)) return false;
        }
      }
      if (!matched) {
        if (schema.additionalProperties === false) return false;
        if (isPlainObject(schema.additionalProperties)) {
          if (!validateSchema(schema.additionalProperties as JsonSchema, val, root)) return false;
        }
      }
    }
  }

  if (Array.isArray(schema.anyOf)) {
    if (!schema.anyOf.some((sub) => validateSchema(sub as JsonSchema, value, root))) return false;
  }
  if (Array.isArray(schema.oneOf)) {
    let passCount = 0;
    for (const sub of schema.oneOf) {
      if (validateSchema(sub as JsonSchema, value, root)) passCount++;
    }
    if (passCount !== 1) return false;
  }
  if (Array.isArray(schema.allOf)) {
    if (!schema.allOf.every((sub) => validateSchema(sub as JsonSchema, value, root))) return false;
  }
  if (isPlainObject(schema.not)) {
    if (validateSchema(schema.not as JsonSchema, value, root)) return false;
  }

  return true;
}

describe("Draft 2020-12 JSON schemas", () => {
  const packSchema = assertValidDraft202012Schema(
    readFileSync(join(SCHEMAS_DIR, "pack.schema.json"), "utf8"),
    "pack.schema.json",
  );
  const profilesSchema = assertValidDraft202012Schema(
    readFileSync(join(SCHEMAS_DIR, "profiles.schema.json"), "utf8"),
    "profiles.schema.json",
  );
  const evidenceSchema = assertValidDraft202012Schema(
    readFileSync(join(SCHEMAS_DIR, "evidence-v1.schema.json"), "utf8"),
    "evidence-v1.schema.json",
  );

  test("meta-validates all shipped schemas and validates conformance/evidence-v1.json", () => {
    const ev = parseStrictJSON(readFileSync(join(CONFORMANCE_DIR, "evidence-v1.json"), "utf8"));
    expect(validateSchema(evidenceSchema, ev, evidenceSchema)).toBe(true);
  });

  test("pack.schema.json validates all built-in packs/*/pack.json manifests", () => {
    const packDirs = readdirSync(PACKS_DIR, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    expect(packDirs.length).toBeGreaterThanOrEqual(12);
    for (const dir of packDirs) {
      const raw = readFileSync(join(PACKS_DIR, dir, "pack.json"), "utf8");
      const parsed = parseStrictJSON(raw);
      expect(validateSchema(packSchema, parsed, packSchema), `${dir}/pack.json schema`).toBe(true);
      const semantic = parsePackManifest(raw, `${dir}/pack.json`, dir);
      expect("message" in semantic, `${dir}/pack.json semantic`).toBe(false);
    }
  });

  test("pack.schema.json matches parsePackManifest across valid and invalid edge cases", () => {
    const validRawCases = [
      JSON.stringify({ name: "minimal", version: "0.2.0" }),
      JSON.stringify({
        name: "full-pack",
        version: "1.2.3-alpha.1+build.42",
        description: "Full manifest",
        reflexMin: "0.2.0",
        depends: [
          "dep-a",
          "dep-b@^0.2.0",
          "dep-c@~1.2.3",
          "dep-d@>=0.2.0 <0.3.0 || ^1.0.0",
          "dep-e@github:owner/repo@v1",
          "dep-f@file:///tmp/dep-f",
          "dep-g@https://example.com/g.tgz",
        ],
        pairsWithSkill: "reflex-behavior-studio",
        corpus: "./corpus.jsonl",
      }),
      JSON.stringify({ name: "dots", version: "0.0.1", corpus: "a..b/c.jsonl" }),
      JSON.stringify({ name: "hidden", version: "0.0.1", corpus: ".hidden/corpus.jsonl" }),
    ];

    for (const raw of validRawCases) {
      const doc = parseStrictJSON(raw);
      expect(validateSchema(packSchema, doc, packSchema), raw).toBe(true);
      expect("message" in parsePackManifest(raw, "pack.json"), raw).toBe(false);
    }

    const invalidRawCases = [
      "[]",
      "null",
      JSON.stringify({ name: "no-ver" }),
      JSON.stringify({ version: "0.2.0" }),
      JSON.stringify({ name: "../bad", version: "0.2.0" }),
      JSON.stringify({ name: "bad", version: "0.2.0", extra: true }),
      '{"name":"bad","version":"0.2.0","__proto__":{}}',
      '{"name":"bad","version":"0.2.0","constructor":{}}',
      '{"name":"bad","version":"0.2.0","prototype":{}}',
      JSON.stringify({ name: "bad", version: "0.2" }),
      JSON.stringify({ name: "bad", version: "v0.2.0" }),
      JSON.stringify({ name: "bad", version: "01.2.0" }),
      JSON.stringify({ name: "bad", version: "1.2.3-01" }),
      JSON.stringify({ name: "bad", version: "0.2.0", reflexMin: "01.0.0" }),
      JSON.stringify({ name: "bad", version: "0.2.0", description: "x".repeat(513) }),
      JSON.stringify({ name: "bad", version: "0.2.0", description: "bad\u0007desc" }),
      JSON.stringify({ name: "bad", version: "0.2.0", depends: Array.from({ length: 65 }, (_, i) => `p${i}`) }),
      JSON.stringify({ name: "bad", version: "0.2.0", depends: ["b@"] }),
      JSON.stringify({ name: "bad", version: "0.2.0", depends: ["b@https://"] }),
      JSON.stringify({ name: "bad", version: "0.2.0", depends: ["b@file:///"] }),
      JSON.stringify({ name: "bad", version: "0.2.0", depends: ["b@github:"] }),
      JSON.stringify({ name: "bad", version: "0.2.0", depends: ["../escape"] }),
      JSON.stringify({ name: "bad", version: "0.2.0", depends: ["other@not-a-range"] }),
      JSON.stringify({ name: "bad", version: "0.2.0", pairsWithSkill: "../bad" }),
      JSON.stringify({ name: "bad", version: "0.2.0", corpus: "/etc/passwd" }),
      JSON.stringify({ name: "bad", version: "0.2.0", corpus: "C:\\foo.jsonl" }),
      JSON.stringify({ name: "bad", version: "0.2.0", corpus: "../escape.jsonl" }),
      JSON.stringify({ name: "bad", version: "0.2.0", corpus: "a/../b.jsonl" }),
    ];

    for (const raw of invalidRawCases) {
      const doc = parseStrictJSON(raw);
      expect(validateSchema(packSchema, doc, packSchema), raw).toBe(false);
      expect("message" in parsePackManifest(raw, "pack.json"), raw).toBe(true);
    }
  });

  test("pack.schema.json replays conformance/pack-manifests.jsonl manifest-parse rows", () => {
    const rows = readFileSync(join(CONFORMANCE_DIR, "pack-manifests.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as { id: string; kind: string; expectedDirName?: string; content?: string; expect: { ok: boolean } });

    for (const row of rows) {
      if (row.kind !== "manifest-parse" || !row.content) continue;
      if (row.id === "pm-parse-corrupt-json" || row.id === "pm-parse-duplicate-key" || row.id === "pm-parse-dir-mismatch") {
        continue;
      }
      const doc = parseStrictJSON(row.content.replace(/^\uFEFF/, ""));
      expect(validateSchema(packSchema, doc, packSchema), row.id).toBe(row.expect.ok);
    }
  });

  test("profiles.schema.json matches parseProfiles across valid and invalid edge cases", () => {
    const validCases: Array<{ raw: string; platform: "posix" | "win32" }> = [
      { raw: JSON.stringify({ kinds: {} }), platform: "posix" },
      { raw: JSON.stringify({ kinds: { custom: {} } }), platform: "posix" },
      {
        raw: JSON.stringify({
          kinds: {
            researcher: { write: "none", packs: ["git-safety"], flows: ["pack/citation-check"] },
            coder: { write: ["~/proj/src", "/var/work/"], packs: ["tdd-rail", "tdd-rail"], flows: [] },
            deployer: { packs: [], flows: ["project/deploy", "user/check"] },
          },
        }),
        platform: "posix",
      },
      {
        raw: JSON.stringify({
          kinds: {
            win: { write: ["~/src", "D:\\Repo\\Src\\", "\\\\server\\share\\dir"] },
          },
        }),
        platform: "win32",
      },
    ];

    for (const { raw, platform } of validCases) {
      const doc = parseStrictJSON(raw);
      expect(validateSchema(profilesSchema, doc, profilesSchema), raw).toBe(true);
      const parsed = parseProfiles(raw, "profiles.json", platform === "win32" ? "C:\\home" : "/home/u", platform === "win32" ? win32 : posix);
      expect("message" in parsed, raw).toBe(false);
    }

    const invalidCases: Array<{ raw: string; platform: "posix" | "win32" }> = [
      { raw: "[]", platform: "posix" },
      { raw: "null", platform: "posix" },
      { raw: JSON.stringify({}), platform: "posix" },
      { raw: JSON.stringify({ extra: true, kinds: {} }), platform: "posix" },
      { raw: JSON.stringify({ kinds: [] }), platform: "posix" },
      { raw: JSON.stringify({ kinds: { "bad/role": {} } }), platform: "posix" },
      { raw: '{"kinds":{"__proto__":{}}}', platform: "posix" },
      { raw: '{"kinds":{"constructor":{}}}', platform: "posix" },
      { raw: '{"kinds":{"prototype":{}}}', platform: "posix" },
      { raw: JSON.stringify({ kinds: { coder: { unknownKey: 1 } } }), platform: "posix" },
      { raw: '{"kinds":{"coder":{"__proto__":[]}}}', platform: "posix" },
      { raw: JSON.stringify({ kinds: { coder: { write: ["/"] } } }), platform: "posix" },
      { raw: JSON.stringify({ kinds: { coder: { write: ["relative/dir"] } } }), platform: "posix" },
      { raw: JSON.stringify({ kinds: { coder: { write: [] } } }), platform: "posix" },
      { raw: JSON.stringify({ kinds: { coder: { write: Array.from({ length: 9 }, (_, i) => `/d/${i}`) } } }), platform: "posix" },
      { raw: JSON.stringify({ kinds: { coder: { write: 123 } } }), platform: "posix" },
      { raw: JSON.stringify({ kinds: { coder: { write: ["C:\\"] } } }), platform: "win32" },
      { raw: JSON.stringify({ kinds: { coder: { write: ["\\\\?\\C:\\repo"] } } }), platform: "win32" },
      { raw: JSON.stringify({ kinds: { coder: { packs: ["bad/pack"] } } }), platform: "posix" },
      { raw: JSON.stringify({ kinds: { coder: { packs: Array.from({ length: 65 }, (_, i) => `p${i}`) } } }), platform: "posix" },
      { raw: JSON.stringify({ kinds: { coder: { flows: ["badflow"] } } }), platform: "posix" },
      { raw: JSON.stringify({ kinds: { coder: { flows: ["pack/a#step"] } } }), platform: "posix" },
      { raw: JSON.stringify({ kinds: { coder: { flows: Array.from({ length: 65 }, (_, i) => `pack/f${i}`) } } }), platform: "posix" },
    ];

    for (const { raw, platform } of invalidCases) {
      const doc = parseStrictJSON(raw);
      expect(validateSchema(profilesSchema, doc, profilesSchema), raw).toBe(false);
      const parsed = parseProfiles(raw, "profiles.json", platform === "win32" ? "C:\\home" : "/home/u", platform === "win32" ? win32 : posix);
      expect("message" in parsed, raw).toBe(true);
    }
  });

  test("profiles.schema.json replays conformance/kinds-and-params.jsonl profile rows", () => {
    const rows = readFileSync(join(CONFORMANCE_DIR, "kinds-and-params.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map(
        (l) =>
          JSON.parse(l) as {
            id: string;
            kind: string;
            files?: Record<string, string>;
            expect?: { errors?: number };
          },
      );

    let profileCount = 0;
    for (const row of rows) {
      if (row.kind !== "profile" || !row.files) continue;
      for (const [relPath, rawContent] of Object.entries(row.files)) {
        if (!relPath.endsWith("profiles.json")) continue;
        profileCount++;
        const content = rawContent.replaceAll("<repo>", "/repo").replaceAll("<userHome>", "/home/u");
        let doc: unknown;
        try {
          doc = parseStrictJSON(content.replace(/^\uFEFF/, ""));
        } catch {
          continue; // malformed JSON caught before schema level
        }
        const parsed = parseProfiles(content, relPath, "/home/u", posix);
        const semanticOk = !("message" in parsed);
        expect(validateSchema(profilesSchema, doc, profilesSchema), `${row.id}:${relPath}`).toBe(semanticOk);
        expect(semanticOk, `${row.id}:${relPath}`).toBe((row.expect?.errors ?? 0) === 0);
      }
    }
    expect(profileCount).toBeGreaterThan(0);
  });
});
