// Restricted literal commands only: this is deliberately not a shell parser.
const WRAPPERS: Record<string, true> = { sh: true, bash: true, dash: true, zsh: true, ksh: true, fish: true, env: true, echo: true, printf: true, eval: true, exec: true, command: true, builtin: true, sudo: true, doas: true, nohup: true, time: true, nice: true, xargs: true, cmd: true, "cmd.exe": true, powershell: true, "powershell.exe": true, pwsh: true };

/** Recognize a complete direct invocation, retaining exact executable/path spelling. */
export function literalArgv(command: string): string[] | undefined {
 if (!command || command.length > 20_000 || /[\x00-\x08\x0a-\x1f\x7f$`\\;|&<>#*?~{}()[\]!]/.test(command)) return undefined;
 const argv: string[] = [];
 let i = 0;
 while (i < command.length) {
  if (command[i] === " " || command[i] === "\t") { i++; continue; }
  let word = "";
  while (i < command.length && command[i] !== " " && command[i] !== "\t") {
   const char = command[i++]!;
   if (char === "'" || char === '"') {
    const end = command.indexOf(char, i);
    if (end === -1) return undefined;
    const literal = command.slice(i, end);
    if (!/[ \t]/.test(literal) || /['"]/.test(literal)) return undefined;
    word += literal;
    i = end + 1;
   } else word += char;
  }
  if (!word || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) return undefined;
  argv.push(word);
 }
 // Wrapper names fold case (Windows resolves PowerShell/CMD.EXE regardless of spelling); prefix comparison stays exact.
 if (!argv.length || Object.hasOwn(WRAPPERS, argv[0]!.split("/").at(-1)!.toLowerCase())) return undefined;
 return argv;
}
