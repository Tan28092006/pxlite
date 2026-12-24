// The /recall command around the core: who is asking, which models may, and what setup writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { askingSession, isClaude, recall } from './recall-command.mjs';
import { claudeModel } from './recall-session.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pxlite.mjs');
const temp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'px-cmd-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('only Claude models are accepted, by full id, provider id or OpenCode alias', () => {
  for (const m of ['claude-opus-5-6', 'anthropic.claude-sonnet-5-5-v1:0', 'us.anthropic.claude-haiku-5-5', 'opus', 'sonnet', 'haiku', 'claude-fable-5-1']) assert.ok(isClaude(m), m);
  for (const m of ['gpt-6.2-sol', 'deepseek-v4.1-flash-free', 'gemini-3-pro', 'octopus-1', '', null, undefined]) assert.ok(!isClaude(m), String(m));
});

test('another model gets a refusal: nothing is read, pinned or drawn', async (t) => {
  const root = temp(t);
  const read = () => assert.fail('must not look for sessions');
  for (const model of ['gpt-6.2-sol', null]) {
    const said = await recall('old', { client: 'opencode', sid: 'ses_1', model, pinDir: path.join(root, 'pins'), viewDir: path.join(root, 'view'), context: read, list: read });
    assert.match(said, /works with Claude models only/);
    assert.ok(!said.includes('.png'));
  }
  assert.deepEqual(fs.readdirSync(root), []);
});

test('the asking session comes from the variables of the shell tool', async () => {
  const modelOf = { opencode: async (sid) => `model of ${sid}`, claude: () => null };
  assert.deepEqual(await askingSession({ OPENCODE_SESSION_ID: 'ses_1', CLAUDE_CODE_SESSION_ID: 'x' }, modelOf), { client: 'opencode', sid: 'ses_1', model: 'model of ses_1' });
  assert.deepEqual(await askingSession({ CLAUDE_CODE_SESSION_ID: 'no-such-file' }, modelOf), { client: 'claude', sid: 'no-such-file', model: 'claude' });
  await assert.rejects(askingSession({}, modelOf), /type \/recall there/);
});

test('the model of a Claude Code session is the one that answered last', (t) => {
  const file = path.join(temp(t), 'a.jsonl');
  const said = (model, more = {}) => JSON.stringify({ type: 'assistant', message: { model }, ...more });
  fs.writeFileSync(file, [said('claude-opus-5-6'), said('deepseek-chat'), said('claude-haiku-5-5', { isSidechain: true }), said('<synthetic>')].join('\n'));
  assert.equal(claudeModel(file), 'deepseek-chat');
  fs.writeFileSync(file, '{"type":"user"}\n');
  assert.equal(claudeModel(file), null);
});

test('setup writes /recall for each client found, leaves other files alone, and undoes itself', (t) => {
  const home = temp(t);
  const run = (...args) => {
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    delete env.XDG_CONFIG_HOME;
    return spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' });
  };
  const skill = path.join(home, '.claude', 'skills', 'recall', 'SKILL.md');
  const command = path.join(home, '.config', 'opencode', 'commands', 'recall.md');
  fs.mkdirSync(path.join(home, '.claude'));
  assert.match(run('setup').stdout, /opencode: skipped/);
  assert.ok(fs.existsSync(skill) && !fs.existsSync(command));
  assert.equal(run('setup', 'opencode').status, 0);
  const textOf = (f) => fs.readFileSync(f, 'utf8').split('---\n').slice(2).join('---\n');
  assert.equal(textOf(skill), textOf(command));
  assert.match(fs.readFileSync(skill, 'utf8'), /disable-model-invocation: true/);
  assert.equal(run('setup', '--undo').status, 0);
  assert.ok(!fs.existsSync(path.dirname(skill)) && !fs.existsSync(command));
  fs.writeFileSync(command, 'my own command');
  assert.equal(run('setup', 'opencode').status, 1);
  assert.equal(run('setup', 'opencode', '--undo').status, 1);
  assert.equal(fs.readFileSync(command, 'utf8'), 'my own command');
});
