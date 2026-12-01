/** JSON.parse alone silently accepts duplicate object keys, including escaped spellings. */
export function parseStrictJSON(text: string): unknown {
 let at = 0;
 const space = () => { while (/[ \t\n\r]/.test(text[at] ?? "") && at < text.length) at++; };
 const string = (): string => {
  const start = at++;
  while (at < text.length) {
   const c = text[at++]!;
   if (c === "\\") { at++; continue; }
   if (c === '"') return JSON.parse(text.slice(start, at)) as string;
  }
  throw new Error("unterminated JSON string");
 };
 const value = (depth: number): unknown => {
  if (depth > 64) throw new Error("JSON nesting exceeds limit");
  space();
  if (text[at] === '"') return string();
  if (text[at] === "{") {
   at++; space();
   const result: Record<string, unknown> = Object.create(null);
   if (text[at] === "}") { at++; return result; }
   for (;;) {
    if (text[at] !== '"') throw new Error("object key required");
    const key = string(); space();
    if (Object.hasOwn(result, key)) throw new Error("duplicate JSON key");
    if (text[at++] !== ":") throw new Error("colon required");
    result[key] = value(depth + 1); space();
    const next = text[at++];
    if (next === "}") return result;
    if (next !== ",") throw new Error("object separator required");
    space();
   }
  }
  if (text[at] === "[") {
   at++; space();
   const result: unknown[] = [];
   if (text[at] === "]") { at++; return result; }
   for (;;) {
    result.push(value(depth + 1)); space();
    const next = text[at++];
    if (next === "]") return result;
    if (next !== ",") throw new Error("array separator required");
   }
  }
  const token = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(at));
  if (!token) throw new Error("JSON value required");
  at += token[0].length;
  return JSON.parse(token[0]);
 };
 const result = value(0); space();
 if (at !== text.length) throw new Error("trailing JSON data");
 return result;
}
