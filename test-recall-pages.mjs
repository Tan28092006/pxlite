import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPageRenderer, pageSpacing, recallLines } from './recall-pages.mjs';
import { createRecallSessions } from './recall-sessions.mjs';

const PKG = path.join(path.dirname(fileURLToPath(import.meta.url)), 'vendor', 'pxpipe-proxy');
const render = await createPageRenderer(PKG);
const join = (lines) => lines.map((l) => l.text + l.joint).join('').slice(0, -1);
const turn = (n, body) => `<${n % 2 ? 'assistant' : 'user'} t="${n}">\n${body}\n</${n % 2 ? 'assistant' : 'user'}>`;

test('every Vietnamese letter has its own shape', async () => {
  const lower = 'aàáảãạăằắẳẵặâầấẩẫậdđeèéẻẽẹêềếểễệiìíỉĩịoòóỏõọôồốổỗộơờớởỡợuùúủũụưừứửữựyỳýỷỹỵ';
  const seen = new Map();
  for (const ch of lower + lower.toUpperCase()) {
    const [p] = await render(recallLines(ch), { cols: 1 });
    const h = crypto.createHash('sha1').update(p.png).digest('hex');
    assert.ok(!seen.has(h), `${ch} is drawn like ${seen.get(h)}`);
    seen.set(h, ch);
  }
});

test('file lines stay short, keep paths whole and rebuild the text', () => {
  const file = `C:\\Users\\someone\\${'x'.repeat(500)}\\a.mjs`;
  const text = `${'từng chữ một '.repeat(80)}${file} hết\n\n  thụt đầu dòng\n${'z'.repeat(5000)}`;
  const lines = recallLines(text);
  assert.equal(join(lines), text);
  assert.ok(lines.some((l) => l.text.includes(file)), 'a path must not be cut');
  assert.ok(lines.every((l) => l.text.length <= 1600));
});

test('pages cover every line in order and keep Claude\'s page size', async () => {
  const lines = recallLines(Array.from({ length: 400 }, (_, i) => turn(i, `câu số ${i} `.repeat(30).trim())).join('\n\n'));
  for (const spacing of [pageSpacing('claude-opus-5-6'), pageSpacing('claude-sonnet-5-5')]) {
    const pages = await render(lines, spacing);
    assert.ok(pages.length > 2);
    assert.equal(pages[0].from, 0);
    assert.equal(pages.at(-1).to, lines.length - 1);
    pages.forEach((p, i) => {
      assert.ok(p.width <= 1568 && p.height <= 728);
      if (i) assert.ok(p.from >= pages[i - 1].from && p.from <= pages[i - 1].to + 2, 'no gap between pages');
    });
  }
  assert.equal(pageSpacing('gpt-6.3-astra'), null);
});

test('recall names a searchable file, labels pages with its lines, and removes it with its pin', async () => {
  const pinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'px-lookup-'));
  const turns = Array.from({ length: 300 }, (_, i) => turn(i, `lượt ${i}: ${'nội dung '.repeat(20)}`.trim()));
  const recall = (sid) =>
    createRecallSessions({
      pinDir,
      context: async () => ({ client: 'opencode', sid, dir: 'D:\\X' }),
      list: async () => [{ source: 'opencode', id: 'ses_old', title: 'Old', when: 1 }],
      turns: async () => turns,
      verifySource: async () => true,
      render: (text, model) => render(recallLines(text), pageSpacing(model)),
    }).apply({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'recall old' }] }, new Headers(), 'messages');
  const content = (await recall('ses_1')).messages[0].content;
  const file = /"([^"]+\.txt)"/.exec(content[0].text)[1];
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const labels = content.filter((b) => /^\[Page /.test(b.text ?? ''));
  assert.equal(labels.length, content.filter((b) => b.type === 'image').length);
  const [, from] = /file lines (\d+)-(\d+)/.exec(labels[0].text);
  assert.equal(lines[from - 1], '<user t="0">');
  const [, , to] = /file lines (\d+)-(\d+)/.exec(labels.at(-1).text);
  assert.equal(lines[to - 1], '</assistant>');

  fs.rmSync(file);
  const again = (await recall('ses_1')).messages[0].content;
  assert.deepEqual(again, content, 'same request, same bytes');
  assert.ok(fs.existsSync(file), 'a missing file is written again');

  const old = new Date(Date.now() - 1e6);
  fs.utimesSync(file.replace(/txt$/, 'json'), old, old);
  await Promise.all(Array.from({ length: 50 }, (_, i) => recall(`ses_x${i}`)));
  assert.ok(!fs.existsSync(file), 'the text file goes with its pin');
  fs.rmSync(pinDir, { recursive: true, force: true });
});

