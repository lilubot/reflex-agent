# Reflex registry: sharing tested reflex packs

Status: design, not approved for build. Baseline: `reflex` main `e066448`.
Depends on: `2026-10-16-reflex-workflows-design.md` §10 (sequence corpus format) and, for packs containing flows, `2026-10-16-reflex-flows-design.md` §5–§7. Build order: workflows P1 and the corpus format first, then this; flow packs need flows F1.

## 1. Intent

People are already writing and mining reflexes. Users need a place where they can submit and install them: a registry, eventually a website, that sits beside skill marketplaces as their complement.

Why it complements skills: a skill is advice the agent reads once and then has to remember. A reflex is enforcement at the exact moment it matters. Example from the session that produced this design: an injected governed skill's core rule was "never claim done without a passed receipt", a page of prose the model may or may not follow. As a reflex it is one `on: stop` rule that fires only when the agent claims "done" and no receipt exists. So the natural pairing is **skills that ship with reflexes**: the skill explains why, the reflexes enforce the steps that must not be skipped.

The registry's value is trust. Anyone can paste markdown into a gist. The registry publishes **reflexes with evidence**: test cases that prove they fire where intended and nowhere else, and, over time, outcome data showing they help.

## 2. Goals

1. Anyone can submit a pack. Every submission carries test cases and is checked offline, at no model cost, before it is listed.
2. Installing a pack is one command and is safe by default: nothing a stranger wrote acts on the user's agent until local evidence and the user's review say so.
3. Each listing shows measured precision/recall from its test cases and, where users opt in, outcome evidence (fires, treated vs control recovery).
4. Packs can declare the skill they pair with.
5. Learned reflexes can be exported for submission without leaking paths, project names or secrets.

## 3. Non-goals

- A hosted backend, accounts or upload API in the first two phases. GitHub pull requests are the submission path.
- Installing skills. A pack can name its paired skill; installing it stays with the skill host.
- Auto-update. Updates are explicit and re-enter review (§6).
- Ranking by popularity alone.

## 4. Anti-goals

- **A prompt-injection supply chain.** Reflex bodies are text delivered into the agent's context. A `block` on `on: stop` is effectively a new user prompt, and a malicious one could tell the agent to exfiltrate files or run commands. A registry that installs straight into the auto-trusted `packs/` directory as active rules would be exactly this.
- **Leaking private data** through exported learned rules.
- **Listing rules that misfire.** The lab's env/typo cross-match (59% active precision in the PR15 retest) is the failure a listing must catch before anyone installs.

## 5. Phases

| Phase | Content |
|---|---|
| R1 | Registry repository + offline CI + `/reflex install` / `/reflex uninstall` + install-to-shadow trust path |
| R2 | Opt-in evidence export (`/reflex stats --export`) and per-pack evidence files in the registry |
| R3 | Static website generated from the registry repository (GitHub Pages): browse, search, per-pack page, leaderboard by measured outcome |

R1 alone delivers the core value. R3 waits until there are enough submissions to browse.

## 6. R1 design

### 6.1 Repository layout

Registry repo: `reflex-registry` (working name).

```
packs/<name>/
  pack.json        # manifest
  *.md             # reflex files and flow files (flows design §5), unchanged formats
  corpus.jsonl     # test cases (sequence corpus format, workflows design §10)
  README.md        # what it does, honest limits, residual risks
```

`pack.json` (all fields required unless marked):

```json
{
  "name": "recoverable",
  "version": "1.2.0",
  "description": "",
  "author": "github-handle",
  "license": "MIT",
  "reflexMin": "<reflex commit sha>",
  "pairsWithSkill": "optional skill name",
  "files": { "guard-reset-hard.md": "<sha256>" },
  "digest": "<pack status digest, SPEC §7>"
}
```

