// `pxlite recall [words|id]`: the same recall as the proxy's, for Claude Code, without the proxy.
// The /recall command runs it; it prints the note and the page files, which Claude opens with Read.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPageRenderer, pageSpacing, recallLines } from './recall-pages.mjs';
import { RECALL_INFO, contextOf, createRecallSessions } from './recall-sessions.mjs';

const PKG = path.join(path.dirname(fileURLToPath(import.meta.url)), 'vendor', 'pxpipe-proxy');
const KEEP_VIEWS = 10;

/**
 * @param {string} query  what the user typed after /recall
 * @param {object} o  sid, dir of the asking session; viewDir for page files; the rest goes to createRecallSessions
 * @returns {Promise<string>} text for the model
 */
export async function recallForClaudeCode(query, { sid, dir, viewDir = path.join(os.homedir(), '.pxpipe', 'recall-view'), ...o }) {
  const words = String(query ?? '').replace(/\s+/g, ' ').trim();
  const render = await createPageRenderer(PKG);
  const sessions = createRecallSessions({
    maxChars: Number(process.env.PXLITE_RECALL_MAX_CHARS ?? 800_000),
    maxImages: Number(process.env.PXLITE_RECALL_SESSION_MAX_IMAGES ?? 60),
    context: async () => (await contextOf({}, new Headers({ 'x-claude-code-session-id': sid }))) ?? { client: 'claude', sid, dir, projectId: null },
    render: (text, model) => render(recallLines(text), pageSpacing(model)),
    ...o,
  });
  const ask = { model: 'claude', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: `recall ${words}`.trim() }] }] };
  const out = await sessions.apply(ask, new Headers(), 'responses');
  if (!out) return 'Recall failed: the earlier session could not be read. Tell the user.';
  const blocks = out.input[0].content.slice(0, -1);
  if (out[RECALL_INFO].status !== 'injected') return blocks.map((b) => b.text).join('\n');

  const folder = path.join(viewDir, crypto.createHash('sha256').update(`${sid}\0${words}`).digest('hex').slice(0, 8));
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  let n = 0;
  const lines = blocks.slice(0, -1).map((b) => {
    if (b.type === 'input_text') return b.text;
    const file = path.join(folder, `${String(++n).padStart(2, '0')}.png`);
    fs.writeFileSync(file, Buffer.from(b.image_url.split(',')[1], 'base64'), { mode: 0o600 });
    return file;
  });
  const old = fs.readdirSync(viewDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^[0-9a-f]{8}$/.test(e.name))
    .map((e) => ({ dir: path.join(viewDir, e.name), at: fs.statSync(path.join(viewDir, e.name)).mtimeMs }))
    .sort((a, b) => b.at - a.at)
    .slice(KEEP_VIEWS);
  for (const v of old) fs.rmSync(v.dir, { recursive: true, force: true });
  return [
    lines[0],
    '',
    `The images are the ${n} page file(s) below. Open all of them now with the Read tool, every page, in order, with all Read calls in one message.`,
    ...lines.slice(1),
    '',
    'Then reply in one or two sentences: which session was loaded and what it was last working on, and ask what to do next.',
  ].join('\n');
}

export async function recallCmd(args) {
  const sid = process.env.CLAUDE_CODE_SESSION_ID;
  if (!sid) throw new Error('pxlite recall runs inside Claude Code only (CLAUDE_CODE_SESSION_ID is not set)');
  console.log(await recallForClaudeCode(args.join(' '), { sid, dir: process.cwd() }));
}
