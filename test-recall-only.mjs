// TDD verification suite for pxlite Recall-Only mode (T1-T5 mock, security, faults).
// Runs entirely offline against mock upstreams and a fake OpenCode CLI script in a temp HOME.
// Never touches global config, live proxy, Antigravity, or external networks.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VENDOR = path.join(HERE, 'vendor', 'pxpipe-proxy');
const SKIP = fs.existsSync(path.join(VENDOR, 'package.json')) ? false : 'vendor/ not built';

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

/**
 * Create a fake OpenCode CLI wrapper (.cmd on Windows, sh on POSIX) backed by a JSON fixture file.
 * Also counts every invocation so T1 can prove zero CLI calls on normal traffic.
 */
function createMockOpenCodeCli(tmpDir, fixture) {
  const dataFile = path.join(tmpDir, 'mock-oc-data.json');
  const logFile = path.join(tmpDir, 'mock-oc-calls.jsonl');
  const scriptFile = path.join(tmpDir, 'mock-oc-cli.mjs');
  fs.writeFileSync(dataFile, JSON.stringify(fixture));
  fs.writeFileSync(
    scriptFile,
    `import fs from 'node:fs';
const args = process.argv.slice(2);
const route = args[2] ?? '';
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, ts: Date.now() }) + '\\n');
const db = JSON.parse(fs.readFileSync(${JSON.stringify(dataFile)}, 'utf8'));
if (db.offline) { process.stderr.write('opencode offline\\n'); process.exit(1); }
const u = new URL('http://local' + route);
if (u.pathname === '/api/session') {
  const dir = u.searchParams.get('directory');
  const list = Object.values(db.sessions || {}).filter(s => !s.parentID && (!dir || s.location?.directory === dir));
  process.stdout.write(JSON.stringify({ data: list }));
  process.exit(0);
}
let m = /^\\/api\\/session\\/([^/]+)$/.exec(u.pathname);
if (m) {
  const id = decodeURIComponent(m[1]);
  const s = (db.sessions || {})[id];
  if (!s) { process.stderr.write('not found\\n'); process.exit(1); }
  process.stdout.write(JSON.stringify({ data: s }));
  process.exit(0);
}
m = /^\\/api\\/session\\/([^/]+)\\/message$/.exec(u.pathname);
if (m) {
  const id = decodeURIComponent(m[1]);
  const msgs = (db.messages || {})[id] || [];
  const limit = Number(u.searchParams.get('limit') || 200);
  const cursor = u.searchParams.get('cursor');
  // Messages stored oldest->newest; API returns newest->oldest page when order=desc.
  const desc = [...msgs].reverse();
  const offset = cursor ? Number(cursor) : 0;
  const slice = desc.slice(offset, offset + limit);
  const next = offset + limit < desc.length ? String(offset + limit) : undefined;
  process.stdout.write(JSON.stringify({ data: slice, ...(next ? { cursor: { next } } : {}) }));
  process.exit(0);
}
process.stderr.write('unknown route: ' + route + '\\n');
process.exit(1);
`,
  );
  return {
    cliPath: scriptFile,
    dataFile,
    setData: (next) => fs.writeFileSync(dataFile, JSON.stringify(next)),
    readCalls: () =>
      fs.existsSync(logFile)
        ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
        : [],
  };
}

/**
 * Start a real `pxlite.mjs serve` subprocess isolated to a temp HOME with mock upstreams.
 */
