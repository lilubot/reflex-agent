import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { canonicalJSON, compileHosts, exportHosts } from "../src/core/hosts.ts";

const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== "--out" || !args[1]) throw new Error("usage: bun scripts/hosts.ts --out <path>");
const book = compileHosts(JSON.parse(readFileSync(new URL("../data/hosts.json", import.meta.url), "utf8")));
const out = resolve(args[1]);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, canonicalJSON(exportHosts(book)) + "\n", "utf8");
