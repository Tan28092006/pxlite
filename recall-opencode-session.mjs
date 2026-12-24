import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { wholeSession } from './recall.mjs';
import { errorLine, reportBlock, toolCallLines } from './tool-lines.mjs';

const exec = promisify(execFile);

export const OPENCODE_TRUNCATED = Symbol.for('pxlite.opencode.truncated');

function cliEnvWithoutProxy() {
  const env = { ...process.env };
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) delete env[k];
  return env;
}

/** Read through the user's configured OpenCode service, never by opening its DB.
 *  Strips proxy variables so localhost CLI calls never loop back through pxlite. */
export async function openCodeApi(route) {
  const cli = process.env.PXLITE_OPENCODE_CLI || (process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'ai.opencode.desktop', 'opencode-cli.exe')
    : 'opencode');
  const isNodeScript = /\.(?:m?js|cjs)$/i.test(cli);
  const cmd = isNodeScript ? process.execPath : cli;
  const args = isNodeScript ? [cli, 'api', 'get', route] : ['api', 'get', route];
  const { stdout } = await exec(cmd, args, {
    timeout: 15000,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    env: cliEnvWithoutProxy(),
  });
  return JSON.parse(stdout);
}

/** The model answering in a session right now, or null when OpenCode does not say. */
export async function openCodeModel(id) {
  const newest = await openCodeApi(`/api/session/${encodeURIComponent(id)}/message?${new URLSearchParams({ limit: '20', order: 'desc' })}`);
  const answering = (newest.data ?? []).find((m) => m.type === 'assistant' && m.model?.id)?.model;
  return (answering ?? (await openCodeApi(`/api/session/${encodeURIComponent(id)}`)).data?.model)?.id ?? null;
}

export async function listOpenCodeSessions(directory) {
  const params = new URLSearchParams({ limit: '100', order: 'desc', parentID: 'null' });
  if (directory) params.set('directory', directory);
  const result = await openCodeApi(`/api/session?${params}`);
  if (!Array.isArray(result.data)) throw new Error('OpenCode session API returned an invalid response');
  return result.data;
}

/** Read limit of one session: 25 pages of 200 messages, newest kept. */
export const OPENCODE_MAX_MESSAGES = 5000;
const MESSAGE_PAGES = OPENCODE_MAX_MESSAGES / 200;

export async function openCodeMessages(id) {
  let cursor;
  const all = [];
  let truncated = false;
  for (let page = 0; page < MESSAGE_PAGES; page++) {
    const params = new URLSearchParams({ limit: '200' });
    if (cursor) params.set('cursor', cursor);
    else params.set('order', 'desc');
    const result = await openCodeApi(`/api/session/${encodeURIComponent(id)}/message?${params}`);
    if (!Array.isArray(result.data)) throw new Error('OpenCode message API returned an invalid response');
    all.push(...result.data);
    cursor = result.cursor?.next;
    if (!cursor || !result.data.length) break;
    if (page === MESSAGE_PAGES - 1) truncated = true;
  }
  const ordered = all.reverse();
  if (truncated) Object.defineProperty(ordered, OPENCODE_TRUNCATED, { value: true, enumerable: false });
  return ordered;
}

/**
 * Turn texts of an OpenCode session (message API shape, checked 2026-11-18), in the same
 * format as claudeTurnsOf: user text plus a marker per attached file; every assistant text;
 * one line per tool call (tool-lines.mjs); the first lines of a failed call; subagent
 * results (synthetic messages). Consecutive assistant messages form one turn. Dropped:
 * reasoning, successful tool output, skill bodies, system notices, idle markers.
 * The whole session is kept (see wholeSession): `turns`, and the newest compaction `summary` or null.
 */
export function openCodeParts(messages) {
  const turns = [];
  const summaries = [];
  let startsWithSummary = false;
  const seen = new Set();
  let n = 0;
  let run = [];
  const flush = () => {
    if (run.length) turns.push(`<assistant t="${n++}">\n${run.join('\n')}\n</assistant>`);
    run = [];
  };
  for (const m of messages) {
    if (m?.type === 'compaction' && typeof m.summary === 'string' && m.summary.trim()) {
      if (!summaries.length) startsWithSummary = !turns.length && !run.length;
      summaries.push(m.summary.trim());
    } else if (m?.type === 'user') {
      const files = (Array.isArray(m.files) ? m.files : []).map((f) =>
        String(f?.mime ?? '').startsWith('image/') ? `[image${f?.name ? `: ${f.name}` : ''}]` : `[file: ${f?.name ?? f?.mime ?? 'attachment'}]`,
      );
      const text = [typeof m.text === 'string' ? m.text.trim() : '', ...files].filter(Boolean).join('\n');
      if (!text) continue;
      flush();
      turns.push(`<user t="${n++}">\n${text}\n</user>`);
    } else if (m?.type === 'assistant' && Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p?.type === 'text' && typeof p.text === 'string' && p.text.trim()) run.push(p.text.trim());
        if (p?.type !== 'tool') continue;
        run.push(...toolCallLines(p.name, p.state?.input, { seen }));
        if (p.state?.status === 'error') run.push(errorLine(p.name, p.state?.error?.message ?? safeText(p.state?.content)));
      }
    } else if (m?.type === 'synthetic' && typeof m.text === 'string' && m.metadata?.source === 'subagent') {
      const state = m.metadata?.state ? ` (${m.metadata.state})` : '';
      const body = m.text.replace(/^<subagent\b[^>]*>\n?/, '').replace(/\n?<\/subagent>\s*$/, '');
      run.push(reportBlock(`subagent ${m.metadata?.agent ?? ''}${state}: ${m.description ?? ''}`.replace(/\s+/g, ' ').trim(), body));
    }
  }
  flush();
  return wholeSession(turns, summaries, startsWithSummary);
}

export const openCodeTurns = (messages) => openCodeParts(messages).turns;

const NESTED_RECALL_RE = /^[ \t]*recall[ \t]+([^\n]{1,80}?)[ \t]*$/gim;

/** Queries of `recall <id|title>` lines the user typed in a session (user text only, bare `recall` skipped). */
export function nestedRecallQueries(messages) {
  const out = [];
  for (const m of messages) {
    if (m?.type !== 'user' || typeof m.text !== 'string') continue;
    for (const hit of m.text.matchAll(NESTED_RECALL_RE)) if (!out.includes(hit[1])) out.push(hit[1]);
  }
  return out;
}