async function startRecallOnlyServe(t, opts = {}) {
  const tmp = opts.tmp ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pxlite-ro-'));
  const home = opts.home ?? path.join(tmp, 'home');
  fs.mkdirSync(home, { recursive: true });

  const cfgDir = path.join(home, '.config', 'pxpipe');
  fs.mkdirSync(cfgDir, { recursive: true });
  const testConfig = opts.config ?? {
    models: [
      'claude-fable-5',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'gemini',
      'gpt-6.1-sol',
      'gpt-6.1-terra',
      'deepseek',
      'gpt-6.2-sol',
      'gpt-6.2-astra',
      'gpt-6.3-astra',
    ],
    gptProfiles: JSON.parse(fs.readFileSync(path.join(HERE, 'config.default.json'), 'utf8')).gptProfiles,
  };
  fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify(testConfig));

  const fetchFixture = path.join(tmp, 'offline-fetch.mjs');
  fs.writeFileSync(
    fetchFixture,
    `const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const u = new URL(raw);
  if (u.hostname === 'api.openai.com' || u.hostname === 'chatgpt.com' || u.hostname === 'api.anthropic.com' || u.hostname === 'opencode.ai' || u.hostname.endsWith('googleapis.com')) {
    const h = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    h.set('x-test-orig-origin', u.origin);
    return nativeFetch(new URL(u.pathname + u.search, process.env.PXLITE_TEST_UPSTREAM), { ...init, headers: h });
  }
  return nativeFetch(input, init);
};
`,
  );

  const seen = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      const entry = {
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        rawBody,
        sha256: sha256(rawBody),
      };
      seen.push(entry);
      if (opts.upstreamHandler) {
        return void opts.upstreamHandler(req, res, entry, seen.length);
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, n: seen.length }));
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = upstream.address().port;

  const mockCli = opts.mockCli ?? createMockOpenCodeCli(tmp, opts.ocFixture ?? { sessions: {}, messages: {} });
  const port = await freePort();
  const connectPort = await freePort();

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PORT: String(port),
    PXLITE_CONNECT_PORT: String(connectPort),
    PXLITE_ANTHROPIC_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
    PXLITE_OPENCODE_UPSTREAM: `http://127.0.0.1:${upstreamPort}/inference/openai`,
    PXLITE_TEST_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
    PXLITE_OPENCODE_CLI: mockCli.cliPath,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${pathToFileURL(fetchFixture).href}`].filter(Boolean).join(' '),
    ...(opts.extraEnv ?? {}),
  };
  delete env.PXPIPE_LOG;
  delete env.PXPIPE_PKG;
  delete env.PXPIPE_MODELS;
  delete env.PXPIPE_GPT_PROFILES;
  if (opts.extraEnv && 'PXPIPE_MODELS' in opts.extraEnv) env.PXPIPE_MODELS = opts.extraEnv.PXPIPE_MODELS;

  const child = spawn(process.execPath, [path.join(HERE, 'pxlite.mjs'), 'serve'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => (logs += d));
  child.stderr.on('data', (d) => (logs += d));

  const stop = async () => {
    const exited =
      child.exitCode !== null || child.signalCode !== null
        ? Promise.resolve()
        : new Promise((resolve) => child.once('exit', resolve));
    child.kill();
    upstream.close();
    await Promise.race([exited, sleep(5000)]);
  };

  t.after(async () => {
    await stop();
    if (!opts.keepTmp) {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  const base = `http://127.0.0.1:${port}`;
  let status = null;
  for (let i = 0; i < 100 && !status; i++) {
    if (child.exitCode !== null) assert.fail(`pxlite exited ${child.exitCode}:\n${logs}`);
    try {
      status = await (await fetch(`${base}/pxlite/status`)).json();
    } catch {
      await sleep(100);
    }
  }
  assert.ok(status, `pxlite serve did not start:\n${logs}`);
  return { base, port, connectPort, home, tmp, seen, status, mockCli, stop, getLogs: () => logs };
}

const readEvents = (home) => {
  const file = path.join(home, '.pxpipe', 'events.jsonl');
  return fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
};

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

