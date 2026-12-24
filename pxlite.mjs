#!/usr/bin/env node
// pxlite (Recall-Only edition for OpenCode HarnessFlow):
//   - Zero compression: no history imaging, no tool collapse, no block dedupe, no auto-recall,
//     no cache-anchor stripping, no session-state/last-cut persistence.
//   - Native OpenCode / HarnessFlow owns context, compaction, reasoning, tools, and cache.
//   - Explicit on-demand session recall ("recall" / "recall <words|id>") only.
//   - Preserves original raw bytes and Content-Encoding for every non-recall request.
//
// Usage: node pxlite.mjs [serve|stop|status|classify <file>|sessions|setup|recall-test]
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { RotatingLog } from './rotlog.mjs';
import { classifyCompaction, decodeRequestBody } from './compat.mjs';
import { listSessions, sessionInfo } from './recall-session.mjs';
import { listOpenCodeSessions } from './recall-opencode-session.mjs';
import { createPageRenderer, pageSpacing, recallLines } from './recall-pages.mjs';
import { RECALL_INFO, claudeProjectDir, createRecallSessions } from './recall-sessions.mjs';

const TESTED_PXPIPE = '0.16.0';
const HOME = os.homedir();
const STATE_DIR = path.join(HOME, '.pxpipe');
const PORT = Number(process.env.PORT ?? 47821);
const PID_FILE = path.join(STATE_DIR, `pxlite-${PORT}.pid`);
const HOST = '127.0.0.1';
const CONNECT_PORT = Number(process.env.PXLITE_CONNECT_PORT ?? PORT + 1);
const PKG = process.env.PXLITE_PKG ?? path.join(path.dirname(fileURLToPath(import.meta.url)), 'vendor', 'pxpipe-proxy');
const VERBOSE = /^(1|true|yes|on)$/i.test(process.env.PXLITE_VERBOSE ?? '');

const requestCtx = new AsyncLocalStorage();

/** Matches vendor/pxpipe-proxy/dist/core/proxy.js bypass header truthiness. */
export function isTruthyBypass(val) {
  return val !== null && val !== undefined && !/^(?:0|false|off|no)$/i.test(String(val).trim());
}

/** Fail-closed transform guard: recall-only mode must NEVER invoke pxpipe's compressor. */
export function recallOnlyTransformGuard() {
  throw new Error('pxlite recall-only: compression transform is disabled');
}

function normalizeHost(hostHeader) {
  const raw = String(hostHeader ?? '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end >= 0 ? raw.slice(0, end + 1) : raw;
  }
  const colon = raw.indexOf(':');
  return colon >= 0 ? raw.slice(0, colon) : raw;
}

const isLoopbackHost = (h) => h === '' || h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1';

/**
 * Strict (host, path) allowlist for the local proxy port.
 * Rejects Google/Gemini paths, unknown hosts, and host/path mismatches locally.
 */
export function resolveRoute(method, rawUrl, hostHeader) {
  const u = String(rawUrl ?? '/');
  const qIdx = u.indexOf('?');
  const pathname = qIdx >= 0 ? u.slice(0, qIdx) : u;
  const search = qIdx >= 0 ? u.slice(qIdx) : '';
  const host = normalizeHost(hostHeader);
  const loopback = isLoopbackHost(host);
  const isPost = (method ?? 'GET').toUpperCase() === 'POST';

  if (/^\/v1\/messages(?:\/|$)/.test(pathname)) {
    if (!loopback && host !== 'api.anthropic.com') return null;
    return { handlerKey: 'default', wire: 'messages', urlPath: pathname + search, recallable: isPost && pathname === '/v1/messages' };
  }
  if (/^\/v1\/responses(?:\/|$)/.test(pathname)) {
    if (!loopback && host !== 'api.openai.com') return null;
    return { handlerKey: 'default', wire: 'responses', urlPath: pathname + search, recallable: isPost && pathname === '/v1/responses' };
  }
  if (pathname === '/v1/chat/completions') {
    if (!loopback && host !== 'api.openai.com') return null;
    return { handlerKey: 'default', wire: 'chat', urlPath: pathname + search, recallable: isPost };
  }
  if (/^\/backend-api\/codex\/(?:responses|models)(?:\/|$)/.test(pathname)) {
    if (!loopback && host !== 'chatgpt.com') return null;
    return { handlerKey: 'chatgpt', wire: 'responses', urlPath: pathname + search, recallable: isPost && pathname === '/backend-api/codex/responses' };
  }
  if (pathname === '/inference/openai/v1/chat/completions') {
    if (!loopback && host !== 'opencode.ai') return null;
    return { handlerKey: 'opencode', wire: 'chat', urlPath: '/v1/chat/completions' + search, recallable: isPost };
  }
  if (pathname === '/inference/openai/v1/responses') {
    if (!loopback && host !== 'opencode.ai') return null;
    return { handlerKey: 'opencode', wire: 'responses', urlPath: '/v1/responses' + search, recallable: isPost };
  }
  return null;
}

