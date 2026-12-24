// Measures how well Claude models read recall pages, per page setting. Real, paid model calls through `claude -p`.
// usage: node eval-pages.mjs --models a,b --settings old,new,... --texts 3 [--mode random|prose] [--effort low] [--out results.jsonl]
// Each text is a full recall-like page hiding 32 random values that cannot be guessed, or 16 ordinary Vietnamese sentences.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPageRenderer, recallLines } from '../../recall-pages.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PKG = path.join(ROOT, 'vendor', 'pxpipe-proxy');
const arg = (k, d) => (process.argv.includes(`--${k}`) ? process.argv[process.argv.indexOf(`--${k}`) + 1] : d);
const { renderTextToImages } = await import(pathToFileURL(path.join(PKG, 'dist', 'core', 'library.js')).href);
const pagesOf = await createPageRenderer(PKG);
export const SETTINGS = {
  old: async (t) => (await renderTextToImages(t, { model: 'claude-opus-5-6', reflow: true })).pages,
  new: (t) => pagesOf(recallLines(t)),
  y2: (t) => pagesOf(recallLines(t), { gapY: 2 }),
  x1: (t) => pagesOf(recallLines(t), { gapX: 1 }),
  x1y2: (t) => pagesOf(recallLines(t), { gapX: 1, gapY: 2 }),
  jb14: async (t) => (await renderTextToImages(t, { reflow: true, cols: 173, style: { font: 'jetbrains-mono-14', cellWBonus: 0, cellHBonus: 0, aa: true } })).pages,
};