// ---------------------------------------------------------------------------
// T1: Normal long chat with repetitive tool outputs, images, errors, subagent
//     turns and legacy compression env flags -> ZERO compression, byte-exact.
// ---------------------------------------------------------------------------
test('T1: long normal requests pass byte-for-byte unchanged across all OpenCode routes even with legacy compression flags', { skip: SKIP }, async (t) => {
  const { base, seen, mockCli } = await startRecallOnlyServe(t, {
    extraEnv: {
      PXLITE_COMPACT_IMAGES: '1',
      PXLITE_DEDUPE_TAGS: 'browser_instruction',
      PXLITE_TOOL_COLLAPSE: '1',
      PXLITE_GPT_CHECKPOINT_CHUNK: '50',
    },
  });

  const st = await (await fetch(`${base}/pxlite/status`)).json();
  assert.equal(st.compressed, 0);

  const repeatedBI = '<browser_instruction>\n' + 'Repeat block '.repeat(250) + '\n</browser_instruction>';
  const bigToolOut = 'Build check passed.\n'.repeat(300);

  // 1. Anthropic Messages (long history, repeated blocks, tool_result, user image, cache_control, thinking)
  const claudeMessages = [
    {
      role: 'user',
      content: [
        { type: 'text', text: repeatedBI },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: TINY_PNG_B64 } },
        { type: 'text', text: 'inspect workspace' },
      ],
    },
  ];
  for (let i = 0; i < 45; i++) {
    claudeMessages.push(
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: `step ${i}`, signature: `sig_${i}` },
          { type: 'tool_use', id: `tu_${i}`, name: 'Bash', input: { command: `echo ${i}` } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: `tu_${i}`, content: bigToolOut, is_error: i === 10 },
          ...(i === 5 ? [{ type: 'text', text: repeatedBI }] : []),
        ],
      },
    );
  }
  claudeMessages.at(-1).content.at(-1).cache_control = { type: 'ephemeral' };
  const claudeBody = Buffer.from(
    JSON.stringify(
      {
        model: 'claude-opus-5-5',
        max_tokens: 4096,
        system: [{ type: 'text', text: 'You are HarnessFlow. ' + 'S'.repeat(3000), cache_control: { type: 'ephemeral' } }],
        tools: [{ name: 'Bash', input_schema: { type: 'object' } }],
        tool_choice: { type: 'auto' },
        messages: claudeMessages,
      },
      null,
      2,
    ) + '\n',
  );

  // 2. OpenAI Responses + Codex Responses (long tool outputs, reasoning encrypted_content, explicit cache anchor)
  const responsesInput = [
    {
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: 'run suite', prompt_cache_breakpoint: { mode: 'explicit' } },
        { type: 'input_image', image_url: `data:image/png;base64,${TINY_PNG_B64}` },
      ],
    },
  ];
  for (let i = 0; i < 45; i++) {
    responsesInput.push(
      { type: 'reasoning', id: `rs_${i}`, summary: [], encrypted_content: `ENC_${i}` },
      { type: 'function_call', call_id: `fc_${i}`, name: 'shell', arguments: '{"command":"npm test"}' },
      { type: 'function_call_output', call_id: `fc_${i}`, output: bigToolOut },
    );
  }
  const responsesBody = Buffer.from(
    JSON.stringify(
      {
        model: 'gpt-6.3-astra',
        prompt_cache_key: 'ses_normal_01',
        prompt_cache_options: { mode: 'explicit' },
        tools: [{ type: 'function', name: 'shell', parameters: { type: 'object' } }],
        tool_choice: 'auto',
        parallel_tool_calls: true,
        input: responsesInput,
      },
      null,
      2,
    ) + '\n',
  );

  // 3. OpenCode Chat Completions (deepseek)
  const chatMessages = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'check code' }];
  for (let i = 0; i < 40; i++) {
    chatMessages.push(
      { role: 'assistant', tool_calls: [{ id: `c_${i}`, type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: `c_${i}`, content: bigToolOut },
    );
  }
  const chatBody = Buffer.from(
    JSON.stringify(
      {
        model: 'deepseek',
        tools: [{ type: 'function', function: { name: 'read', parameters: {} } }],
        tool_choice: 'auto',
        parallel_tool_calls: true,
        messages: chatMessages,
      },
      null,
      2,
    ) + '\n',
  );

  const cases = [
    { route: '/v1/messages', body: claudeBody, headers: { 'x-api-key': 'k', 'anthropic-version': '2023-06-01', 'x-opencode-session-id': 'ses_normal_01' } },
    { route: '/v1/responses', body: responsesBody, headers: { authorization: 'Bearer sk-test', 'x-opencode-session-id': 'ses_normal_01' } },
    { route: '/backend-api/codex/responses', body: responsesBody, headers: { authorization: 'Bearer eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0.sig', 'x-opencode-session-id': 'ses_normal_01' } },
    { route: '/inference/openai/v1/chat/completions', body: chatBody, headers: { authorization: 'Bearer oc-test', 'x-opencode-session-id': 'ses_normal_01' } },
    { route: '/inference/openai/v1/responses', body: responsesBody, headers: { authorization: 'Bearer oc-test', 'x-opencode-session-id': 'ses_normal_01' } },
  ];

  for (const c of cases) {
    const before = seen.length;
    const res = await fetch(base + c.route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...c.headers },
      body: c.body,
    });
    assert.equal(res.status, 200, c.route);
    await res.text();
    assert.equal(seen.length, before + 1, `${c.route}: expected exactly 1 upstream request`);
    const got = seen.at(-1);
    assert.equal(got.sha256, sha256(c.body), `${c.route}: upstream bytes mutated!`);
    assert.equal(got.headers['x-pxpipe-bypass'], undefined, `${c.route}: bypass header leaked upstream`);
  }

  assert.equal(mockCli.readCalls().length, 0, 'normal traffic must never call OpenCode CLI');
  const stAfter = await (await fetch(`${base}/pxlite/status`)).json();
  assert.equal(stAfter.mode, 'recall-only');
  assert.equal(stAfter.compressed, 0);
  assert.equal(stAfter.requests, cases.length);
});

