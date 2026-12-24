// `pxlite setup [claude|opencode] [--undo]`: adds or removes /recall. Both clients get the same text
// (templates/recall.md): a user-only skill in Claude Code, a slash command in OpenCode.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const WHAT = 'Load an earlier session of this folder (Claude Code or OpenCode) as page images';
const body = fs.readFileSync(new URL('./templates/recall.md', import.meta.url), 'utf8');

export const targets = () => {
  const claude = path.join(os.homedir(), '.claude');
  const opencode = path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'), 'opencode');
  return {
    claude: {
      home: claude,
      file: path.join(claude, 'skills', 'recall', 'SKILL.md'),
      text: `---\nname: recall\ndescription: ${WHAT}, when the user types /recall.\nargument-hint: "[words from the session title | session id]"\ndisable-model-invocation: true\n---\n\n${body}`,
    },
    opencode: {
      home: opencode,
      file: path.join(opencode, 'commands', 'recall.md'),
      text: `---\ndescription: ${WHAT}\n---\n\n${body}`,
    },
  };
};

export function setupCmd(args) {
  const undo = args.includes('--undo');
  const names = args.filter((a) => a !== '--undo');
  const all = targets();
  const unknown = names.find((n) => !all[n]);
  if (unknown) throw new Error(`unknown setup target "${unknown}" (use claude or opencode)`);
  for (const name of names.length ? names : Object.keys(all)) {
    const { home, file, text } = all[name];
    const have = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    if (have !== null && !have.includes('pxlite.mjs')) throw new Error(`${file} is not pxlite's; move it away first`);
    if (undo) {
      if (have !== null) fs.rmSync(file);
      if (name === 'claude' && have !== null && !fs.readdirSync(path.dirname(file)).length) fs.rmdirSync(path.dirname(file));
      console.log(`${name}: ${have === null ? 'nothing to remove' : `removed ${file}`}`);
    } else if (!names.length && !fs.existsSync(home)) {
      console.log(`${name}: skipped, ${home} does not exist`);
    } else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
      console.log(`${name}: /recall is in ${file}`);
    }
  }
}
