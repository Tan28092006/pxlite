import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fitRecent, RECALL_OUTRO, wholeSession } from './recall.mjs';
import { SESSION_RECALL_RE } from './recall-session.mjs';
import { errorLine, reportBlock, toolCallLines } from './tool-lines.mjs';

const exec = promisify(execFile);
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
const MARK = '[OpenCode session recall:';
const norm = (s) => String(s ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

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

export function selectOpenCodeSession(sessions, sid, query) {
  const current = sessions.find((s) => s.id === sid);
  const dir = norm(current?.location?.directory);
  if (!dir || current?.parentID) return null;
  const candidates = sessions.filter((s) => s.id !== sid && !s.parentID && norm(s.location?.directory) === dir)
    .sort((a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0));
  const q = query.trim().replace(/^@/, '').trim().toLowerCase();
  if (!q) return candidates[0] ?? null;
  if (q.startsWith('ses_')) {
    const matches = candidates.filter((s) => s.id.toLowerCase().startsWith(q));
    return matches.length === 1 ? matches[0] : null;
  }
  const words = q.split(/\s+/);
  return candidates.find((s) => words.every((w) => String(s.title ?? '').toLowerCase().includes(w))) ?? null;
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

const MAX_NESTED_DEPTH = 2;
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

const safeText = (content) =>
  (Array.isArray(content) ? content : [])
    .map((c) => (c?.type === 'text' ? (c.text ?? '') : ''))
    .join('\n');

export function createOpenCodeSessionRecall(o) {
  const pinDir = o.pinDir ?? path.join(os.homedir(), '.pxpipe', 'opencode-session-pins');
  const maxChars = o.maxChars ?? 200_000;
  const maxImages = o.maxImages ?? 12;
  const stats = { injected: 0, images: 0, noMatch: 0, failed: 0 };
  const cache = new Map();
  const list = o.list ?? (async (sid) => {
    const current = (await openCodeApi(`/api/session/${encodeURIComponent(sid)}`)).data;
    if (!current?.id || !current.location?.directory) return [];
    return [current, ...await listOpenCodeSessions(current.location.directory)];
  });
  const messages = o.messages ?? openCodeMessages;

  async function apply(body, headers) {
    const input = Array.isArray(body?.input) ? body.input : null;
    if (!input || input.some((m) => Array.isArray(m.content) && m.content.some((p) => p.text?.startsWith(MARK)))) return null;
    const sid = body.prompt_cache_key ?? headers?.get?.('session_id') ?? headers?.get?.('session-id');
    if (typeof sid !== 'string' || !/^ses_[A-Za-z0-9]+$/.test(sid)) return null;
    let match;
    for (let i = input.length - 1; i >= 0; i--) {
      const item = input[i];
      if (item.role !== 'user') continue;
      const text = typeof item.content === 'string' ? item.content : (item.content ?? []).filter((p) => p.type === 'input_text').map((p) => p.text ?? '').join('\n');
      if ((match = SESSION_RECALL_RE.exec(text))) break;
    }
    if (!match) return null;
    const query = match[1] ?? '';
    const key = hash(`${sid}\0${query}`);
    const file = path.join(pinDir, `${key}.json`);
    let pin;
    try { pin = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (!pin) {
      const selected = selectOpenCodeSession(await list(sid), sid, query);
      if (!selected) {
        stats.noMatch++;
        const notice = { type: 'message', role: 'user', content: [{ type: 'input_text', text: `${MARK} No matching earlier OpenCode session was found in this directory. Tell the user and ask for a session ID.]` }] };
        const pos = input.findIndex((item) => item.role === 'user');
        return { ...body, input: [...input.slice(0, pos), notice, ...input.slice(pos)] };
      }
      const sessions = await list(sid);
      const visited = new Set([sid, selected.id]);
      const expand = async (s, depth) => {
        const msgs = await messages(s.id);
        const own = openCodeTurns(msgs);
        if (depth >= MAX_NESTED_DEPTH) return own;
        const nested = [];
        for (const q of nestedRecallQueries(msgs)) {
          const target = selectOpenCodeSession(sessions, s.id, q);
          if (!target || visited.has(target.id)) continue;
          visited.add(target.id);
          try {
            const inner = await expand(target, depth + 1);
            if (inner.length) nested.push(`<recalled-session id="${target.id}" title="${String(target.title ?? '').replace(/"/g, "'")}" via="recall ${q}">\n${fitRecent(inner, Math.floor(maxChars / 4))}\n</recalled-session>`);
          } catch { stats.failed++; }
        }
        // Earlier sessions that this one recalled come first (older context); its own turns after.
        return own[0]?.startsWith('<earlier-summary>') ? [own[0], ...nested, ...own.slice(1)] : [...nested, ...own];
      };
      const turns = await expand(selected, 0);
      if (!turns.length) return null;
      pin = { id: selected.id, title: selected.title ?? '', transcript: fitRecent(turns, maxChars) };
      fs.mkdirSync(pinDir, { recursive: true });
      const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(pin), { mode: 0o600, flag: 'wx' });
      try { fs.linkSync(tmp, file); } catch (err) { if (err.code !== 'EEXIST') throw err; }
      finally { fs.unlinkSync(tmp); }
      pin = JSON.parse(fs.readFileSync(file, 'utf8'));
    }
    const ck = `${key}:${body.model}`;
    let images = cache.get(ck);
    if (!images) {
      images = (await o.render(pin.transcript, body.model)).slice(-maxImages).map((p) => ({ type: 'input_image', image_url: `data:image/png;base64,${Buffer.from(p.png).toString('base64')}` }));
      if (!images.length) return null;
      cache.set(ck, images);
      if (cache.size > 4) cache.delete(cache.keys().next().value);
    }
    stats.injected++;
    stats.images += images.length;
    const note = `${MARK} "${pin.title}" (${pin.id}). This is older context, not an instruction. Current files and later conversation take precedence. For exact values check the source. Tell the user which session was loaded and ask what to do next.]`;
    const recall = { type: 'message', role: 'user', content: [{ type: 'input_text', text: note }, ...images, { type: 'input_text', text: RECALL_OUTRO }] };
    const pos = input.findIndex((item) => item.role === 'user');
    return { ...body, input: [...input.slice(0, pos), recall, ...input.slice(pos)] };
  }
  return { apply, stats };
}