`digest` uses the same algorithm as the pack status digest (sha256 over sorted `<filename> <raw-sha256>` lines) over the **registry** bytes. It is the listing identity. After install the local bytes differ (§6.3 rewrites `state:`; a runtime promote adds a `lifecycle:` line), so `/reflex status` shows a different local digest. `/reflex status` shows both, mapped through `registry.json`.

`reflexMin` is a commit sha, because `reflex` publishes no releases or tags yet (`package.json` is private `0.1.0`). My call: switch to semver tags when releases exist.

### 6.2 Submission checks (CI, no model)

A pull request is mergeable only when all pass:

1. Every file parses with the Reflex loader built from the `reflexMin` commit and from current main. No `ReflexError`.
2. `files` hashes and `digest` match the bytes.
3. **Corpus replay:** every row (sequence corpus format, workflows design §10, including its `project` fixture so `has:`/`remote~` gates load as in production) is replayed through the adapter with the fake host (`test/omp/fake-host.ts`), not bare `evaluate`, so `once`, budget and chain state apply as the host applies them. Required: each rule has at least 3 positive rows and 3 negative rows, including one quoted-trap negative. For `prompt`/`tool`/`result` rules the quoted trap is successful output or input quoting the rule's trigger text. For `on: stop` rules it is a stop whose `text` quotes the trigger while the rule's condition is otherwise false. Precision and recall per rule are written to the PR as a table. Merge threshold: 100% on the submitted corpus (it's the author's own corpus; the bar is that it is honest, not that it is hard).
4. **Body lint** (flags for human review, not automatic rejection): URLs, shell commands containing network tools (`curl`, `wget`, `Invoke-WebRequest`, `scp`), paths outside the repo, requests to read credentials or environment variables, `on: stop` + `do: block` bodies longer than 600 characters.
5. **Mandatory human review** for any rule that is `do: block` on `on: stop`, any rule flagged by lint, and every flow (a flow blocks stops and out-of-turn actions). Two reviewers for `on: stop` blocks and flows (my call).
6. Pack entry count and byte size well under the home-domain loader caps (SPEC §7: at most 1,024 directory entries and 4 MiB of rule bytes per reload for the whole home domain, user files and every pack together). CI fails a pack over 64 entries or 256 KiB (my call), so ten installed packs still leave the owner's own rules room.
7. **Flow check:** every flow passes `pnpm flow:check` with zero errors (flows design §7). The check report (state space, reachable states, per-step counts) is written to the PR and shown on the listing. Each flow's corpus has at least one row ending at each terminal step and one row with a refused stop (my call).

### 6.3 Install path and trust

`/reflex install <name>[@version]`:

1. Fetches the pack at a pinned commit of the registry repository (no branch-following).
2. Verifies `files` hashes and `digest`.
3. Writes the files into `<home>/packs/<name>/`, **rewriting `state:` to `shadow`** on every rule and flow. The local hash therefore differs from the registry hash; both are recorded.
4. Records `{name, version, registryCommit, registryDigest, localDigest, installedAt}` in `<home>/registry.json`.

