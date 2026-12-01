import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exportHome } from "../src/loop/evidence";
import { canonicalEvidence } from "../src/loop/evidence-schema";

try {
 const args=process.argv.slice(2);
 const options=new Map<string,string>();
 for(let i=0;i<args.length;i+=2) {
  const key=args[i]!;const value=args[i+1];
  if(!["--home","--day","--out","--out-dir"].includes(key)||!value||value.startsWith("--")||options.has(key))throw new Error("usage: bun scripts/export-evidence.ts --home <dir> --day YYYY-MM-DD (--out <file> | --out-dir <dir>)");
  options.set(key,value);
 }
 const home=options.get("--home"),day=options.get("--day"),out=options.get("--out"),dir=options.get("--out-dir");
 if(!home||!day||Boolean(out)===Boolean(dir))throw new Error("require --home, --day and exactly one of --out/--out-dir");
 const envelopes=exportHome(home,day);
 if(out) {
  if(envelopes.length!==1)throw new Error("--out requires exactly one envelope; use --out-dir for multiple or empty groups");
  writeFileSync(out,canonicalEvidence(envelopes[0]!)+"\n",{mode:0o600});
 } else {
  mkdirSync(dir!,{recursive:true,mode:0o700});
  for(const e of envelopes)writeFileSync(join(dir!,`${e.host}-${e.runtime}-${e.project_key_hash}-${day}.json`),canonicalEvidence(e)+"\n",{mode:0o600});
 }
} catch(error) {
 console.error(`evidence export refused: ${error instanceof Error?error.message:"invalid input"}`);
 process.exitCode=1;
}
