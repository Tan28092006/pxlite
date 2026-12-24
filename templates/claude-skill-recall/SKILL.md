---
name: recall
description: Claude Code only. Loads an earlier session of this folder (Claude Code or OpenCode) when the user types /recall. In OpenCode, type "recall" without the slash instead; do not load this skill there.
argument-hint: "[words from the session title | session id]"
disable-model-invocation: true
---

The user wants an earlier session loaded: "$ARGUMENTS" (empty means the newest one).

Run this with the Bash tool, from the session's folder, with the user's words as one quoted argument:

    node "$(npm root -g)/pxlite/pxlite.mjs" recall "<the user's words>"

Then do what its output says. If it lists sessions instead of page files, show them and ask which one.