// ---------------------------------------------------------------------------
// T2: Compaction requests & post-compaction summaries -> ZERO auto-recall,
//     ZERO mutation, even when summary or earlier turns contain "recall".
// ---------------------------------------------------------------------------
test('T2: compaction requests and post-compaction summaries never trigger auto-recall or mutation', { skip: SKIP }, async (t) => {
  const dir = 'D:\\PROJ_T2';
  const { base, seen, mockCli } = await startRecallOnlyServe(t, {
    ocFixture: {
      sessions: {
        ses_cur: { id: 'ses_cur', title: 'current', location: { directory: dir }, time: { updated: 200 } },
        ses_old: { id: 'ses_old', title: 'vault', location: { directory: dir }, time: { updated: 100 } },
      },
      messages: {
        ses_old: [{ id: 'm1', type: 'user', text: 'OLD_SECRET_999' }, { id: 'm2', type: 'assistant', content: [{ type: 'text', text: 'ok' }] }],
      },
    },
  });

  // 2a. Compaction request on GPT Responses even when history contains a recall user turn
  const compactGpt = Buffer.from(
    JSON.stringify({
      model: 'gpt-6.1-sol',
      instructions: 'Your task is to create a detailed summary of this conversation.',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'recall vault' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] },
      ],
    }),
  );
  let res = await fetch(`${base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer sk-test', 'x-opencode-session-id': 'ses_cur' },
    body: compactGpt,
  });
  assert.equal(res.status, 200);
  await res.text();
  assert.equal(seen.at(-1).sha256, sha256(compactGpt), 'GPT compaction request must pass byte-for-byte');

  // 2b. Compaction request on Anthropic Messages
  const compactClaude = Buffer.from(
    JSON.stringify({
      model: 'claude-opus-5-5',
      max_tokens: 1024,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'recall vault' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'loaded' }] },
        { role: 'user', content: [{ type: 'text', text: 'Your task is to create a detailed summary of the conversation so far.' }] },
      ],
    }),
  );
  res = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'k', 'anthropic-version': '2023-06-01', 'x-opencode-session-id': 'ses_cur' },
    body: compactClaude,
  });
  assert.equal(res.status, 200);
  await res.text();
  assert.equal(seen.at(-1).sha256, sha256(compactClaude), 'Claude compaction request must pass byte-for-byte');

  // 2c. Multi-turn GPT session followed by native compaction (vanished turns + summary mentioning "recall").
  // Baseline auto-recall (recall.mjs) snapshots the earlier turns and injects recall images here; recall-only must NOT.
  const preCompactInput = [];
  for (let i = 0; i < 6; i++) {
    preCompactInput.push(
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: `Turn ${i}: discuss architecture details ${'detail '.repeat(80)}` }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `Reply ${i}: confirmed plan ${'decision '.repeat(80)}` }] },
    );
  }
  const preCompactBody = Buffer.from(JSON.stringify({ model: 'gpt-6.1-sol', prompt_cache_key: 'ses_cur', input: preCompactInput }));
  res = await fetch(`${base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer sk-test', 'x-opencode-session-id': 'ses_cur' },
    body: preCompactBody,
  });
  assert.equal(res.status, 200);
  await res.text();

  const postCompactSummary = Buffer.from(
    JSON.stringify({
      model: 'gpt-6.1-sol',
      prompt_cache_key: 'ses_cur',
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'This session is being continued from a previous conversation. Earlier the user typed:\nrecall vault\nContinue implementing feature X.' }],
        },
        preCompactInput.at(-2),
        preCompactInput.at(-1),
      ],
    }),
  );
  res = await fetch(`${base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer sk-test', 'x-opencode-session-id': 'ses_cur' },
    body: postCompactSummary,
  });
  assert.equal(res.status, 200);
  await res.text();
  assert.equal(seen.at(-1).sha256, sha256(postCompactSummary), 'post-compaction summary must never trigger auto-recall');
  assert.equal(mockCli.readCalls().length, 0, 'compaction / summary must not query OpenCode CLI');
});

// ---------------------------------------------------------------------------
// T4: Gzip/br/unknown encoding, SSE abort, 401/429/5xx, route & host security,
//     Google rejection, client bypass opt-out, offline CLI / corrupt pin faults.
// ---------------------------------------------------------------------------
test('T4: encodings, error codes, SSE abort, client opt-out, route/host allowlist, and Google rejection', { skip: SKIP }, async (t) => {
  const dir = 'D:\\PROJ_T4';
  let upstreamMode = 'ok';
  let sseAbortedUpstream = false;

  const { base, seen, mockCli } = await startRecallOnlyServe(t, {
    ocFixture: {
      sessions: {
        ses_cur: { id: 'ses_cur', title: 'cur', location: { directory: dir }, time: { updated: 20 } },
        ses_src: { id: 'ses_src', title: 'alpha', location: { directory: dir }, time: { updated: 10 } },
      },
      messages: {
        ses_src: [
          { id: 'u1', type: 'user', text: 'CANARY_T4_VIET_Đà_Nẵng_68042' },
          { id: 'a1', type: 'assistant', content: [{ type: 'text', text: 'ack' }] },
        ],
      },
    },
    upstreamHandler: (req, res) => {
      if (upstreamMode === '429') {
        res.statusCode = 429;
        res.setHeader('retry-after', '7');
        res.setHeader('content-type', 'application/json');
        return void res.end(JSON.stringify({ error: { message: 'rate limited' } }));
      }
      if (upstreamMode === '401') {
        res.statusCode = 401;
        res.setHeader('content-type', 'application/json');
        return void res.end(JSON.stringify({ error: { message: 'bad key' } }));
      }
      if (upstreamMode === '503') {
        res.statusCode = 503;
        res.setHeader('content-type', 'application/json');
        return void res.end(JSON.stringify({ error: { message: 'overloaded' } }));
      }
      if (upstreamMode === 'sse') {
        res.setHeader('content-type', 'text/event-stream');
        res.write('event: ping\ndata: {"n":1}\n\n');
        const iv = setInterval(() => {
          if (!res.writableEnded) res.write('event: ping\ndata: {"n":2}\n\n');
        }, 50);
        res.on('close', () => {
          clearInterval(iv);
          sseAbortedUpstream = true;
        });
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
    },
  });

  // 4a. Gzip & Brotli normal requests keep exact compressed bytes and content-encoding
  const plainNormal = Buffer.from(JSON.stringify({ model: 'gpt-6.3-astra', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello compressed' }] }] }, null, 2));
  for (const [enc, fn] of [['gzip', zlib.gzipSync], ['br', zlib.brotliCompressSync]]) {
    const compressed = fn(plainNormal);
    const res = await fetch(`${base}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-encoding': enc, authorization: 'Bearer sk-t', 'x-opencode-session-id': 'ses_cur' },
      body: compressed,
    });
    assert.equal(res.status, 200, enc);
    await res.text();
    assert.equal(seen.at(-1).headers['content-encoding'], enc, `${enc}: content-encoding must stay intact`);
    assert.equal(seen.at(-1).sha256, sha256(compressed), `${enc}: compressed bytes must pass untouched`);
  }

  // 4b. Gzip request WITH recall command -> decoded, recall attached, re-serialized cleanly with encoding removed
  const gzipRecall = zlib.gzipSync(Buffer.from(JSON.stringify({ model: 'gpt-6.3-astra', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'recall ses_src' }] }] })));
  let res = await fetch(`${base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', authorization: 'Bearer sk-t', 'x-opencode-session-id': 'ses_cur' },
    body: gzipRecall,
  });
  assert.equal(res.status, 200);
  await res.text();
  assert.equal(seen.at(-1).headers['content-encoding'], undefined, 'encoding must be cleared after recall rewrite');
  const rewritten = JSON.parse(seen.at(-1).rawBody.toString('utf8'));
  assert.ok(rewritten.input[0].content.some((p) => p.type === 'input_image'), 'gzip recall request must attach PNG');

  // 4c. Unknown encoding & corrupt gzip pass raw bytes without crashing
  const unknownBytes = Buffer.from('opaque-lz4-payload');
  res = await fetch(`${base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-encoding': 'x-custom-lz4', authorization: 'Bearer sk-t' },
    body: unknownBytes,
  });
  assert.equal(res.status, 200);
  await res.text();
  assert.equal(seen.at(-1).headers['content-encoding'], 'x-custom-lz4');
  assert.equal(seen.at(-1).sha256, sha256(unknownBytes));

  const corruptGzip = Buffer.from('not-valid-gzip-bytes');
  res = await fetch(`${base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', authorization: 'Bearer sk-t' },
    body: corruptGzip,
  });
  assert.equal(res.status, 200);
  await res.text();
  assert.equal(seen.at(-1).headers['content-encoding'], 'gzip');
  assert.equal(seen.at(-1).sha256, sha256(corruptGzip));

  // 4d. Client opt-out (x-pxpipe-bypass: 1) skips recall completely and strips header upstream
  const optOutBody = Buffer.from(JSON.stringify({ model: 'gpt-6.3-astra', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'recall ses_src' }] }] }));
  res = await fetch(`${base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pxpipe-bypass': '1', authorization: 'Bearer sk-t', 'x-opencode-session-id': 'ses_cur' },
    body: optOutBody,
  });
  assert.equal(res.status, 200);
  await res.text();
  assert.equal(seen.at(-1).sha256, sha256(optOutBody), 'client opt-out must skip recall');
  assert.equal(seen.at(-1).headers['x-pxpipe-bypass'], undefined);

  // 4e. 401 / 429 (retry-after) / 503 preserved with single upstream request
  for (const code of ['401', '429', '503']) {
    upstreamMode = code;
    const before = seen.length;
    res = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'k', 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, Number(code));
    if (code === '429') assert.equal(res.headers.get('retry-after'), '7');
    await res.text();
    assert.equal(seen.length, before + 1, `${code}: must not retry or multiply upstream requests`);
  }

  // 4f. SSE mid-stream client abort cancels cleanly without crash
  upstreamMode = 'sse';
  const ac = new AbortController();
  const sseRes = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'k', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 8, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    signal: ac.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const firstChunk = await reader.read();
  assert.ok(!firstChunk.done);
  ac.abort();
  await reader.cancel().catch(() => {});
  await sleep(150);
  assert.equal(sseAbortedUpstream, true, 'aborting SSE client must propagate cancel upstream');

  // 4g. Google paths and unknown/mismatched Host headers rejected locally with 403 and ZERO upstream call
  upstreamMode = 'ok';
  const beforeSec = seen.length;
  const blocked = [
    { path: '/v1internal:generateContent', host: undefined },
    { path: '/v1internal:streamGenerateContent', host: undefined },
    { path: '/v1beta/models/gemini-2.5-pro:generateContent', host: undefined },
    { path: '/google-ai-studio/v1beta/models/gemini:generateContent', host: undefined },
    { path: '/v1/messages', host: 'generativelanguage.googleapis.com' },
    { path: '/v1/messages', host: 'api.openai.com' },
    { path: '/v1/responses', host: 'api.anthropic.com' },
    { path: '/v1/messages', host: 'evil.example.com' },
  ];
  for (const b of blocked) {
    const statusCode = await new Promise((resolve, reject) => {
      const u = new URL(base + b.path);
      const req = http.request(
        {
          hostname: u.hostname,
          port: u.port,
          path: u.pathname,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(b.host ? { host: b.host } : {}),
          },
        },
        (r) => {
          r.resume();
          r.on('end', () => resolve(r.statusCode));
        },
      );
      req.on('error', reject);
      req.end('{}');
    });
    assert.equal(statusCode, 403, `expected 403 for host=${b.host ?? 'loopback'} path=${b.path}`);
  }
  assert.equal(seen.length, beforeSec, 'rejected routes must NEVER reach upstream');

  // 4h. Offline OpenCode CLI fails open (original payload forwarded, no crash)
  mockCli.setData({ offline: true });
  const offlineBody = Buffer.from(JSON.stringify({ model: 'gpt-6.3-astra', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'recall ses_src' }] }] }));
  res = await fetch(`${base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer sk-t', 'x-opencode-session-id': 'ses_cur' },
    body: offlineBody,
  });
  assert.equal(res.status, 200);
  await res.text();
  assert.equal(seen.at(-1).sha256, sha256(offlineBody), 'offline CLI must fail open with original bytes');
});

// ---------------------------------------------------------------------------
// T4-guard: Prove fail-closed transform guard catches missing bypass header
// ---------------------------------------------------------------------------
test('T4-guard: fail-closed transform guard throws if bypass header is missing', { skip: SKIP }, async () => {
  // Run in a short child process so importing pxlite.mjs cannot interfere with the test runner.
  const code = `
    import assert from 'node:assert/strict';
    import { pathToFileURL } from 'node:url';
    const { createProxy } = await import(pathToFileURL(${JSON.stringify(path.join(VENDOR, 'dist', 'core', 'proxy.js'))}).href);
    const mod = await import(pathToFileURL(${JSON.stringify(path.join(HERE, 'pxlite.mjs'))}).href);
    assert.equal(typeof mod.recallOnlyTransformGuard, 'function', 'pxlite.mjs must export recallOnlyTransformGuard');
    let upstreamCalls = 0;
    globalThis.fetch = async () => { upstreamCalls++; return new Response('{"ok":true}', { status: 200 }); };
    const proxy = createProxy({ transform: mod.recallOnlyTransformGuard });
    const reqNoBypass = new Request('http://localhost/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'k' },
      body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }),
    });
    const res = await proxy(reqNoBypass);
    assert.equal(res.status, 502, 'missing bypass header must fail closed with 502, never compress');
    assert.equal(upstreamCalls, 0, 'guard failure must not forward compressed body upstream');
  `;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'px-guard-'));
  try {
    const out = await new Promise((resolve) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
        env: { ...process.env, HOME: tmp, USERPROFILE: tmp, PORT: '0', PXLITE_CONNECT_PORT: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (d) => (stderr += d));
      child.on('exit', (exitCode) => resolve({ exitCode, stderr }));
    });
    assert.equal(out.exitCode, 0, `guard child failed:\n${out.stderr}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T5 (Mock Matrix): All 9 OpenCode models with unique canary + restart pin +
