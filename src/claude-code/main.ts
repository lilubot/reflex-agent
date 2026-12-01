// Bundle entry for dist/reflex-cc.js (`pnpm build`): `node reflex-cc.js <command>`.
import { main } from "./cli.ts";

main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