/**
 * Decide recall attachment format ('image' vs 'text') without guessing vision from model names.
 * - Explicit env override PXLITE_RECALL_FORMAT=text|image wins.
 * - DeepSeek defaults to 'text' until vision is explicitly verified (PXLITE_RECALL_VISION_MODELS).
 * - Proven Claude/GPT models in config.json / PXPIPE_MODELS use PNG 'image'.
 * - Unverified models default safely to verbatim 'text'.
 */
export function recallFormatFor(model, isConfiguredModel) {
  const override = String(process.env.PXLITE_RECALL_FORMAT ?? '').trim().toLowerCase();
  if (override === 'text' || override === 'image') return override;
  const m = String(model ?? '').trim().toLowerCase();
  if (!m) return 'text';
  const extraVision = String(process.env.PXLITE_RECALL_VISION_MODELS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (extraVision.some((p) => m === p || m.startsWith(p) || m.includes(`/${p}`))) return 'image';
  if (m === 'deepseek' || m.startsWith('deepseek') || m.includes('/deepseek')) return 'text';
  return isConfiguredModel?.(model) ? 'image' : 'text';
}

/**
 * Fast necessary-condition check on raw UTF-8 JSON bytes before paying JSON.parse cost.
 * Returns true if the bytes contain ASCII "recall" (any case) or a JSON "\\u" escape.
 * Never triggers recall on its own; full JSON parsing + block matching always decides.
 */
function mayContainRecall(buf) {
  const len = buf.byteLength;
  for (let i = 0; i < len; i++) {
    const b = buf[i];
    if (b === 0x5c && i + 1 < len && buf[i + 1] === 0x75) return true; // \u escape
    if ((b === 0x72 || b === 0x52) && i + 5 < len) {
      const b1 = buf[i + 1] | 0x20;
      const b2 = buf[i + 2] | 0x20;
      const b3 = buf[i + 3] | 0x20;
      const b4 = buf[i + 4] | 0x20;
      const b5 = buf[i + 5] | 0x20;
      if (b1 === 0x65 && b2 === 0x63 && b3 === 0x61 && b4 === 0x6c && b5 === 0x6c) return true;
    }
  }
  return false;
}

async function ensureVendor() {
  if (process.env.PXLITE_PKG || fs.existsSync(path.join(PKG, 'package.json'))) return;
  console.log('[pxlite] building vendor/pxpipe-proxy (first run)');
  await import('./scripts/postinstall.mjs');
}

async function sessionsCmd(args) {
  const all = args.includes('--all');
  const words = args.filter((a) => a !== '--all').join(' ').toLowerCase().split(/\s+/).filter(Boolean);
  const projects = path.join(HOME, '.claude', 'projects');
  const dirs = all
    ? fs.existsSync(projects)
      ? fs.readdirSync(projects).map((n) => path.join(projects, n))
      : []
    : [claudeProjectDir(process.cwd())];
  const rows = dirs.flatMap((d) =>
    listSessions(d)
      .filter((s) => s.size >= 6000)
      .slice(0, all ? 40 : 200)
      .map((s) => ({ ...s, ...sessionInfo(s.file, s.size), project: path.basename(d) })),
  );
  const shown = rows
    .filter((r) => words.every((w) => `${r.title}\n${r.first}`.toLowerCase().includes(w)))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, 20);
  for (const r of shown) {
    const when = new Date(r.mtimeMs).toISOString().slice(0, 16).replace('T', ' ');
    console.log(`[claude] ${r.id.slice(0, 8)}  ${when}  ${String(Math.round(r.size / 1024)).padStart(6)} KB  ${r.title || r.first.slice(0, 60).replace(/\s+/g, ' ')}${all ? `  [${r.project}]` : ''}`);
  }
  try {
    const oc = (await listOpenCodeSessions(all ? undefined : process.cwd()))
      .filter((s) => words.every((w) => String(s.title ?? '').toLowerCase().includes(w)))
      .slice(0, 20);
    for (const s of oc) {
      const when = new Date(s.time?.updated ?? 0).toISOString().slice(0, 16).replace('T', ' ');
      console.log(`[opencode] ${s.id}  ${when}  ${s.title || 'untitled'}${all ? `  [${s.location?.directory ?? ''}]` : ''}`);
    }
    if (!shown.length && !oc.length) console.log(all ? 'no sessions found' : `no sessions found for ${process.cwd()} (try --all)`);
  } catch (err) {
    console.warn(`pxlite: OpenCode sessions unavailable: ${err.message}`);
    if (!shown.length) process.exitCode = 1;
  }
}

