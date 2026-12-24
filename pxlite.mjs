#!/usr/bin/env node
// pxlite, recall only: load an earlier Claude Code or OpenCode session into the current one as page
// images. No proxy and no background process; it runs when the user types /recall.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const USAGE = `usage:
  pxlite setup [claude|opencode] [--undo]   add or remove the /recall command
  pxlite sessions [--all] [words]           earlier sessions of this folder (--all: every folder)
  pxlite recall [words|id]                  what /recall runs; works inside a session only`;

const stamp = (ms) => new Date(ms ?? 0).toISOString().slice(0, 16).replace('T', ' ');

async function sessionsCmd(args) {
  const [{ listSessions, sessionInfo }, { listOpenCodeSessions }, { claudeProjectDir }] = await Promise.all([
    import('./recall-session.mjs'),
    import('./recall-opencode-session.mjs'),
    import('./recall-sessions.mjs'),
  ]);
  const all = args.includes('--all');
  const words = args.filter((a) => a !== '--all').join(' ').toLowerCase().split(/\s+/).filter(Boolean);
  const projects = path.join(os.homedir(), '.claude', 'projects');
  const dirs = !all ? [claudeProjectDir(process.cwd())] : fs.existsSync(projects) ? fs.readdirSync(projects).map((n) => path.join(projects, n)) : [];
  const shown = dirs
    .flatMap((d) =>
      listSessions(d)
        .filter((s) => s.size >= 6000)
        .map((s) => ({ ...s, ...sessionInfo(s.file, s.size), project: path.basename(d) }))
        .filter((s) => !s.copy)
        .slice(0, all ? 40 : 200),
    )
    .filter((r) => words.every((w) => `${r.title}\n${r.first}`.toLowerCase().includes(w)))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, 20);
  for (const r of shown) {
    console.log(`[claude] ${r.id.slice(0, 8)}  ${stamp(r.mtimeMs)}  ${String(Math.round(r.size / 1024)).padStart(6)} KB  ${r.title || r.first.slice(0, 60).replace(/\s+/g, ' ')}${all ? `  [${r.project}]` : ''}`);
  }
  try {
    const oc = (await listOpenCodeSessions(all ? undefined : process.cwd()))
      .filter((s) => words.every((w) => String(s.title ?? '').toLowerCase().includes(w)))
      .slice(0, 20);
    for (const s of oc) console.log(`[opencode] ${s.id}  ${stamp(s.time?.updated)}  ${s.title || 'untitled'}${all ? `  [${s.location?.directory ?? ''}]` : ''}`);
    if (!shown.length && !oc.length) console.log(all ? 'no sessions found' : `no sessions found for ${process.cwd()} (try --all)`);
  } catch (err) {
    console.warn(`pxlite: OpenCode sessions unavailable: ${err.message}`);
    if (!shown.length) process.exitCode = 1;
  }
}

const [cmd, ...args] = process.argv.slice(2);
try {
  if (cmd === 'recall') await (await import('./recall-command.mjs')).recallCmd(args);
  else if (cmd === 'sessions') await sessionsCmd(args);
  else if (cmd === 'setup') (await import('./setup.mjs')).setupCmd(args);
  else {
    console.error(USAGE);
    process.exitCode = 64;
  }
} catch (err) {
  console.error(`pxlite: ${err.message}`);
  process.exitCode = 1;
}
