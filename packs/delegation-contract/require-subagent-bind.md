---
on: tool
match: tool~^(?:task|agent)$
unless: content~^(?:(?![ \t]*reflex-bind:)[^\x1e\n]*\n)*[ \t]*reflex-bind:[ \t]*write=(?:none|~|(?:/|~[/\\]|[A-Z]:[/\\]|\\\\)[^\s;,\x00-\x1f]+)(?=[ \t]*(?:\r?\n|$|;[ \t]*flow=(?:pack|user|project)/[A-Z0-9][\w.-]*[ \t]*(?:\r?\n|$)))(?![\s\S]*\x1e)(?![\s\S]*\n[ \t]*reflex-bind:) | content~^(?:(?![ \t]*reflex-bind:)[^\x1e\n]*\n)*[ \t]*reflex-bind:[ \t]*flow=(?:pack|user|project)/[A-Z0-9][\w.-]*(?=[ \t]*(?:\r?\n|$|;[ \t]*write=(?:none|~|(?:/|~[/\\]|[A-Z]:[/\\]|\\\\)[^\s;,\x00-\x1f]+)[ \t]*(?:\r?\n|$)))(?![\s\S]*\x1e)(?![\s\S]*\n[ \t]*reflex-bind:)
when: flow:pack/delegation-director
do: block
---

Delegation contract active: send one task per dispatch, without a separate context section, and put exactly one `reflex-bind:` line in the task. Use `write=<absolute-path>|none`, `flow=<scope>/<id>`, or both separated by `;`. Do not bind the filesystem root.
Only OMP inherits these bindings; Claude Code workers use `when: sub` rails.