async function classifyCmd(files) {
  const { analyze } = await import('./classify.mjs');
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    const asRead = text.split('\n').map((l, i) => String(i + 1).padStart(6) + '\t' + l).join('\n');
    const { reason } = analyze(asRead);
    const verdict = reason ? `text (${reason})` : asRead.length < 6000 ? 'text (below 6000 chars)' : 'image allowed';
    console.log(`${verdict.padEnd(26)} ${f}`);
  }
}

function readPid() {
  try {
    return Number(fs.readFileSync(PID_FILE, 'utf8').trim()) || undefined;
  } catch {
    return undefined;
  }
}

function stopCmd() {
  const pid = readPid();
  if (!pid) return console.log('pxlite: not running (no pid file)');
  try {
    process.kill(pid);
    console.log(`pxlite: stopped pid ${pid}`);
  } catch (err) {
    console.log(`pxlite: pid ${pid} not running (${err.code})`);
  }
  fs.rmSync(PID_FILE, { force: true });
}

async function statusCmd() {
  try {
    const res = await fetch(`http://${HOST}:${PORT}/pxlite/status`);
    console.log(JSON.stringify(await res.json(), null, 2));
  } catch {
    console.log(`pxlite: not listening on ${HOST}:${PORT}`);
    process.exitCode = 1;
  }
}

// ~/.config/pxpipe/config.json: {"models": [...], "gptProfiles": {prefix: partial profile}}.
// Environment variables win over the file.
function applyConfigFileModels() {
  const file = process.env.PXPIPE_CONFIG ?? path.join(HOME, '.config', 'pxpipe', 'config.json');
  const shipped = path.join(path.dirname(fileURLToPath(import.meta.url)), 'config.default.json');
  let cfg;
  for (const f of [file, shipped]) {
    try {
      cfg = JSON.parse(fs.readFileSync(f, 'utf8'));
      break;
    } catch {}
  }
  if (!cfg) return;
  const models = cfg.models;
  if (process.env.PXPIPE_MODELS === undefined) {
    if (Array.isArray(models)) process.env.PXPIPE_MODELS = models.join(',') || 'off';
    else if (typeof models === 'string') process.env.PXPIPE_MODELS = models.trim() || 'off';
  }
  if (process.env.PXPIPE_GPT_PROFILES === undefined && cfg.gptProfiles && typeof cfg.gptProfiles === 'object') {
    process.env.PXPIPE_GPT_PROFILES = JSON.stringify(cfg.gptProfiles);
  }
}

const BILLING_LINE = 'x-anthropic-billing-header';
const DELTA_SYSTEM_MAX = 2000;
function claudeRequestTags(body, headers) {
  const tags = {};
  const openCodeSid = headers.get('x-opencode-session-id');
  let sid = openCodeSid || headers.get('x-claude-code-session-id');
  if (!sid) {
    try {
      sid = JSON.parse(body?.metadata?.user_id ?? '{}')?.session_id;
    } catch {}
  }
  if (typeof sid === 'string' && sid) tags.session_id = sid;
  tags.agent_role = openCodeSid
    ? headers.get('x-opencode-parent-session-id') ? 'subagent' : 'main'
    : headers.get('x-claude-code-agent-id') ? 'subagent' : headers.get('x-claude-code-session-id') ? 'main' : 'unknown';
  if (!body || typeof body !== 'object') return tags;
  const sys = typeof body?.system === 'string' ? [{ text: body.system }] : Array.isArray(body?.system) ? body.system : [];
  const sysChars = sys.reduce((n, b) => (typeof b?.text !== 'string' || b.text.startsWith(BILLING_LINE) ? n : n + b.text.length), 0);
  const hasTools = Array.isArray(body?.tools) && body.tools.length > 0;
  tags.body_kind = !hasTools && sysChars < DELTA_SYSTEM_MAX ? 'delta' : 'full';
  return tags;
}