const rng = (seed) => () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const SYL = 'ma má mà mả mã mạ ban bán bàn bản bạn bận bấn bần bẩn cân cấn cần cẩn cận căn cắn cằn cẳn cặn hoa hoá hoà hoả hoạ lê lế lề lể lễ lệ tô tố tồ tổ tỗ tộ tơ tớ tờ tở tợ thu thú thù thủ thụ thư thứ thừ thử thự ti tí tì tỉ tị đa đá đà đả đã đạ do dó dò dỏ dọ đo đó đò đỏ đọ ky ký kỳ kỷ kỹ kỵ'.split(' ');
const PROSE = (() => {
  const src = ['README.md', 'vi-eval/sample-vi.txt', 'patches/README.md'].map((f) => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n');
  return src.replace(/[`*|#]/g, '').split(/(?<=[.:])\s+/).map((s) => s.replace(/\s+/g, ' ').trim()).filter((s) => s.length > 40 && s.length < 260);
})();
const SENTENCES = fs.readFileSync(new URL('./prose-vi.txt', import.meta.url), 'utf8').trim().split('\n');
/** mode 'random': values nobody can guess (worst case); 'prose': ordinary Vietnamese sentences (typical chat). */
export function makeText(seed, mode = 'random', chars = 20_000) {
  const r = rng(seed * 7919 + 17);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const str = (n, abc) => Array.from({ length: n }, () => pick(abc)).join('');
  const kinds = [
    ['vi', 12, () => Array.from({ length: 4 }, () => pick(SYL)).join(' ')],
    ['hex', 8, () => str(12, '0123456789abcdef')],
    ['num', 6, () => str(10, '0123456789')],
    ['path', 6, () => `C:\\Users\\${str(5, 'abcdefghijklmnopqrstuvwxyz')}\\${str(6, 'ABCDEFGHIKLMNOPQRSTUVWXYZ0189')}_${str(4, '0123456789')}\\${str(6, 'abcdefghijklmnopqrstuvwxyz0189')}.mjs`],
  ];
  const items = mode === 'prose' ? SENTENCES.map((value) => ({ kind: 'prose', value })) : kinds.flatMap(([kind, n, f]) => Array.from({ length: n }, () => ({ kind, value: f() })));
  for (let i = items.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [items[i], items[j]] = [items[j], items[i]]; }
  items.forEach((it, i) => (it.key = `K${String(i + 1).padStart(2, '0')}`));
  const step = chars / items.length;
  const turns = [];
  let n = 0, size = 0, next = 0;
  while (size < chars || next < items.length) {
    const who = n % 2 ? 'assistant' : 'user';
    const lines = [];
    for (let k = 0; k < 3; k++) {
      lines.push(pick(PROSE));
      if (next < items.length && size + lines.join('\n').length >= step * (next + 0.3)) { const it = items[next++]; lines.push(`${pick(PROSE).slice(0, 60)} ${it.key} = "${it.value}" ${pick(PROSE).slice(0, 50)}`); }
    }
    const t = `<${who} t="${n++}">\n${lines.join('\n')}\n</${who}>`;
    turns.push(t);
    size += t.length;
  }
  return { text: turns.join('\n\n'), items };
}

export function ask(model, pages, prompt, effort) {
  const content = [...pages.map((p) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from(p.png).toString('base64') } })), { type: 'text', text: prompt }];
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(HTTPS?_PROXY|NODE_EXTRA_CA_CERTS|ANTHROPIC_|CLAUDE)/i.test(k)) delete env[k];
  return new Promise((ok) => {
    const p = spawn('claude', ['-p', '--model', model, '--effort', effort, '--tools', '', '--setting-sources', '', '--no-session-persistence', '--system-prompt', 'You read page images exactly.', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'], { env, cwd: os.tmpdir(), windowsHide: true });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => ok({ error: e.message }));
    p.on('close', () => {
      const res = out.split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((e) => e?.type === 'result');
      ok(res ? { text: String(res.result ?? ''), usage: res.usage, ms: res.duration_ms, error: res.is_error ? String(res.result).slice(0, 200) : undefined } : { error: (err || out).slice(0, 300) });
    });
    p.stdin.end(`${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`);
  });
}

const promptFor = (n) => `The images are pages of an earlier chat, in order. ${n} lines contain a marker like K07 = "value". Return only one JSON object mapping every key K01..K${n} to its value, copied character for character (keep every Vietnamese tone mark and every backslash; JSON-escape backslashes). Always give your best reading, never null.`;
const patches = (pages) => pages.reduce((n, p) => n + Math.ceil(p.width / 28) * Math.ceil(p.height / 28), 0);

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const out = arg('out', path.join(os.tmpdir(), 'pxlite-eval-pages.jsonl'));
  const jobs = [];
  const mode = arg('mode', 'random');
  const first = Number(arg('first', 1));
  for (let t = first; t < first + Number(arg('texts', 2)); t++) for (const model of arg('models', 'claude-opus-5-6').split(',')) for (const setting of arg('settings', 'old,new').split(',')) jobs.push({ t, model, setting });
  const run = async () => {
    for (let j; (j = jobs.shift()); ) {
      const { text, items } = makeText(j.t, mode);
      const pages = await SETTINGS[j.setting](text);
      const a = await ask(j.model, pages, promptFor(items.length), arg('effort', 'low'));
      let got = null;
      try { got = JSON.parse(a.text.slice(a.text.indexOf('{'), a.text.lastIndexOf('}') + 1)); } catch {}
      const score = {};
      const misses = [];
      for (const it of items) {
        const s = (score[it.kind] ??= { n: 0, right: 0, blank: 0, wrong: 0 });
        const v = got?.[it.key];
        s.n++;
        if (it.kind === 'vi' || it.kind === 'prose') {
          const syl = (score.syllable ??= { n: 0, right: 0, blank: 0, wrong: 0 });
          const read = String(v ?? '').normalize('NFC').split(/\s+/);
          it.value.split(' ').forEach((w, i) => { syl.n++; syl[read[i] === w ? 'right' : 'wrong']++; });
        }
        if (v == null) s.blank++;
        else if (String(v).normalize('NFC') === it.value) s.right++;
        else { s.wrong++; misses.push([it.kind, it.value, String(v)]); }
      }
      const row = { ...j, mode, effort: arg('effort', 'low'), pages: pages.length, image_tokens: patches(pages), chars: text.length, ok: Boolean(got), error: a.error, usage: a.usage && { in: a.usage.input_tokens + (a.usage.cache_creation_input_tokens ?? 0) + (a.usage.cache_read_input_tokens ?? 0), out: a.usage.output_tokens }, ms: a.ms, score, misses };
      fs.appendFileSync(out, `${JSON.stringify(row)}\n`);
      console.log(j.model, j.setting, `#${j.t}`, row.error ?? '', Object.entries(score).map(([k, s]) => `${k} ${s.right}/${s.n}${s.blank ? ` (${s.blank} null)` : ''}`).join('  '), `| ${row.image_tokens} tok, out ${row.usage?.out}, ${Math.round((row.ms ?? 0) / 1000)}s`);
    }
  };
  await Promise.all(Array.from({ length: Number(arg('parallel', 6)) }, run));
}
