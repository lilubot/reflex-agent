# Declarative Directives Reference (`<!-- reflex:... -->`)

Optional HTML-comment directives placed outside fenced code blocks give deterministic, fail-closed control over D1 lowering (`scripts/compile-skill.ts`). Both `key: value` (newline or `;`-separated) and `key=value` tokens are accepted. Unknown keys, duplicate keys, duplicate `reflex:profile` blocks, unclosed comments, or invalid values fail closed.

## 1. `<!-- reflex:profile ... -->`

Configures pack-wide lowering posture and brick composition (at most one per skill):

```markdown
<!-- reflex:profile
posture: shadow-guided
fact: ok-fail
freshness: ttl
ttl: 4t
subagent: verify-rail
director: false
bricks: flow, when-flow, comma-and, ttl
triggers: ship, pr, release
scope: pack
pointer-budget: 1200
-->
```

| Key | Values | Default | Lowering Effect |
|---|---|---|---|
| `posture` | `advisory \| shadow-guided \| strict` | `shadow-guided` | `advisory`: `on: prompt`/result injects only (no flow or blocks). `shadow-guided`: flow + scoped injects/guards. `strict`: flow + `when: flow:<scope>/<id>#<step>` anti-bypass blocks on guarded steps. |
| `fact` / `fact-strategy` | `ok-fail \| source` | `ok-fail` | `ok-fail`: `ok:` / `fail:` transitions. `source`: `read:` + `source:` + `sets:` for `readOnly` steps. |
| `freshness` | `reentry \| ttl` | `reentry` | `ttl`: adds `ttl: <n><s\|m\|h\|t>` to flow frontmatter and `recap:` lines per step. |
| `ttl` | `<n><s\|m\|h\|t>` (e.g. `4t`, `10m`) | `4t` (if `freshness: ttl`) | Sets explicit flow TTL; implies `freshness: ttl`. Cannot pair with `freshness: reentry`. |
| `subagent` / `subagent-policy` | `none \| inherit \| verify-rail \| read-only` | `none` | `inherit`: `tool~^(?:task\|Task\|agent\|Agent)$` inject with `reflex-bind: flow=...`. `verify-rail`: emits companion `when: sub` flow + dispatch inject. `read-only`: emits `when: sub` write block + `write=none` dispatch inject. |
| `director` | `true \| false` | `false` | When `true` and `>= 2` steps, splits phases into a `start: parent` child + root `run:` Director (`FLOW_DEPTH_CAP = 2`). |
| `bricks` | comma list of `flow, when-flow, comma-and, ttl, tdd-rail, quarantine, director, subagent` | — | Hints brick composition (`tdd-rail` activates `fail:`->`ok:` on red-green steps; `when-flow` scopes guards to active flow). |
| `triggers` | 1–6 comma-separated lowercase phrases | derived from `name`/description | Sets `start: prompt text~\b(?:...)\b`. |
| `scope` | `project \| user \| pack` | `pack` | Flow/rule scope used in `when: flow:<scope>/<id>` and `run:`. |
| `pointer-budget` | integer `200..10000` | `1200` | Max character budget for thin pointer `SKILL.md` body. |

## 2. `<!-- reflex:step ... -->`

Declares an explicit observable workflow step (kebab-case `name` + `command`, `tool`, or `path` required):

- `name`: kebab-case step id (`[a-z][a-z0-9-]{0,39}`)
- `command`: literal command prefix (must appear in the directive or adjacent prose)
- `tool` / `path`: optional tool/path matchers (emitting comma-AND `FlowMatcher` when combined)
- `success` / `fail` / `requires`: literal result or command-line tokens
- `idempotent` / `may-fail` / `red-green` / `read-only`: booleans (`true | false`)
- `body`: step instruction (`<= 380` chars; falls back to adjacent prose line if omitted)

## 3. `<!-- reflex:guard ... -->`

Declares a `block` or `ask` invariant rule:

- Requires `body` and at least one of `command`, `tool`, or `path`.
- Optional `unless` (negative lookahead exemption), `when` (`flow:<scope>/<id>[#<step>]`, `sub`, etc.), `action` / `do` (`block` | `ask`, default `block`).

## 4. `<!-- reflex:rule ... -->`

Declares a custom ordinary reflex (`on`, `match`, `do`, optional `when`, `once`, `body`).

## 5. `<!-- reflex:ignore -->`

Excludes the immediately following non-blank line (or fenced code block if that line opens a fence), or `lines=N`, from automatic command/conditional extraction (ideal for anti-pattern examples).
