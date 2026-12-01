// Thin wrapper over src/compile/lint.ts preserving standalone script CLI.
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { generatedFiles, lintText, nodeVersion, tapLiterals, testPipelines } from "../src/compile/lint.ts";

export { generatedFiles, lintText, nodeVersion, tapLiterals, testPipelines };

if (import.meta.main) {
 const arg = process.argv[2];
 if (!arg) { console.error("usage: cc-skill-lint <dir>"); process.exit(64); }
 const root = resolve(arg);
 let bad = 0;
 for (const { file, skill } of generatedFiles(root)) {
  for (const p of lintText(readFileSync(file, "utf8"), readFileSync(skill, "utf8"))) {
   console.log(`${relative(root, file).replaceAll("\\", "/")}: ${p}`);
   bad++;
  }
 }
 console.log(bad ? `${bad} problem(s) on node ${nodeVersion()}` : `ok on node ${nodeVersion()}`);
 process.exit(bad ? 1 : 0);
}
