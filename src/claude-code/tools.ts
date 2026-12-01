// Claude Code tool shapes -> the Signal fields Reflex rules are written against (via src/hooks/tools.ts).
import { extractResultText, extractToolFields, normalizeToolName } from "../hooks/tools.ts";

export const toolName = (name: string): string => normalizeToolName("claude-code", name);

export function toolFields(name: string, input: unknown): { tool: string; command?: string; path?: string; content?: string } {
 return extractToolFields("claude-code", name, input);
}

export function resultText(name: string, response: unknown): { text: string; flowText: string } {
 return extractResultText("claude-code", name, response);
}