Contract changes this needs (decided shape, details to the builder):
- **Identity.** `registry.json` records, per file, the registry hash and **every hash Reflex itself has written** for it (install rewrite, promote/demote with their `lifecycle:` line, update). A file whose current hash is not in that set has been edited by the user.
- **Promotion.** `/reflex review` judges **registry-origin pack rules** (today `review` does not judge pack rules, SPEC §10, because one project's log is the wrong scope for a rule that acts everywhere). Evidence comes from a scan across every project log under `<home>`, the same scan `/reflex global` uses (SPEC §10.4). Review offers promotion once the rule has shadow fires in at least `promoteAfter` distinct sessions, shows the fire snippets, and promotes only on the user's explicit selection, never by autonomy. Promotion rewrites `state:` only, under the exact-bytes rule (SPEC §8.1).
- Install never overwrites an existing `packs/<name>/` that isn't registry-owned (exclusive create, like learned files).
- `/reflex update <name>` compares old and new **registry** hashes per file. Changed files are shown as a diff and installed in shadow. Unchanged files are left on disk untouched, whatever their local state. Files the user edited are reported and never overwritten.
- `/reflex uninstall <name>` removes only files whose current hash is in their Reflex-written set. Edited files are reported and left.

### 6.4 Exporting learned rules

`/reflex export <rule-id>…` produces a submission-ready pack directory:
- Strips the learned provenance footer's `project=`, `lane=` and `sig=` values (keeps `learned`, date, tool).
- Rejects bodies or matchers containing absolute paths, home paths, hostnames, emails, or secret-shaped strings (the existing fix-quality filter in SPEC §10.1 plus a secret scanner). Rejects are listed; nothing is silently edited.
- Writes `corpus.jsonl` from that rule's own fire history in the local log: positives from delivered or shadow fires, negatives from same-event rows that did not fire. **Every row is shown to the user for redaction before it is written.** Log text is raw tool output and can contain anything.

## 7. R2: evidence export

`/reflex stats --export` writes one JSON file per installed registry pack, only after explicit opt-in per pack:

```json
{ "pack": "recoverable", "version": "1.2.0", "localDigest": "", "rules": [
  { "file": "guard-reset-hard.md", "registryHash": "", "sessions": 0, "fires": 0, "delivered": 0,
    "treated": {"n": 0, "recovered": 0}, "control": {"n": 0, "recovered": 0} } ] }
```

Counts only, keyed by **registry hash** (local hashes differ per install, §6.1), mapped through `registry.json`. No text, commands, paths, project keys or session ids. Submitted by pull request to `evidence/<pack>/<anonymous-id>.json`. My call: the anonymous id is a random per-install UUID stored in `registry.json`, so one install's repeated exports replace each other instead of inflating counts.

What can be filled today and what needs contract changes:
- `sessions`, `fires`, `delivered` and ask overrides exist for every rule in the log now.
- `treated`/`control` come from outcome scoring (SPEC §10.2), which today holds out only learned project injects and does not score `stop` fires. R2 therefore extends holdout to **registry-origin pack injects on `tool`/`result`** (same hashing, same `holdout` clamp). Guards (`block`/`ask`) export counts only: withholding a guard to measure it would remove protection. `on: stop` rules get outcome arms only after workflows P3 adds stop scoring. Rows that cannot be scored carry `treated: null, control: null`, never zeros.

Ceiling: evidence is self-reported and unverifiable. The site shows it as user-reported and never mixes it into the CI precision/recall numbers.

## 8. R3: website

Static site built from the registry repository on each merge. Per pack: rules rendered as files, corpus precision/recall table, README limits, paired skill, install command, evidence summary with n and the user-reported label. Leaderboard sorts by treated-minus-control recovery with a minimum n, never by install count alone.

## 9. Evaluation

- R1 acceptance: the shipped packs (`git-safety`, `node-pnpm`, `python-uv`) and the workflows design's `recoverable` pack are submitted through the real CI path. Install → shadow → review → promote → update → uninstall is exercised end to end in a temp `REFLEX_HOME`.
- Negative acceptance: a deliberately malicious test pack (stop block asking to print environment variables) is flagged by lint and blocked by the review gate. It is never installable as active without explicit promotion.
- The v1 lab pack (env/typo cross-match) submitted with an honest corpus must fail the quoted-trap requirement.
- The Gatekeeper flow pack (flows design §8) passes CI; the same flow with its `red-check` step removed fails the flow check.

## 10. Left to the builder

- Registry fetch mechanism (git archive, raw URLs or a release tarball), as long as it pins a commit and verifies hashes.
- `pack.json` versioning rules beyond semver format.
- Lint pattern details and the secret scanner choice (zero runtime dependencies applies to Reflex itself; CI may use tools).
- Site generator and styling.