function countImageBlocks(body) {
  let n = 0;
  const walk = (content) => {
    if (!Array.isArray(content)) return;
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'image' || b.type === 'input_image' || b.type === 'image_url') n++;
      else if (Array.isArray(b.content)) walk(b.content);
    }
  };
  const items = Array.isArray(body?.messages) ? body.messages : Array.isArray(body?.input) ? body.input : [];
  for (const m of items) walk(m?.content);
  return n;
}

function slimEvent(ev) {
  for (const k of Object.keys(ev)) if (k.startsWith('req_body_') && k !== 'req_body_sha8') delete ev[k];
  if (typeof ev.error_body === 'string' && ev.error_body.length > 400) ev.error_body = ev.error_body.slice(0, 400) + '…';
  return ev;
}

const MAX_INSPECT_BYTES = 64 * 1024 * 1024;

/** Buffer up to MAX_INSPECT_BYTES for read-only inspection; overflow streams untouched. */
async function readBoundedOrStream(req, limit = MAX_INSPECT_BYTES) {
  const chunks = [];
  let total = 0;
  const iter = req[Symbol.asyncIterator]();
  for (;;) {
    const { value, done } = await iter.next();
    if (done) return { buffered: Buffer.concat(chunks), stream: null };
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
    chunks.push(buf);
    total += buf.byteLength;
    if (total > limit) {
      const stream = new ReadableStream({
        start(c) {
          for (const ch of chunks) c.enqueue(ch);
        },
        async pull(c) {
          try {
            const n = await iter.next();
            if (n.done) c.close();
            else c.enqueue(Buffer.isBuffer(n.value) ? n.value : Buffer.from(n.value));
          } catch (e) {
            c.error(e);
          }
        },
      });
      return { buffered: null, stream };
    }
  }
}

/**
 * Convert an incoming Node request into a Web Request for createProxy.
 *   - Respects client `x-pxpipe-bypass` opt-out before running recall.
 *   - Keeps original raw bytes and original Content-Encoding whenever no recall attaches.
 *   - Always sets `x-pxpipe-bypass: 1` at the single exit boundary before createProxy.
 */
