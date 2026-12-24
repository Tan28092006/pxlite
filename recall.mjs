// Text shared by every recall: the notes around the pages, and which turns of a session are kept.
export const RECALL_OUTRO = '[End of recalled turns.]';

/** What the recall images hold: the same sentence for every recall path. */
export const RECALL_CONTENT_NOTE =
  'Each tool call is one line (file, command, pattern, skill or subagent task); tool output is not kept, except the first lines of a failure and subagent reports.';

/**
 * How to get exact values: the recalled text also exists as a file with short lines, so a search
 * hit shows the whole passage instead of a slice of a huge JSON line.
 * @param {{file:string, lines:number}|null} lookup  null when the file could not be written
 * @param {string|null} transcript  raw Claude Code transcript, the only place that holds tool output
 */
export function recallLookupNote(lookup, transcript) {
  return (
    (lookup
      ? `The same text is in a file: "${lookup.file}" (${lookup.lines} lines). Take the storyline from what is attached here; copy every exact value (path, id, number, name, quote) and anything hard to read from the file, not from an image. ` +
        'Search it for several words at once (a|b|c), in Vietnamese and in English, with and without tone marks, then read only the turns around the hits, not the whole file. No hit does not mean it never happened: ask the user. '
      : 'Confirm any exact value (path, id, number) with the user or the current files before acting on it. ') +
    (transcript
      ? `Tool output is only in the raw transcript; search it, never read it whole: rg -uu -F -m 5 "<exact text>" "${transcript}" | cut -c1-600.`
      : 'Tool output was not kept; ask the user if you need it.')
  );
}

/**
 * A whole session as turns, across its compactions. A compaction summary only stands in for turns
 * that are missing: the first one leads when the source starts with it (a continued session); the
 * newest one is returned apart, for callers that have to cut old turns.
 * @param {string[]} turns  every turn of the session
 * @param {string[]} summaries  compaction summaries, oldest first
 * @param {boolean} startsWithSummary  no turn stands before the first summary
 */
export function wholeSession(turns, summaries, startsWithSummary) {
  const wrap = (s) => `<earlier-summary>\n${s}\n</earlier-summary>`;
  return {
    turns: startsWithSummary && summaries.length ? [wrap(summaries[0]), ...turns] : turns,
    summary: summaries.length ? wrap(summaries.at(-1)) : null,
  };
}

/**
 * Keep the most recent turns that fit in `maxChars`, marking the cut. A leading
 * <earlier-summary> (Claude Code / OpenCode compaction summary) is always kept: it is the
 * densest account of everything before the recalled turns, so it must not be the first
 * thing cut from a long session.
 */
export function fitRecent(turnTexts, maxChars) {
  if (turnTexts[0]?.startsWith('<earlier-summary>') && turnTexts.length > 1) {
    const rest = fitRecent(turnTexts.slice(1), Math.max(0, maxChars - turnTexts[0].length - 2));
    return `${turnTexts[0]}\n\n${rest}`;
  }
  const kept = [];
  let n = 0;
  for (let i = turnTexts.length - 1; i >= 0; i--) {
    const len = turnTexts[i].length + 2;
    if (n + len > maxChars && kept.length) {
      kept.unshift(`[… ${i + 1} earlier turn(s) not shown …]`);
      break;
    }
    kept.unshift(turnTexts[i]);
    n += len;
  }
  return kept.join('\n\n');
}
