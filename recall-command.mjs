// `pxlite recall [words|id]`: what /recall runs in Claude Code and OpenCode.
// Prints the recall note and the page files, which the model opens with its own Read tool.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCodeModel } from './recall-opencode-session.mjs';
import { createPageRenderer, pageSpacing, recallLines } from './recall-pages.mjs';
import { claudeModel } from './recall-session.mjs';
import { RECALL_INFO, contextOf, createRecallSessions, findClaudeTranscript } from './recall-sessions.mjs';

const KEEP_VIEWS = 10;

/** Page size, spacing and reading accuracy were measured on Claude only, so no other model gets pages. */
export const isClaude = (model) => /(?:^|[^a-z])(?:claude|opus|sonnet|haiku|fable)(?![a-z])/i.test(String(model ?? ''));

/**
 * The session that runs the command, from the variables its shell tool sets. OpenCode comes first:
 * started from a Claude Code terminal, it still carries Claude Code's variable.
 */
export async function askingSession(env = process.env, modelOf = { opencode: openCodeModel, claude: claudeModel }) {
  if (env.OPENCODE_SESSION_ID) {
    const sid = env.OPENCODE_SESSION_ID;
    return { client: 'opencode', sid, model: await modelOf.opencode(sid) };
  }
  const sid = env.CLAUDE_CODE_SESSION_ID;
  if (!sid) throw new Error('pxlite recall runs inside a Claude Code or OpenCode session: type /recall there');
  const file = findClaudeTranscript(sid);
  // A session's first prompt may not be on disk yet; Claude Code without a known model is Claude.
  return { client: 'claude', sid, model: (file && modelOf.claude(file)) || 'claude' };
}

/**
 * @param {string} query  what the user typed after /recall
 * @param {object} o  client, sid, model, dir of the asking session; viewDir for page files; the rest goes to createRecallSessions
 * @returns {Promise<string>} text for the model
 */
export async function recall(query, { client = 'claude', sid, model = 'claude', dir, viewDir = path.join(os.homedir(), '.pxpipe', 'recall-view'), ...o }) {
  if (!isClaude(model)) {
    return `Recall was not loaded: it works with Claude models only, and this session is using "${model ?? 'an unknown model'}". Do not look for the earlier session another way. Tell the user to switch to a Claude model and type /recall again.`;
  }
  const words = String(query ?? '').replace(/\s+/g, ' ').trim();
  const render = await createPageRenderer();
  const header = client === 'opencode' ? 'x-opencode-session-id' : 'x-claude-code-session-id';
  const sessions = createRecallSessions({
    maxChars: Number(process.env.PXLITE_RECALL_MAX_CHARS ?? 800_000),
    maxImages: Number(process.env.PXLITE_RECALL_SESSION_MAX_IMAGES ?? 60),
    context: async () => (await contextOf({}, new Headers({ [header]: sid }))) ?? (client === 'claude' ? { client, sid, dir, projectId: null } : null),
    render: (text) => render(recallLines(text), pageSpacing('claude')),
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
  console.log(await recall(args.join(' '), { ...(await askingSession()), dir: process.cwd() }));
}