async function toWebRequest(req, route, { disabled, sessionRecall }) {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v == null) continue;
    if (Array.isArray(v)) v.forEach((vv) => headers.append(k, vv));
    else headers.append(k, v);
  }
  const method = req.method ?? 'GET';
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const url = `http://${req.headers.host ?? 'localhost'}${route.urlPath}`;
  const clientBypass = isTruthyBypass(headers.get('x-pxpipe-bypass'));

  // Non-recallable routes, explicit client opt-out, or PXPIPE_DISABLE=1: stream untouched.
  if (!hasBody || !route.recallable || disabled || clientBypass || !sessionRecall) {
    headers.set('x-pxpipe-bypass', '1');
    const body = hasBody
      ? new ReadableStream({
          start(c) {
            req.on('data', (chunk) => c.enqueue(chunk));
            req.on('end', () => c.close());
            req.on('error', (e) => c.error(e));
          },
        })
      : undefined;
    return new Request(url, { method, headers, body, duplex: hasBody ? 'half' : undefined });
  }

  const { buffered: raw, stream: overflowStream } = await readBoundedOrStream(req);
  if (overflowStream) {
    headers.set('x-pxpipe-bypass', '1');
    return new Request(url, { method, headers, body: overflowStream, duplex: 'half' });
  }

  const encoding = headers.get('content-encoding');
  const decoded = encoding ? decodeRequestBody(encoding, raw) : null;
  const decodeFailed = Boolean(encoding && decoded === null);
  const readBytes = decoded ?? raw;

  let compactInfo = { compact: false, where: null };
  let tags = route.wire === 'messages' ? claudeRequestTags(undefined, headers) : null;
  let outBytes = raw;

  if (!decodeFailed) {
    // Check compaction BEFORE scanning for recall on EVERY wire (Messages, Responses, Chat).
    compactInfo = classifyCompaction(readBytes);
    const shouldScanRecall = !compactInfo.compact && mayContainRecall(readBytes);
    const needParse = shouldScanRecall || (route.wire === 'messages' && readBytes.byteLength <= 2 * 1024 * 1024);

    let parsed = null;
    if (needParse) {
      try {
        parsed = JSON.parse(readBytes.toString('utf8'));
      } catch {}
    }
    if (route.wire === 'messages') tags = claudeRequestTags(parsed, headers);

    if (shouldScanRecall && parsed && typeof parsed === 'object') {
      // Skip standalone Codex CLI (it has no OpenCode session header).
      const standaloneCodex = /codex/i.test(headers.get('originator') ?? '') && !headers.get('x-opencode-session-id');
      if (!standaloneCodex) {
        try {
          const imagesBefore = countImageBlocks(parsed);
          const bytesBefore = readBytes.byteLength;
          const next = await sessionRecall.apply(parsed, headers, route.wire);
          if (next) {
            outBytes = Buffer.from(JSON.stringify(next));
            headers.delete('content-encoding');
            headers.set('content-length', String(outBytes.byteLength));
            tags = {
              ...tags,
              recall_applied: true,
              recall_images: Math.max(0, countImageBlocks(next) - imagesBefore),
              recall_bytes: outBytes.byteLength - bytesBefore,
            };
            if (next[RECALL_INFO]) tags.recall = next[RECALL_INFO];
          }
        } catch (err) {
          console.warn(`[pxlite] recall skipped: ${err.message}`);
          tags = { ...tags, recall_error: true };
        }
      }
    }
  }

  // Always enforce bypass at the single boundary into createProxy (normal, recall, error).
  headers.set('x-pxpipe-bypass', '1');
  const request = new Request(url, { method, headers, body: outBytes });
  request.pxliteCompact = compactInfo.compact;
  request.pxliteCompactWhere = compactInfo.where;
  request.pxliteTags = tags;
  return request;
}

async function writeWebResponse(res, out) {
  out.statusCode = res.status;
  res.headers.forEach((v, k) => out.setHeader(k, v));
  if (!res.body) return void out.end();
  out.flushHeaders();
  const reader = res.body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  out.once('close', cancel);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && !out.write(value)) {
        await new Promise((ok, fail) => {
          out.once('drain', ok);
          out.once('close', () => fail(new Error('client response closed')));
        });
      }
    }
    if (!out.writableEnded) out.end();
  } catch (err) {
    if (!out.destroyed) out.destroy(err instanceof Error ? err : undefined);
  } finally {
    out.off('close', cancel);
  }
}

