// Does a Claude model use the recall text file for exact values? Real, paid calls through `claude -p`.
// usage: node eval-lookup.mjs [--models a,b] [--first 1]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createPageRenderer, pageSpacing, recallLines } from '../../recall-pages.mjs';
import { createRecallSessions } from '../../recall-sessions.mjs';
import { makeText } from './eval-pages.mjs';

const arg = (k, d) => (process.argv.includes(`--${k}`) ? process.argv[process.argv.indexOf(`--${k}`) + 1] : d);
const render = await createPageRenderer(path.resolve(import.meta.dirname, '..', '..', 'vendor', 'pxpipe-proxy'));
const { text, items } = makeText(Number(arg('first', 1)), 'random', 120_000);
const asked = ['path', 'hex', 'vi', 'num'].map((k) => items.find((i) => i.kind === k));
const question = `recall old\n`;
const ask = `From the recalled session: what are the exact values of ${asked.map((i) => i.key).join(', ')}? Reply with one JSON object only.`;

await Promise.all(arg('models', 'claude-opus-5-6,claude-opus-5-5,claude-sonnet-5-5').split(',').map(async (model) => {
  const pinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'px-lookup-eval-'));
  const body = await createRecallSessions({
    pinDir, maxChars: 800_000, maxImages: 50,
    context: async () => ({ client: 'opencode', sid: 'ses_now', dir: 'D:\\X' }),
    list: async () => [{ source: 'opencode', id: 'ses_old', title: 'Old', when: 1 }],
    turns: async () => text.split(/\n\n(?=<(?:user|assistant) t=)/),
    verifySource: async () => true,
    render: (t, m) => render(recallLines(t), pageSpacing(m)),
  }).apply({ model, messages: [{ role: 'user', content: question.trim() }] }, new Headers(), 'messages');
  const content = [...body.messages[0].content.slice(0, -1), { type: 'text', text: ask }];
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(HTTPS?_PROXY|NODE_EXTRA_CA_CERTS|ANTHROPIC_|CLAUDE)/i.test(k)));
  const events = await new Promise((ok) => {
    const p = spawn('claude', ['-p', '--model', model, '--effort', 'low', '--tools', 'Read,Grep', '--allowedTools', 'Read,Grep', '--add-dir', pinDir, '--max-turns', '12', '--setting-sources', '', '--no-session-persistence', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'], { env, cwd: pinDir, windowsHide: true });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('close', () => ok(out.split('\n').flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } })));
    p.stdin.end(`${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`);
  });
  const tools = events.flatMap((e) => (e.type === 'assistant' ? e.message.content.filter((b) => b.type === 'tool_use') : [])).map((b) => `${b.name}(${b.input.pattern ?? `${b.input.offset ?? 'start'}+${b.input.limit ?? 'all'}`})`);
  const answer = String(events.find((e) => e.type === 'result')?.result ?? '');
  let got = {};
  try { got = JSON.parse(answer.slice(answer.indexOf('{'), answer.lastIndexOf('}') + 1)); } catch {}
  console.log(`${model}: ${asked.filter((i) => String(got[i.key]).normalize('NFC') === i.value).length}/${asked.length} exact, ${content.filter((b) => b.type === 'image').length} pages, tools: ${tools.join(' ') || 'none'}${Object.keys(got).length ? '' : ` | ${answer.slice(0, 160)}`}`);
  fs.rmSync(pinDir, { recursive: true, force: true });
}));
