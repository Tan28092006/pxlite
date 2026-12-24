# How well Claude reads recall pages, 2026-12-24

`old` is the stock renderer: Spleen 5x8, 2 px between rows, where à á â (and è é ê, ò ó ô, ...) are the same picture.
The others use `recall-pages.mjs`: redrawn Vietnamese letters, rows broken at spaces, every turn on a new row.
`x1`/`y2` add 1 px between letters / 2 px between rows. `jb14` is JetBrains Mono 14 px on the stock renderer's layout rules.
The `jb14` rows below were measured with this layout before that font was dropped from `recall-pages.mjs`.
Cost is image tokens on 13 real recalled sessions (138k-318k chars); `old` averages 13.7k tokens a session.

Ordinary Vietnamese sentences, syllables read exactly (`--mode prose`, 2-5 pages per cell, low effort):

| Setting | Cost | Opus 5.6 | Opus 5.5 | Sonnet 5.5 |
|---|---|---|---|---|
| old | 1.00 | 97 % | 49 % | 32 % |
| new | 1.07 | **100 %** | 91 % | 81 % |
| y2 | 1.29 | 100 % | 95 % | 83 % |
| x1y2 | 1.54 | 100 % | **97 %** | **90 %** |
| jb14 | 3.07 | 100 % | 100 % | 98 % |

Random values nobody can guess (`--mode random`, 2-3 pages per cell): hex ids / Windows paths copied exactly:

| Setting | Opus 5.6 | Opus 5.5 | Sonnet 5.5 |
|---|---|---|---|
| old | 88 / 44 % | 33 / 6 % | 13 / 0 % |
| new | 96 / 78 % | 67 / 17 % | 63 / 11 % |
| y2 | 100 / 89 % | 71 / 39 % | 63 / 33 % |
| x1 | 100 / 78 % | 63 / 25 % | 54 / 28 % |
| x1y2 | 100 / 83 % | 94 / 83 % | 79 / 56 % |
| jb14 | 100 / 100 % | 100 / 100 % | 100 / 94 % |

Choice (bold): Opus 5.6 `new`, every other Claude model `x1y2`. Going on to `jb14` doubles the cost again for 3-8 points of prose.
Exact values do not depend on it: with the text file, all three models copied 4 of 4 values with one or two searches (one run each).

Limits: few pages per cell, one set of 16 sentences, Fable not measured (it gets `x1y2`), GPT not measured and not changed.
Opus 5.5's safeguards refused some test pages ("looked like a request for Claude's internal reasoning"); one of them was refused with the old renderer too.

The scripts that measured this needed the proxy version; they are in commit 1786004 under `recall-eval/pages/`.
