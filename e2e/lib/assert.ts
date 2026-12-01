import { isDeepStrictEqual } from "node:util";

export class E2EAssertionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "E2EAssertionError";
  }
}

const fmt = (v: unknown): string => {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
};

export function assert(cond: unknown, message = "Assertion failed"): asserts cond {
  if (!cond) throw new E2EAssertionError(message);
}

export function assertEqual<T>(actual: T, expected: T, message?: string): void {
  if (!Object.is(actual, expected)) {
    throw new E2EAssertionError(
      `${message ? `${message}: ` : ""}expected ${fmt(expected)}, got ${fmt(actual)}`,
    );
  }
}

export function assertNotEqual<T>(actual: T, unexpected: T, message?: string): void {
  if (Object.is(actual, unexpected)) {
    throw new E2EAssertionError(
      `${message ? `${message}: ` : ""}did not expect ${fmt(unexpected)}`,
    );
  }
}

export function assertDeepEqual<T>(actual: T, expected: T, message?: string): void {
  if (!isDeepStrictEqual(actual, expected)) {
    throw new E2EAssertionError(
      `${message ? `${message}: ` : ""}expected deep equal ${fmt(expected)}, got ${fmt(actual)}`,
    );
  }
}

export function assertContains(haystack: string, needle: string, message?: string): void {
  if (!haystack.includes(needle)) {
    throw new E2EAssertionError(
      `${message ? `${message}: ` : ""}expected ${fmt(haystack)} to contain ${fmt(needle)}`,
    );
  }
}

export function assertNotContains(haystack: string, needle: string, message?: string): void {
  if (haystack.includes(needle)) {
    throw new E2EAssertionError(
      `${message ? `${message}: ` : ""}expected ${fmt(haystack)} NOT to contain ${fmt(needle)}`,
    );
  }
}

export function assertMatches(haystack: string, pattern: RegExp, message?: string): void {
  if (!pattern.test(haystack)) {
    throw new E2EAssertionError(
      `${message ? `${message}: ` : ""}expected ${fmt(haystack)} to match ${pattern.toString()}`,
    );
  }
}

export function assertNotMatches(haystack: string, pattern: RegExp, message?: string): void {
  if (pattern.test(haystack)) {
    throw new E2EAssertionError(
      `${message ? `${message}: ` : ""}expected ${fmt(haystack)} NOT to match ${pattern.toString()}`,
    );
  }
}

export function assertIncludesAll(haystack: string, needles: readonly string[], message?: string): void {
  const missing = needles.filter((n) => !haystack.includes(n));
  if (missing.length > 0) {
    throw new E2EAssertionError(
      `${message ? `${message}: ` : ""}missing expected substrings [${missing.map(fmt).join(", ")}] in ${fmt(haystack)}`,
    );
  }
}

export function assertDefined<T>(
  value: T | null | undefined,
  message = "Expected value to be defined",
): asserts value is T {
  if (value === undefined || value === null) {
    throw new E2EAssertionError(message);
  }
}

export function assertThrows(fn: () => unknown, pattern?: RegExp | string, message?: string): Error {
  try {
    fn();
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    if (typeof pattern === "string") {
      assertContains(error.message, pattern, message);
    } else if (pattern instanceof RegExp) {
      assertMatches(error.message, pattern, message);
    }
    return error;
  }
  throw new E2EAssertionError(`${message ? `${message}: ` : ""}expected function to throw`);
}

export async function assertRejects(
  fn: () => Promise<unknown>,
  pattern?: RegExp | string,
  message?: string,
): Promise<Error> {
  try {
    await fn();
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    if (typeof pattern === "string") {
      assertContains(error.message, pattern, message);
    } else if (pattern instanceof RegExp) {
      assertMatches(error.message, pattern, message);
    }
    return error;
  }
  throw new E2EAssertionError(`${message ? `${message}: ` : ""}expected promise to reject`);
}