async function serve() {
  process.env.PXPIPE_RENDER_CACHE_BYTES ??= String(16 * 1024 * 1024);
  applyConfigFileModels();
  const core = (p) => import(pathToFileURL(path.join(PKG, 'dist', p.includes('/') ? '' : 'core', p)).href);
  const version = JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8')).version;
  if (version !== TESTED_PXPIPE) console.warn(`[pxlite] pxpipe-proxy ${version} found, tested with ${TESTED_PXPIPE}; core API may differ`);
  const [{ createProxy }, { toTrackEvent }, { isPxpipeSupportedModel }] = await Promise.all([
    core('proxy.js'),
    core('tracker.js'),
    core('applicability.js'),
  ]);

  fs.mkdirSync(STATE_DIR, { recursive: true });
  const log = new RotatingLog(process.env.PXPIPE_LOG ?? path.join(STATE_DIR, 'events.jsonl'), {
    maxBytes: Number(process.env.PXLITE_LOG_MAX_BYTES ?? 50 * 1024 * 1024),
    maxAgeDays: Number(process.env.PXLITE_LOG_MAX_DAYS ?? 14),
  });
  const disabled = /^(1|true|yes|on)$/i.test(process.env.PXPIPE_DISABLE ?? '');
  const recallDisabled = /^(0|false|no|off)$/i.test(process.env.PXLITE_RECALL ?? '');
  const stats = {
    mode: 'recall-only',
    started: new Date().toISOString(),
    requests: 0,
    compressed: 0,
    rejectedRoutes: 0,
  };

  let sessionRecall = null;
  if (!disabled && !recallDisabled) {
    // Lazy-load the PNG renderer only when a vision-proven recall actually needs PNG output.
    let renderFnPromise = null;
    let pagesPromise = null;
    const lazyRender = async (text, model) => {
      const spacing = pageSpacing(model);
      if (spacing) {
        pagesPromise ??= createPageRenderer(PKG);
        return (await pagesPromise)(recallLines(text), spacing);
      }
      renderFnPromise ??= core('library.js').then((m) => m.renderTextToImages);
      const renderTextToImages = await renderFnPromise;
      return (await renderTextToImages(text, { model, reflow: true })).pages;
    };
    const profileHash = createHash('sha256')
      .update(String(process.env.PXPIPE_GPT_PROFILES ?? 'default'))
      .digest('hex')
      .slice(0, 16);
    sessionRecall = createRecallSessions({
      render: lazyRender,
      formatFor: (model) => recallFormatFor(model, isPxpipeSupportedModel),
      profileKeyFor: () => profileHash,
      maxChars: Number(process.env.PXLITE_RECALL_MAX_CHARS ?? 800_000),
      maxImages: Number(process.env.PXLITE_RECALL_SESSION_MAX_IMAGES ?? 60),
    });
    stats.sessionRecall = sessionRecall.stats.claude;
    stats.openCodeSessionRecall = sessionRecall.stats.opencode;
  }

  const proxyConfig = {
    transform: recallOnlyTransformGuard,
    onRequest: (e) => {
      stats.requests += 1;
      try {
        const row = { ...toTrackEvent(e), ...requestCtx.getStore()?.tags };
        log.write(slimEvent(row));
      } catch (err) {
        console.warn(`[pxlite] event log write failed: ${err.message}`);
      }
      if (VERBOSE) {
        const tag = requestCtx.getStore()?.tags?.recall_applied ? 'recall' : (e.info?.reason ?? 'passthrough');
        console.log(`[${new Date().toISOString()}] ${e.method} ${e.path} ${e.status} ${e.durationMs}ms ${tag}`);
      }
    },
  };

  const handlers = {
    default: createProxy({
      ...proxyConfig,
      upstream: process.env.PXLITE_ANTHROPIC_UPSTREAM?.trim() || undefined,
      openAIUpstream: process.env.PXLITE_OPENAI_UPSTREAM?.trim() || undefined,
    }),
    chatgpt: createProxy({
      ...proxyConfig,
      openAIUpstream: process.env.PXLITE_CHATGPT_UPSTREAM?.trim() || 'https://chatgpt.com',
    }),
    opencode: createProxy({
      ...proxyConfig,
      openAIUpstream: process.env.PXLITE_OPENCODE_UPSTREAM?.trim() || 'https://opencode.ai/inference/openai',
    }),
  };

  const [{ CertificateAuthority }, { createWarpHandlers }, { parseRoute }] = await Promise.all([
    core('warp/ca.js'),
    core('warp/connect.js'),
    core('warp/route.js'),
  ]);
  const ca = CertificateAuthority.loadOrCreate(STATE_DIR);
  const to = `http://${HOST}:${PORT}`;
  // Approved OpenCode routes only — Google/Gemini hosts are excluded from CONNECT decryption.
  const routes = [
    'api.anthropic.com/v1/messages*',
    'chatgpt.com/backend-api/codex/responses*',
    'api.openai.com/v1/responses*',
    'opencode.ai/inference/openai/v1/chat/completions*',
    'opencode.ai/inference/openai/v1/responses*',
  ].map((r) => parseRoute(`${r}=${to}`));
  const diverted = new Set();
  const warp = createWarpHandlers({
    routes,
    ca,
    onDivert: (host, p) => {
      if (diverted.has(host)) return;
      diverted.add(host);
      console.log(`[pxlite] connect: diverting ${host}${p}`);
    },
  });
  const connectServer = http.createServer(warp.handleAbsoluteForm);
  connectServer.on('connect', warp.handleConnect);
  connectServer.on('error', (err) => console.error(`[pxlite] connect proxy disabled: ${err.message}`));
  connectServer.listen(CONNECT_PORT, HOST, () => console.log(`[pxlite] HTTPS_PROXY=http://${HOST}:${CONNECT_PORT}  CA=${ca.bundlePath}`));

  const server = http.createServer((req, res) => {
    Promise.resolve()
      .then(async () => {
        if (req.url === '/pxlite/status') {
          const m = process.memoryUsage();
          const body = {
            ...stats,
            models: process.env.PXPIPE_MODELS ?? '(pxpipe default)',
            connect_port: CONNECT_PORT,
            ca_bundle: ca.bundlePath,
            pkg: PKG,
            pid: process.pid,
            pxpipe: version,
            rss_mb: Math.round(m.rss / 1048576),
            heap_mb: Math.round(m.heapUsed / 1048576),
            log: log.file,
            log_bytes: log.size,
          };
          res.setHeader('content-type', 'application/json');
          return void res.end(JSON.stringify(body));
        }
        if (/websocket/i.test(req.headers.upgrade ?? '')) {
          stats.websocketRefused = (stats.websocketRefused ?? 0) + 1;
          res.statusCode = 426;
          return void res.end('pxlite: WebSocket not supported, use HTTP');
        }
        const route = resolveRoute(req.method, req.url, req.headers.host);
        if (!route) {
          stats.rejectedRoutes += 1;
          res.statusCode = 403;
          res.setHeader('content-type', 'application/json');
          return void res.end(JSON.stringify({ error: 'pxlite: route not allowed' }));
        }
        const webReq = await toWebRequest(req, route, { disabled, sessionRecall });
        const compact = Boolean(webReq.pxliteCompact);
        if (compact) stats.compactText = (stats.compactText ?? 0) + 1;
        else if (webReq.pxliteCompactWhere) {
          stats.compactMarkerElsewhere ??= {};
          stats.compactMarkerElsewhere[webReq.pxliteCompactWhere] = (stats.compactMarkerElsewhere[webReq.pxliteCompactWhere] ?? 0) + 1;
        }
        const handler = handlers[route.handlerKey];
        await writeWebResponse(
          await requestCtx.run({ compact, tags: webReq.pxliteTags }, () => handler(webReq)),
          res,
        );
      })
      .catch((err) => {
        console.error('[pxlite] handler error:', err);
        if (!res.headersSent) res.statusCode = 500;
        if (!res.writableEnded) res.end();
      });
  });
  server.on('error', (err) => {
    console.error(err.code === 'EADDRINUSE' ? `[pxlite] port ${PORT} is in use (another pxpipe/pxlite?)` : `[pxlite] ${err.message}`);
    process.exit(2);
  });
  server.listen(PORT, HOST, () => {
    fs.writeFileSync(PID_FILE, String(process.pid));
    console.log(`[pxlite] listening on http://${HOST}:${PORT} (recall-only, pxpipe ${version}${disabled ? ', disabled' : ''}); log ${log.file}`);
  });

  const shutdown = () => {
    if (readPid() === process.pid) fs.rmSync(PID_FILE, { force: true });
    connectServer.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isMainModule()) {
  const cmd = process.argv[2] ?? 'serve';
  if (cmd === 'classify') await classifyCmd(process.argv.slice(3));
  else if (cmd === 'stop') stopCmd();
  else if (cmd === 'status') await statusCmd();
  else if (cmd === 'serve') { await ensureVendor(); await serve(); }
  else if (cmd === 'recall') await (await import('./recall-command.mjs')).recallCmd(process.argv.slice(3));
  else if (cmd === 'sessions') await sessionsCmd(process.argv.slice(3));
  else if (cmd === 'setup') await (await import('./setup.mjs')).setupCmd(process.argv.slice(3), { pxliteMjs: fileURLToPath(import.meta.url), port: PORT, connectPort: CONNECT_PORT, stateDir: STATE_DIR });
  else if (cmd === 'recall-test') await (await import('./recall-test.mjs')).recallTest(process.argv.slice(3));
  else {
    console.error('usage: pxlite [serve|stop|status|classify <file>...|sessions [--all] [words]|recall [words|id]|setup [claude-vscode|codex|opencode|autostart] [--undo] [--yes]|recall-test [--client ...] [--model ...] [--all] [--wait]]');
    process.exit(64);
  }
}
