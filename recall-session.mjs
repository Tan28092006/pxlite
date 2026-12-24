// Claude Code sessions on disk (~/.claude/projects/<folder>/<id>.jsonl): list them, read their
// titles, and turn one into turns.
import fs from 'node:fs';
import path from 'node:path';
import { wholeSession } from './recall.mjs';
import { claudeTurnsOf } from './recall-claude.mjs';

export const SESSION_RECALL_RE = /^\s*recall(?:\s+([^\n]{1,80}?))?\s*$/i;

const blocksOf = (content) => (typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []);
const stripReminders = (t) => t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();

/** Typed words of a user message: its text blocks without system reminders; '' for a tool_result-only message. */
export function typedText(msg) {
  if (msg?.role !== 'user') return '';
  return blocksOf(msg.content)
    .filter((b) => b?.type === 'text')
    .map((b) => stripReminders(b.text ?? ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

function readSlice(file, start, length) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const n = fs.readSync(fd, buf, 0, length, start);
    return buf.subarray(0, n).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

const parseLines = (text, dropFirst) =>
  text
    .split('\n')
    .slice(dropFirst ? 1 : 0)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);

/**
 * Title (custom-title, else ai-title) and opening prompt of a transcript, from its two ends only.
 * `copy`: OpenCode's Claude provider writes every session, the open one included, here as well,
 * marked "opencode" ("sdk-ts" in older versions). OpenCode itself is the source for those.
 */
export function sessionInfo(file, size) {
  const start = readSlice(file, 0, Math.min(size, 96 * 1024));
  const tailLen = Math.min(size, 256 * 1024);
  const end = readSlice(file, size - tailLen, tailLen);
  const copy = /"entrypoint":"(?:opencode|sdk-ts)"/.test(start + end); // a first line can exceed `start`
  const head = parseLines(start, false);
  const tail = parseLines(end, size > tailLen);
  // tail before head: the last entry of the tail is the newest. A name set by the user or the desktop app wins.
  const latest = (type, key) => (tail.filter((e) => e.type === type && e[key]).at(-1) ?? head.filter((e) => e.type === type && e[key]).at(-1))?.[key];
  const title = latest('custom-title', 'customTitle') ?? latest('ai-title', 'aiTitle') ?? '';
  let first = '';
  for (const e of head) {
    if (e.type !== 'user' || e.isMeta || e.isSidechain || e.isCompactSummary || !e.message) continue;
    const t = typedText(e.message);
    if (t.length >= 3 && !t.startsWith('<command-') && !t.startsWith('Caveat:')) {
      first = t.slice(0, 300);
      break;
    }
  }
  return { title, first, copy };
}

export function listSessions(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    if (!n.endsWith('.jsonl')) continue;
    const file = path.join(dir, n);
    try {
      const st = fs.statSync(file);
      if (st.isFile()) out.push({ file, id: n.slice(0, -6), size: st.size, mtimeMs: st.mtimeMs });
    } catch {}
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** The whole earlier session (see wholeSession): `turns`, and the newest compaction `summary` or null. */
export function sessionParts(buf) {
  const entries = parseLines(buf, false);
  const textOf = (e) => typedText(e.message) || blocksOf(e.message.content).map((b) => b.text ?? '').join('\n').trim();
  const first = entries.findIndex((e) => e.isCompactSummary && e.message);
  const summaries = entries.filter((e) => e.isCompactSummary && e.message).map(textOf).filter(Boolean);
  return wholeSession(claudeTurnsOf(entries), summaries, first >= 0 && !claudeTurnsOf(entries.slice(0, first)).length);
}

const NESTED_RECALL_RE = /^[ \t]*recall[ \t]+([^\n]{1,80}?)[ \t]*$/gim;

/** Queries of `recall <id|title>` lines the user typed in a session (typed text only; bare `recall` skipped). */
export function nestedRecallQueries(buf) {
  const out = [];
  for (const e of parseLines(buf, false)) {
    if (e.type !== 'user' || e.isMeta || e.isSidechain || !e.message) continue;
    for (const hit of typedText(e.message).matchAll(NESTED_RECALL_RE)) if (!out.includes(hit[1])) out.push(hit[1]);
  }
  return out;
}

/** The model that last answered in a transcript, or null when its end does not show one. */
export function claudeModel(file) {
  const { size } = fs.statSync(file);
  const length = Math.min(size, 1024 * 1024);
  const answers = parseLines(readSlice(file, size - length, length), size > length)
    .filter((e) => e.type === 'assistant' && !e.isSidechain && e.message?.model && e.message.model !== '<synthetic>');
  return answers.at(-1)?.message.model ?? null;
}
