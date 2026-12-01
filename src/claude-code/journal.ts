// Transitional Claude Code journal wrapper over host-neutral src/hooks/journal.ts.
import {
 appendJournal,
 journalPath as sharedJournalPath,
 readJournal,
 withLock,
 type Entry,
} from "../hooks/journal.ts";

export type { Entry };
export { appendJournal, readJournal, withLock };

/** Hook-session journal identity: the Claude Code session id, plus the subagent id for subagent hooks. */
export function journalPath(home: string, key: string): string {
 return sharedJournalPath(home, key, "claude-code");
}
