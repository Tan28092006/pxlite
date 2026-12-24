# pxlite (recall only)

Type `/recall` in Claude Code or OpenCode to load an earlier session of the same folder into the current one.
The old session comes in as page images, which cost about 80 % fewer tokens than the same text (measured on Opus 5.6).

It is a command, not a proxy: nothing runs in the background and your normal traffic is not touched.

**Claude models only.** Page size, letter spacing and reading accuracy were measured on Claude.
With any other model `/recall` loads nothing and says so.

## Install

Needs Node 20.19 or newer.

```
npm i -g https://github.com/Tan28092006/pxlite/archive/refs/heads/feature/recall-only.tar.gz
pxlite setup
```

`pxlite setup` adds `/recall` to each client it finds:

- Claude Code (CLI and desktop app): `~/.claude/skills/recall/SKILL.md`
- OpenCode: `~/.config/opencode/commands/recall.md`

Add one client only with `pxlite setup claude` or `pxlite setup opencode`.
Update: run both commands again. Remove: `pxlite setup --undo`, then `npm rm -g pxlite`.

## Use

```
/recall                  the newest earlier session of this folder
/recall login bug        the newest one whose title or first prompt has these words
/recall 1cb6c03e         by id: a Claude Code id or its first 6+ characters, or an OpenCode ses_… id
```

Both clients see both kinds of session, so OpenCode can load a Claude Code session and the other way round.
`pxlite sessions [--all] [words]` lists titles and ids; `--all` covers every folder.

Claude opens every page, says which session it loaded and asks what to do next.
Use a new session for it: a second `/recall` with the same words in one session returns the same text.

## What is kept

- The whole conversation, also from before its compactions: your prompts, every assistant text, one line per tool call, the first lines of failed calls, and subagent reports.
- Not kept: successful tool output, thinking, system notices. Read a file again if you need its contents.
- A compaction summary is added only when turns before it are missing.
- If the old session had itself loaded another one, that one comes along, up to two levels.
- Limits: 800,000 characters and 60 pages (`PXLITE_RECALL_MAX_CHARS`, `PXLITE_RECALL_SESSION_MAX_IMAGES`), 5,000 OpenCode messages. The oldest turns are dropped first, and the note says so.

Images give the storyline; exact values come from text.
Each recall also writes the same text to a file, every page is labelled with the file lines it shows, and Claude is told to copy paths, ids and numbers from there.

Accuracy per model: [recall-eval/RESULTS.md](recall-eval/RESULTS.md). Opus 5.6 reads the pages best, Sonnet 5.5 worst.

## Where things are stored

Everything stays on your computer, as plain text and PNG, under `~/.pxpipe/`:

- `recall-pins-v2/`: text of the newest 50 recalls
- `recall-view/`: pages of the newest 10 recalls

Delete either folder whenever you like. Sessions are only read, never changed.
OpenCode is read through its own CLI; `PXLITE_OPENCODE_CLI` points to it if it is not in the usual place.

## Coming from the proxy version

Earlier versions ran a proxy on ports 47821 and 47822. Before updating, undo each step you used with the old version:

```
pxlite setup opencode --undo
pxlite setup autostart --undo
pxlite setup claude-vscode --undo
pxlite setup codex --undo
```

Then quit OpenCode completely, run `pxlite stop`, and install as above.
Type `/recall`, with the slash; a plain `recall` no longer does anything.
The proxy and its image compression are still on the `main` branch.

## Development

`npm test` needs no install and calls no model.
`glyphs/` holds the Spleen and Unifont glyphs and a small PNG encoder; see `NOTICE`.