//     follow-up tool turn + deepseek text-mode + zero canary leakage in logs.
// ---------------------------------------------------------------------------
test('T5 (mock matrix): all 9 OpenCode models pass control, recall-by-ID, tools, restart pin, and log hygiene', { skip: SKIP }, async (t) => {
  const dir = 'D:\\PROJ_T5';
  const CANARY = 'CANARY-ĐÀ-NẴNG-948271-C:\\repo\\alpha.ts';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pxlite-t5-'));
  const home = path.join(tmp, 'home');
  const ocFixture = {
    sessions: {
      ses_dest: { id: 'ses_dest', title: 'dest', projectID: 'proj_t5', location: { directory: dir }, time: { updated: 200 } },
      ses_source01: { id: 'ses_source01', title: 'source canary', projectID: 'proj_t5', location: { directory: dir }, time: { updated: 100 } },
    },
    messages: {
      ses_dest: [{ id: 'msg_dest_1', type: 'user', text: 'recall ses_source01' }],
      ses_source01: [
        { id: 'msg_src_1', type: 'user', text: `Remember token ${CANARY}` },
        { id: 'msg_src_2', type: 'assistant', content: [{ type: 'text', text: `Stored ${CANARY}` }] },
      ],
    },
  };

  const srv = await startRecallOnlyServe(t, { tmp, home, ocFixture, keepTmp: true });

  const matrix = [
    { model: 'claude-fable-5', route: '/v1/messages', wire: 'messages', expectFormat: 'image' },
    { model: 'claude-opus-5-5', route: '/v1/messages', wire: 'messages', expectFormat: 'image' },
    { model: 'claude-sonnet-5-5', route: '/v1/messages', wire: 'messages', expectFormat: 'image' },
    { model: 'gpt-6.1-sol', route: '/v1/responses', wire: 'responses', expectFormat: 'image' },
    { model: 'gpt-6.1-terra', route: '/backend-api/codex/responses', wire: 'responses', expectFormat: 'image' },
    { model: 'gpt-6.2-sol', route: '/v1/responses', wire: 'responses', expectFormat: 'image' },
    { model: 'gpt-6.2-astra', route: '/backend-api/codex/responses', wire: 'responses', expectFormat: 'image' },
    { model: 'gpt-6.3-astra', route: '/v1/responses', wire: 'responses', expectFormat: 'image' },
    { model: 'deepseek', route: '/inference/openai/v1/chat/completions', wire: 'chat', expectFormat: 'text' },
  ];

  const makePayload = (m, userText, followUp = false) => {
    if (m.wire === 'messages') {
      const messages = [{ role: 'user', content: [{ type: 'text', text: userText }] }];
      if (followUp) messages.push({ role: 'assistant', content: [{ type: 'text', text: 'loaded' }] }, { role: 'user', content: [{ type: 'text', text: 'read file' }] });
      return { model: m.model, max_tokens: 100, tools: [{ name: 'Read', input_schema: { type: 'object' } }], tool_choice: { type: 'auto' }, messages };
    }
    if (m.wire === 'responses') {
      const input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: userText }] }];
      if (followUp) input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'loaded' }] }, { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'read file' }] });
      return { model: m.model, tools: [{ type: 'function', name: 'read', parameters: { type: 'object' } }], tool_choice: 'auto', parallel_tool_calls: true, input };
    }
    const messages = [{ role: 'user', content: [{ type: 'text', text: userText }] }];
    if (followUp) messages.push({ role: 'assistant', content: 'loaded' }, { role: 'user', content: 'read file' });
    return { model: m.model, tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }], tool_choice: 'auto', parallel_tool_calls: true, messages };
  };

  const authFor = (wire) =>
    wire === 'messages'
      ? { 'x-api-key': 'k', 'anthropic-version': '2023-06-01' }
      : { authorization: 'Bearer sk-test' };

  for (const m of matrix) {
    // Control (no recall): byte-exact and no canary
    const ctrlBytes = Buffer.from(JSON.stringify(makePayload(m, 'what is the canary?')));
    let res = await fetch(srv.base + m.route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authFor(m.wire), 'x-opencode-session-id': 'ses_dest' },
      body: ctrlBytes,
    });
    assert.equal(res.status, 200, `${m.model} control`);
    await res.text();
    assert.equal(srv.seen.at(-1).sha256, sha256(ctrlBytes), `${m.model}: control bytes mutated`);

    // Recall by ID
    const recallBytes = Buffer.from(JSON.stringify(makePayload(m, 'recall ses_source01')));
    res = await fetch(srv.base + m.route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authFor(m.wire), 'x-opencode-session-id': 'ses_dest' },
      body: recallBytes,
    });
    assert.equal(res.status, 200, `${m.model} recall`);
    await res.text();
    const out = JSON.parse(srv.seen.at(-1).rawBody.toString('utf8'));
    assert.ok(Array.isArray(out.tools) && out.tools.length === 1, `${m.model}: tools lost`);
    assert.deepEqual(out.tool_choice, m.wire === 'messages' ? { type: 'auto' } : 'auto', `${m.model}: tool_choice mutated`);
    if (m.wire !== 'messages') assert.equal(out.parallel_tool_calls, true, `${m.model}: parallel_tool_calls lost`);

    const content = m.wire === 'responses' ? out.input[0].content : out.messages[0].content;
    if (m.expectFormat === 'image') {
      const imgBlock = content.find((p) => p.type === 'image' || p.type === 'input_image' || p.type === 'image_url');
      assert.ok(imgBlock, `${m.model}: expected PNG recall attachment`);
      const b64 = imgBlock.source?.data ?? (imgBlock.image_url?.url ?? imgBlock.image_url).split(',')[1];
      assert.deepEqual(Buffer.from(b64, 'base64').subarray(0, 8), PNG_MAGIC, `${m.model}: invalid PNG header`);
    } else {
      assert.ok(!content.some((p) => p.type === 'image_url' || p.type === 'input_image' || p.type === 'image'), `${m.model}: text-mode must not attach images`);
      const joined = content.map((p) => p.text ?? '').join('\n');
      assert.ok(joined.includes(CANARY), `${m.model}: text-mode recall must carry verbatim canary`);
    }

    // Follow-up read-only tool turn keeps recall stable and tools intact
    const followBytes = Buffer.from(JSON.stringify(makePayload(m, 'recall ses_source01', true)));
    res = await fetch(srv.base + m.route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authFor(m.wire), 'x-opencode-session-id': 'ses_dest' },
      body: followBytes,
    });
    assert.equal(res.status, 200, `${m.model} follow-up`);
    await res.text();
    const followOut = JSON.parse(srv.seen.at(-1).rawBody.toString('utf8'));
    assert.ok(Array.isArray(followOut.tools) && followOut.tools.length === 1);
    assert.deepEqual(followOut.tool_choice, m.wire === 'messages' ? { type: 'auto' } : 'auto');
  }

  // Restart proxy with the same HOME -> pin survives across restart without re-reading source messages
  await srv.stop();
  const srv2 = await startRecallOnlyServe(t, { tmp, home, ocFixture, keepTmp: false });
  const beforeRestartCalls = srv2.mockCli.readCalls().length;
  const resAfter = await fetch(`${srv2.base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer sk-test', 'x-opencode-session-id': 'ses_dest' },
    body: JSON.stringify(makePayload(matrix[7], 'recall ses_source01')),
  });
  assert.equal(resAfter.status, 200);
  await resAfter.text();
  const afterOut = JSON.parse(srv2.seen.at(-1).rawBody.toString('utf8'));
  assert.ok(afterOut.input[0].content.some((p) => p.type === 'input_image'), 'pin must survive across proxy restart');
  const restartCalls = srv2.mockCli.readCalls().slice(beforeRestartCalls);
  assert.ok(!restartCalls.some((c) => c.args[2]?.includes('/ses_source01/message')), 'restart pin hit must not re-read full source messages');

  // Verify zero canary text or auth token leaked into events.jsonl
  await sleep(150);
  const eventsRaw = fs.readFileSync(path.join(home, '.pxpipe', 'events.jsonl'), 'utf8');
  assert.ok(!eventsRaw.includes(CANARY), 'canary text must NEVER leak into events.jsonl');
  assert.ok(!eventsRaw.includes('Bearer sk-test'), 'auth token must NEVER leak into events.jsonl');
  const events = readEvents(home);
  assert.ok(events.some((e) => e.recall_applied === true));
});
