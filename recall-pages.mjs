// Turns a recalled session into two views that share line numbers:
//   - a plain text file (short lines, real line breaks) the model searches for exact values;
//   - PNG pages for the storyline, each labelled with the range of file lines it shows.
// Page rules: a turn starts on a new row, rows break at spaces, ↵ marks a line break inside a turn.
import { encodeGrayPng } from './glyphs/png.js';

const PAD = 4;
const PAGE_W = 1568; // Claude: never resized, 56 x 26 patches of 28 px
const PAGE_H = 728;
const CELL_W = 5;
const CELL_H = 10; // 8 px glyph + 2 px above it for Vietnamese marks
const FILE_LINE = 400; // grep and read tools hide the rest of lines over 2,000 chars
const TURN_START = /^<(?:(?:user|assistant) t="|\/?recalled-session\b|earlier-summary>)|^\[\u2026 \d+ earlier turn/;

/**
 * Extra blank pixels per Claude model, or null for models recall does not support.
 * Chosen 2026-12-24 as the point where more tokens stop buying accuracy: recall-eval/RESULTS.md.
 */
export function pageSpacing(model) {
  const m = String(model ?? '').toLowerCase();
  if (!m.includes('claude')) return null;
  return m.includes('opus-5-6') ? { gapX: 0, gapY: 0 } : { gapX: 1, gapY: 2 };
}

/** Split one line at spaces so no piece exceeds `max`; a longer unbroken token is cut only at 4 x max. */
function splitLine(line, max) {
  const out = [];
  let rest = line;
  while (rest.length > max) {
    let at = rest.lastIndexOf(' ', max);
    if (at <= 0) at = rest.indexOf(' ', max);
    if (at <= 0 || at > max * 4) {
      if (rest.length <= max * 4) break;
      at = max * 4;
      if (/[\uD800-\uDBFF]/.test(rest[at - 1])) at--;
      out.push({ text: rest.slice(0, at), joint: '' });
      rest = rest.slice(at);
      continue;
    }
    out.push({ text: rest.slice(0, at), joint: ' ' });
    rest = rest.slice(at + 1);
  }
  out.push({ text: rest, joint: '\n' });
  return out;
}

/** The recalled text as file lines; `joint` is what stood between a line and the next one. */
export function recallLines(text) {
  return text
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .split('\n')
    .flatMap((l) => splitLine(l, FILE_LINE));
}

// --- Vietnamese letters for the 5x8 font, drawn in a 5x10 cell ------------------------------
// The atlas squeezes them from an 8 px fallback font, where à á â (and è é ê, ò ó ô, ...) come out
// identical. Here the crisp ASCII letter keeps its shape and the marks use the two blank rows
// above it, so the row height is the one recall already used (8 px + 2 px gap).
const MARK = {
  '\u0301': { wide: ['   #', '  # ', ' #  '], side: [' #', ' #', '# '] }, // acute
  '\u0300': { wide: ['#   ', ' #  ', '  # '], side: ['# ', '# ', ' #'] }, // grave
  '\u0309': { wide: [' ## ', '   #', '  # '], cap: ['', ' ## ', '  # '], side: ['##', ' #', '# '] }, // hook above
  '\u0303': { wide: ['    ', ' # #', '# # '], side: ['# ', '##', ' #'] }, // tilde
  '\u0302': { wide: ['    ', ' ## ', '#  #'], hat: ['   ', ' # ', '# #'] }, // circumflex
  '\u0306': { wide: ['    ', '#  #', ' ## '], hat: ['   ', '# #', ' # '] }, // breve
};
const HORN = '\u031B';
const DOT = '\u0323';
const D_STROKE = {
  đ: ['', '', '   #', ' ####', ' ###', '#  #', '#  #', '#  #', ' ###', ''],
  Đ: ['', '', '', ' ###', ' #  #', '### #', ' #  #', ' #  #', ' ###', ''],
};

/** 5x10 coverage map of an accented Latin letter, or null when it is not one we compose. */
export function composeLetter(ch, asciiPixels) {
  const cell = new Uint8Array(50);
  const put = (rows, top, left = 0) =>
    rows.forEach((r, y) => {
      for (let x = 0; x < r.length; x++) {
        const at = (top + y) * 5 + left + x;
        if (r[x] === '#' && top + y >= 0 && at < 50) cell[at] = 255;
      }
    });
  if (D_STROKE[ch]) {
    put(D_STROKE[ch], 0);
    return cell;
  }
  const [base, ...marks] = ch.normalize('NFD');
  if (!marks.length || !/[A-Za-z]/.test(base) || !marks.every((m) => MARK[m] || m === HORN || m === DOT)) return null;
  const upper = base === base.toUpperCase();
  const above = marks.filter((m) => MARK[m]);
  const lift = marks.includes(DOT) ? 1 : 0; // free the row between the letter and the dot below
  const src = asciiPixels(base);
  for (let y = 0; y < 8; y++) {
    if (above.length && 'ij'.includes(base) && y < 2) continue; // the mark replaces the i-dot
    for (let x = 0; x < 5; x++) if (src[y * 5 + x]) cell[(y + 2 - lift) * 5 + x] = 255;
  }
  const hat = above.find((m) => MARK[m].hat);
  const tone = above.find((m) => m !== hat);
  const top = (upper ? -1 : 0) - lift;
  if (hat) put(tone ? MARK[hat].hat : MARK[hat].wide, top);
  if (tone && hat) put(MARK[tone].side, 0, 3);
  else if (tone) put((upper && MARK[tone].cap) || MARK[tone].wide, top);
  if (marks.includes(HORN)) put(['#', '#'], (upper ? 2 : 3) - lift, 4);
  if (marks.includes(DOT)) put(['##'], 9, base === 'y' ? 3 : 1);
  return cell;
}

// Control, combining, zero-width and variation characters draw nothing, so they need no escape.
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u0300-\u036f\u200b-\u200d\u2060\ufeff\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/u;

export async function createPageRenderer() {
  const atlas = await import('./glyphs/atlas-gray.js'); // 4 MB, loaded only to draw
  const fromAtlas = (ch) => {
    const r = atlas.atlasGrayRank(ch.codePointAt(0));
    if (r < 0) return null;
    const cells = atlas.ATLAS_GRAY_WIDE_FLAGS[r] === 1 ? 2 : 1;
    const w = CELL_W * cells;
    const h = atlas.ATLAS_GRAY_CELL_H;
    const at = atlas.ATLAS_GRAY_OFFSETS[r];
    return { cells, w, h, dy: CELL_H - h, pixels: atlas.ATLAS_GRAY_PIXELS.subarray(at, at + w * h) };
  };
  const memo = new Map();
  const glyph = (ch) => {
    let g = memo.get(ch);
    if (g === undefined) {
      const own = ch > '\x7f' ? composeLetter(ch, (c) => fromAtlas(c).pixels) : null;
      g = own ? { cells: 1, w: CELL_W, h: CELL_H, dy: 0, pixels: own } : fromAtlas(ch);
      memo.set(ch, g);
    }
    return g;
  };

  /** The line as drawn: a tab becomes → up to the next 4-cell stop, a letter without a glyph its code point. */
  const drawable = (line) => {
    let out = '';
    let col = 0;
    for (const ch of line) {
      if (ch === '\t') {
        const span = 4 - (col % 4);
        out += '\u2192'.padEnd(span);
        col += span;
      } else {
        const g = glyph(ch);
        out += g || INVISIBLE.test(ch) ? ch : `[U+${ch.codePointAt(0).toString(16).toUpperCase()}]`;
        col += g?.cells ?? 1;
      }
    }
    return out;
  };

  /** Rows of a page: file lines packed into rows of `cols` cells, broken at spaces. */
  function layout(lines, cols) {
    const rows = [];
    let row = [];
    let used = 0;
    let at = 0;
    const flush = () => {
      if (row.length) rows.push({ chars: row, from: row.line, to: at });
      row = [];
      used = 0;
    };
    const add = (word) => {
      const cells = [...word].map((ch) => [ch, glyph(ch)?.cells ?? 1]);
      const width = cells.reduce((n, c) => n + c[1], 0);
      if (used && used + width > cols && width <= cols) flush();
      for (const [ch, n] of cells) {
        if (used + n > cols) flush();
        if (!row.length) {
          if (ch === ' ' && rows.length && width === n) continue; // a break swallows its space
          row.line = at;
        }
        row.push(ch);
        used += n;
      }
    };
    lines.forEach((line, i) => {
      if (TURN_START.test(line.text)) flush();
      at = i;
      const clean = drawable(line.text);
      for (const word of clean.match(/ +|[^ ]+/g) ?? []) add(word);
      const next = lines[i + 1];
      if (!next || TURN_START.test(next.text)) return;
      if (line.joint !== '\n') add(line.joint);
      else if (line.text) {
        add(' ');
        add('\u21b5');
        add(' ');
      }
    });
    flush();
    return rows;
  }

  /**
   * @param {{text:string,joint:string}[]} lines  from recallLines()
   * @param {{gapX?:number, gapY?:number, cols?:number}} [g]  extra blank pixels between letters and rows
   * @returns {Promise<{png:Uint8Array,width:number,height:number,from:number,to:number}[]>} from/to: 0-based line indexes
   */
  return async function renderPages(lines, g = {}) {
    const cw = CELL_W + (g.gapX ?? 0);
    const chh = CELL_H + (g.gapY ?? 0);
    const cols = g.cols ?? Math.floor((PAGE_W - 2 * PAD) / cw);
    const perPage = Math.floor((PAGE_H - 2 * PAD) / chh);
    const rows = layout(lines, cols);
    const pages = [];
    for (let p = 0; p < rows.length; p += perPage) {
      const page = rows.slice(p, p + perPage);
      const width = cols * cw + 2 * PAD;
      const height = page.length * chh + 2 * PAD;
      const px = new Uint8Array(width * height).fill(255);
      page.forEach((r, y) => {
        let x = PAD;
        for (const ch of r.chars) {
          const gl = glyph(ch);
          if (gl) {
            for (let gy = 0; gy < gl.h; gy++) {
              for (let gx = 0; gx < gl.w; gx++) {
                const ink = gl.pixels[gy * gl.w + gx];
                if (!ink) continue;
                const i = (PAD + y * chh + gl.dy + gy) * width + x + gx;
                if (255 - ink < px[i]) px[i] = 255 - ink;
              }
            }
          }
          x += cw * (gl?.cells ?? 1);
        }
      });
      pages.push({ png: await encodeGrayPng(px, width, height), width, height, from: page[0].from, to: page.at(-1).to });
    }
    return pages;
  };
}
