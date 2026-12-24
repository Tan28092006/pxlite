// Turns of a Claude Code transcript, as recall shows them: see claudeTurnsOf.
import { MAX_CALL_CHARS, MAX_ERROR_CHARS, MAX_REPORT_CHARS, SUBAGENT_TOOL_NAMES, clip, errorLine, isLaunchAck, reportBlock, toolCallLines } from './tool-lines.mjs';

const blocksOf = (content) => (typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []);
const stripReminders = (t) => t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();

/** Marks a recall note as context rather than something the user typed. */
export const asReminder = (text) => `<system-reminder>\n${text}\n</system-reminder>`;

/** Plain text of a tool_result / message content (strings and text blocks). */
const textOf = (content) =>
  blocksOf(content)
    .map((b) => (b.type === 'text' ? (b.text ?? '') : b.type === 'image' ? '[image]' : ''))
    .join('\n')
    .trim();

/**
 * Turn texts of a run of parsed transcript entries.
 *
 * Kept (2026-11-18, replacing "edits and final answers only"): every user message with a
 * marker and source path for each pasted image; every assistant text, lead-ins included,
 * since they carry the reasons for a change of course; one line per tool call (see
 * tool-lines.mjs); the first lines of every failed tool result; subagent reports,
 * coordinator and other-session messages; task notifications. Dropped: successful tool
 * output, thinking, subagent internals (sidechain), skill and command bodies, system
 * reminders, earlier summaries. The images are cheap to read, so the cut only removes what
 * a later agent can re-read from disk or does not need.
 */
export function claudeTurnsOf(era, { maxCallChars = MAX_CALL_CHARS, maxErrorChars = MAX_ERROR_CHARS, maxReportChars = MAX_REPORT_CHARS } = {}) {
  const out = [];
  const seen = new Set(); // repeated reads/edits of one file are listed once
  const callNames = new Map(); // tool_use id -> tool name
  let n = 0;
  let run = [];
  const flush = () => {
    if (run.length) out.push(`<assistant t="${n++}">\n${run.join('\n')}\n</assistant>`);
    run = [];
  };
  const appendToLastUser = (line) => {
    const i = out.length - 1;
    if (i >= 0 && !run.length && out[i].startsWith('<user ')) out[i] = out[i].replace(/\n<\/user>$/, `\n${line}\n</user>`);
    else run.push(line);
  };
  for (const e of era) {
    if (!e || e.isSidechain || e.isCompactSummary || !e.message) continue;
    const content = e.message.content;
    const origin = e.origin && typeof e.origin === 'object' ? e.origin : null;
    // Harness-written entries: isMeta, or an origin other than the human (seen 2026-11-18:
    // peer, coordinator, task-notification; task notifications carry no isMeta flag).
    if (e.type === 'user' && (e.isMeta || (origin?.kind && origin.kind !== 'human'))) {
      // Keep the ones that carry information, never skill or command bodies.
      const t = typeof content === 'string' ? content : textOf(content);
      if (/^\[Image: source: /.test(t.trim())) appendToLastUser(t.trim());
      else if (origin?.kind === 'peer' || origin?.kind === 'coordinator') {
        const who = origin.kind === 'coordinator' ? 'coordinator' : (origin.name ?? origin.from ?? 'peer');
        const body =
          typeof origin.handbackReportText === 'string'
            ? origin.handbackReportText
            : String(origin.body ?? t)
                .replace(/^[\s\S]*?The report follows:\n/, '')
                .replace(/^ {2}/gm, '');
        run.push(reportBlock(who, stripReminders(body), maxReportChars));
      } else if (/<task-notification>/.test(t)) {
        const tag = (k) => t.match(new RegExp(`<${k}>([\\s\\S]*?)</${k}>`))?.[1]?.trim();
        const parts = [tag('status'), tag('summary') ?? tag('description'), tag('output-file') && `output: ${tag('output-file')}`].filter(Boolean);
        run.push(`[Task notification] ${clip((parts.join(' — ') || stripReminders(t)).replace(/\s+/g, ' '), maxErrorChars)}`);
      }
      continue;
    }
    if (e.type === 'user') {
      const blocks = blocksOf(content);
      for (const b of blocks) {
        if (b.type !== 'tool_result') continue;
        const name = callNames.get(b.tool_use_id) ?? 'tool';
        const result = textOf(b.content);
        if (b.is_error) run.push(errorLine(name, result, maxErrorChars));
        else if (SUBAGENT_TOOL_NAMES.has(name) && result && !isLaunchAck(result)) run.push(reportBlock('subagent', result, maxReportChars));
      }
      if (blocks.some((b) => b.type === 'tool_result')) continue; // tool output, not a turn of the conversation
      const parts = blocks.flatMap((b) => (b.type === 'text' ? [stripReminders(b.text ?? '')] : b.type === 'image' ? ['[image]'] : [])).filter(Boolean);
      if (!parts.length) continue;
      flush();
      out.push(`<user t="${n++}">\n${parts.join('\n')}\n</user>`);
    } else if (e.type === 'assistant') {
      for (const b of blocksOf(content)) {
        if (b.type === 'text' && b.text?.trim()) run.push(b.text.trim());
        if (b.type !== 'tool_use') continue;
        callNames.set(b.id, b.name);
        run.push(...toolCallLines(b.name, b.input, { seen, max: maxCallChars }));
      }
    }
  }
  flush();
  return out;
}