test('pxlite recall (Claude Code): page files on disk, a stable answer, and a list when nothing matches', async () => {
  const { recallForClaudeCode } = await import('./recall-command.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'px-view-'));
  const o = {
    sid: '00000000-0000-4000-8000-000000000001', dir: 'D:\\X',
    pinDir: path.join(root, 'pins'), viewDir: path.join(root, 'view'),
    list: async () => [{ source: 'opencode', id: 'ses_old', title: 'Kế hoạch cũ', when: 1 }],
    turns: async () => Array.from({ length: 300 }, (_, i) => turn(i, 'nội dung '.repeat(40).trim())),
    verifySource: async () => true,
  };
  const said = await recallForClaudeCode('kế  hoạch', o);
  const pages = said.split('\n').filter((l) => l.endsWith('.png'));
  assert.ok(pages.length > 1);
  assert.ok(pages.every((f) => fs.readFileSync(f).subarray(1, 4).toString() === 'PNG'));
  assert.ok(said.includes(`the ${pages.length} page file(s)`));
  assert.equal(await recallForClaudeCode('kế hoạch', o), said);
  assert.match(await recallForClaudeCode('không có', o), /no matching earlier session/);
  for (let i = 0; i < 12; i++) await recallForClaudeCode('kế hoạch', { ...o, sid: `00000000-0000-4000-8000-0000000001${10 + i}` });
  assert.equal(fs.readdirSync(o.viewDir).length, 10, 'only the newest views are kept');
  fs.rmSync(root, { recursive: true, force: true });
});

test('a Claude Code session is recalled whole; the newest summary returns only when turns are cut', async () => {
  const { sessionParts } = await import('./recall-session.mjs');
  const say = (text) => ({ type: 'user', message: { role: 'user', content: text } });
  const compact = (text) => [{ type: 'system', subtype: 'compact_boundary' }, { type: 'user', isCompactSummary: true, message: { role: 'user', content: text } }];
  const file = (rows) => rows.map((r) => JSON.stringify(r)).join('\n');
  const whole = sessionParts(file([say('first'), ...compact('S1'), say('second'), ...compact('S2'), say('third')]));
  assert.deepEqual(whole.turns.map((t) => t.split('\n')[1]), ['first', 'second', 'third']);
  assert.match(whole.summary, /S2/);
  const continued = sessionParts(file([...compact('S1'), say('second'), ...compact('S2'), say('third')]));
  assert.deepEqual(continued.turns.map((t) => t.split('\n')[1]), ['S1', 'second', 'third']);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'px-whole-'));
  const attached = async (sid, limits) => {
    const out = await createRecallSessions({
      pinDir: root, ...limits,
      context: async () => ({ client: 'opencode', sid, dir: 'D:\\X' }),
      list: async () => [{ source: 'opencode', id: 'ses_old', title: 'Old', when: 1 }],
      load: async () => ({ turns: Array.from({ length: 40 }, (_, i) => turn(i, `số-${i} `.repeat(40))), summary: '<earlier-summary>\nS2\n</earlier-summary>' }),
      verifySource: async () => true,
      formatFor: () => 'text',
    }).apply({ model: 'm', messages: [{ role: 'user', content: 'recall old' }] }, new Headers(), 'messages');
    return out.messages[0].content[1].text;
  };
  const all = await attached('ses_1', { maxChars: 800_000, maxTextChars: 800_000 });
  assert.ok(all.includes('số-0 ') && !all.includes('S2'));
  for (const [sid, limits] of [['ses_2', { maxChars: 5_000, maxTextChars: 5_000 }], ['ses_3', { maxChars: 800_000, maxTextChars: 5_000 }]]) {
    const cut = await attached(sid, limits);
    assert.ok(cut.includes('S2') && cut.includes('số-39 ') && !cut.includes('số-0 '), sid);
  }
  fs.rmSync(root, { recursive: true, force: true });
});
