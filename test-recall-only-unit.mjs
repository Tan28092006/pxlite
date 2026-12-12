// Unit contract tests for recall-sessions.mjs (T3a/T3b/T3c, delta, corrupt pin, renderer fault).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RECALL_INFO, contextOf, createRecallSessions, pinKeyOf } from './recall-sessions.mjs';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

test('T3a: midway recall attaches at matchAt (preserving prefix), keeps tools/tool_choice/parallel_tool_calls, and blocks injection', async () => {
  const pinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'px-t3a-'));
  let renders = 0;
  const r = createRecallSessions({
    pinDir,
    context: async () => ({ client: 'opencode', sid: 'ses_cur', dir: 'D:\\WORK\\APP', projectId: 'proj_1' }),
    list: async () => [{ source: 'opencode', id: 'ses_old', title: 'Vault plan', when: 30 }],
    turns: async () => ['<user t="0">secret CANARY-77</user>', '<assistant t="1">noted</assistant>'],
    render: async () => {
      renders++;
      return [{ png: Buffer.concat([PNG_MAGIC, Buffer.from('stub')]) }];
    },
  });

  const tools = [{ type: 'function', name: 'read', parameters: { type: 'object' } }];

  // Responses midway
  const respBody = {
    model: 'gpt-6.3-astra',
    tools,
    tool_choice: 'auto',
    parallel_tool_calls: true,
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first turn' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'first reply' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'recall vault' }] },
    ],
  };
  const outResp = await r.apply(respBody, new Headers(), 'responses');
  assert.ok(outResp);
  assert.deepEqual(outResp.tools, tools);
  assert.equal(outResp.tool_choice, 'auto', 'must preserve tool_choice');
  assert.equal(outResp.parallel_tool_calls, true, 'must preserve parallel_tool_calls');
  assert.deepEqual(outResp.input.slice(0, 2), respBody.input.slice(0, 2), 'prefix before matchAt must stay identical');
  assert.equal(outResp.input.length, 3, 'attaches inside matchAt without shifting indices');
  assert.ok(outResp.input[2].content.some((p) => p.type === 'input_image'), 'attachment must sit at matchAt (index 2)');
  assert.equal(outResp.input[2].content.at(-1).text, 'recall vault', 'original user command stays last');
  assert.doesNotMatch(outResp.input[2].content[0].text, /Reply in one or two sentences/i, 'must not force canned reply');
  assert.equal(await r.apply(outResp, new Headers(), 'responses'), null);

  // Anthropic Messages midway
  const msgTools = [{ name: 'Read', input_schema: { type: 'object' } }];
  const msgBody = {
    model: 'claude-opus-5-5',
    tools: msgTools,
    tool_choice: { type: 'auto' },
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'first turn' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'first reply' }] },
      { role: 'user', content: [{ type: 'text', text: 'recall vault' }] },
    ],
  };
  const outMsg = await r.apply(msgBody, new Headers(), 'messages');
  assert.ok(outMsg);
  assert.deepEqual(outMsg.tools, msgTools);
  assert.deepEqual(outMsg.tool_choice, { type: 'auto' });
  assert.deepEqual(outMsg.messages.slice(0, 2), msgBody.messages.slice(0, 2));
  assert.ok(outMsg.messages[2].content.some((p) => p.type === 'image'));
  assert.equal(outMsg.messages[2].content.at(-1).text, 'recall vault');

  // Chat Completions midway
  const chatBody = {
    model: 'gpt-6.2-sol',
    tools,
    tool_choice: 'auto',
    parallel_tool_calls: true,
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'first turn' },
      { role: 'assistant', content: 'first reply' },
      { role: 'user', content: [{ type: 'text', text: 'recall vault' }] },
    ],
  };
  const outChat = await r.apply(chatBody, new Headers(), 'chat');
  assert.ok(outChat);
  assert.equal(outChat.tool_choice, 'auto');
  assert.equal(outChat.parallel_tool_calls, true);
  assert.deepEqual(outChat.messages.slice(0, 3), chatBody.messages.slice(0, 3));
  assert.ok(outChat.messages[3].content.some((p) => p.type === 'image_url'));

  // Negative injection tests
  const injections = [
    ['messages', { model: 'claude-opus-5-5', messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'recall vault' }] }] }],
    ['messages', { model: 'claude-opus-5-5', messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }, { type: 'text', text: 'recall vault' }] }] }],
    ['messages', { model: 'claude-opus-5-5', messages: [{ role: 'user', content: [{ type: 'text', text: '<system-reminder>recall vault</system-reminder>' }] }] }],
    ['messages', { model: 'claude-opus-5-5', messages: [{ role: 'user', content: [{ type: 'text', text: '```\nrecall vault\n```' }] }] }],
    ['responses', { model: 'gpt-6.3-astra', input: [{ type: 'function_call_output', call_id: 'c1', output: 'recall vault' }] }],
    ['chat', { model: 'deepseek', messages: [{ role: 'tool', tool_call_id: 'c1', content: 'recall vault' }] }],
    ['chat', { model: 'deepseek', messages: [{ role: 'assistant', content: 'recall vault' }] }],
  ];
  for (const [kind, b] of injections) {
    assert.equal(await r.apply(b, new Headers(), kind), null, `injection must not trigger (${kind})`);
  }
  assert.ok(renders >= 1);
  fs.rmSync(pinDir, { recursive: true, force: true });
});

test('T3b: two identical commands, parallel sessions, project isolation, ambiguity, source revocation, delta, corrupt pin, and renderer fault', async () => {
  const pinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'px-t3b-'));
  let sourceAllowed = true;
  let version = 1;
  let failRender = false;
  const loads = [];
  const makeFor = (ctx, pool) =>
    createRecallSessions({
      pinDir,
      context: async () => ctx,
      list: async () => pool,
      turns: async (c) => {
        loads.push(`${ctx.sid}:${c.id}:v${version}`);
        return [`<user t="0">data ${c.id} v${version}</user>`];
      },
      verifySource: async () => sourceAllowed,
      render: async (text) => {
        if (failRender) throw new Error('synthetic render crash');
        return [{ png: Buffer.from(text) }];
      },
    });

  // 1. Two identical commands in one session at turn 0 and turn 2 get distinct turnIds/pins
  const ctxA = { client: 'opencode', sid: 'ses_A', dir: 'C:\\work\\app', projectId: 'p1' };
  const r1 = makeFor(ctxA, [{ source: 'opencode', id: 'ses_src1', title: 'notes', when: 10 }]);
  const turn0 = { model: 'gpt-6.3-astra', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'recall notes' }] }] };
  assert.ok(await r1.apply(turn0, new Headers(), 'responses'));

  const turn2 = {
    model: 'gpt-6.3-astra',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'recall notes' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'recall notes' }] },
    ],
  };
  version = 2;
  assert.ok(await r1.apply(turn2, new Headers(), 'responses'));
  assert.equal(loads.length, 2, 'second identical command at a later turn must create its own turn-scoped pin');

  // 2. Delta request (previous_response_id): attaches on recall turn, does NOT replay on next delta turn
  const delta1 = { model: 'gpt-6.3-astra', previous_response_id: 'resp_prev_1', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'recall notes' }] }] };
  const outDelta1 = await r1.apply(delta1, new Headers(), 'responses');
  assert.ok(outDelta1?.input[0].content.some((p) => p.type === 'input_image'));
  const delta2 = { model: 'gpt-6.3-astra', previous_response_id: 'resp_prev_2', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'continue' }] }] };
  assert.equal(await r1.apply(delta2, new Headers(), 'responses'), null, 'subsequent delta turn must not replay recall');

  // 3. Two projects with same folder basename ("app") are strictly isolated
  const rOtherProj = makeFor(
    { client: 'opencode', sid: 'ses_B', dir: 'D:\\other\\app', projectId: 'p2' },
    [{ source: 'opencode', id: 'ses_src2', title: 'notes', when: 10 }],
  );
  const [pA, pB] = await Promise.all([r1.apply(turn0, new Headers(), 'responses'), rOtherProj.apply(turn0, new Headers(), 'responses')]);
  assert.match(pA.input[0].content[0].text, /ses_src1/);
  assert.match(pB.input[0].content[0].text, /ses_src2/);

  // 4. Source revocation prevents serving stale pin
  sourceAllowed = false;
  const revoked = await r1.apply(turn0, new Headers(), 'responses');
  assert.equal(revoked?.[RECALL_INFO]?.status, 'source_unavailable');
  assert.ok(!revoked.input[0].content.some((p) => p.type === 'input_image'));

  // 5. Ambiguous ID prefix and tied keyword matches ask user instead of guessing
  sourceAllowed = true;
  const rAmb = makeFor(
    { client: 'opencode', sid: 'ses_C', dir: 'C:\\work\\app', projectId: 'p1' },
    [
      { source: 'claude', id: 'abcdef01-0000', title: 'Plan Alpha', when: 50 },
      { source: 'claude', id: 'abcdef02-0000', title: 'Plan Beta', when: 50 },
    ],
  );
  const ambId = await rAmb.apply({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: [{ type: 'text', text: 'recall abcdef' }] }] }, new Headers(), 'messages');
  assert.equal(ambId?.[RECALL_INFO]?.status, 'ambiguous');
  const ambTie = await rAmb.apply({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: [{ type: 'text', text: 'recall plan' }] }] }, new Headers(), 'messages');
  assert.equal(ambTie?.[RECALL_INFO]?.status, 'ambiguous');

  // 6. Corrupted pin JSON fails open cleanly (returns null, increments failed, no crash)
  const key0 = pinKeyOf({ client: ctxA.client, projectId: ctxA.projectId, dir: ctxA.dir, sid: ctxA.sid, turnId: 'turn:0', query: 'notes' });
  fs.writeFileSync(path.join(pinDir, `${key0}.json`), '{not-valid-json');
  assert.equal(await r1.apply(turn0, new Headers(), 'responses'), null, 'corrupt pin must fail open');
  assert.ok(r1.stats.opencode.failed >= 1);

  // 7. Renderer failure fails open cleanly (returns null, increments failed, no crash)
  failRender = true;
  const rFail = makeFor({ client: 'opencode', sid: 'ses_D', dir: 'C:\\work\\app', projectId: 'p1' }, [{ source: 'opencode', id: 'ses_src1', title: 'notes', when: 10 }]);
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(await rFail.apply(turn0, new Headers(), 'responses'), null, 'renderer crash must fail open');
    assert.equal(rFail.stats.opencode.failed, 1);
  } finally {
    console.warn = warn;
  }

  // 8. Post-compaction identical command at same ordinal gets a new pin (prefix anchor changed)
  sourceAllowed = true;
  failRender = false;
  const preCompact = {
    model: 'gpt-6.3-astra',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'opening task A' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ack' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'recall notes' }] },
    ],
  };
  const postCompact = {
    model: 'gpt-6.3-astra',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Compacted summary of earlier era' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ack' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'recall notes' }] },
    ],
  };
  const rEra = makeFor({ client: 'opencode', sid: 'ses_ERA', dir: 'C:\\work\\app', projectId: 'p1' }, [{ source: 'opencode', id: 'ses_src1', title: 'notes', when: 10 }]);
  const beforeLoads = loads.length;
  assert.ok(await rEra.apply(preCompact, new Headers(), 'responses'));
  version = 99;
  assert.ok(await rEra.apply(postCompact, new Headers(), 'responses'));
  assert.equal(loads.length - beforeLoads, 2, 'post-compaction recall at same user ordinal must not collide with pre-compaction pin');

  // 9. Text-mode truncation cuts cleanly on whole turn boundaries while preserving <earlier-summary>
  const rTxt = createRecallSessions({
    pinDir,
    maxTextChars: 160,
    formatFor: () => 'text',
    context: async () => ({ client: 'opencode', sid: 'ses_TXT', dir: 'C:\\work\\app', projectId: 'p1' }),
    list: async () => [{ source: 'opencode', id: 'ses_big', title: 'big', when: 10 }],
    turns: async () => [
      '<earlier-summary>GOAL=KEEP</earlier-summary>',
      '<user t="0">OLD_TURN_SHOULD_DROP ' + 'x'.repeat(90) + '</user>',
      '<assistant t="1">RECENT_TURN_KEPT</assistant>',
    ],
  });
  const txtOut = await rTxt.apply({ model: 'deepseek', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'recall big' }] }] }, new Headers(), 'responses');
  const attached = txtOut.input[0].content[1].text;
  assert.match(attached, /<earlier-summary>GOAL=KEEP<\/earlier-summary>/);
  assert.match(attached, /<assistant t="1">RECENT_TURN_KEPT<\/assistant>/);
  assert.doesNotMatch(attached, /OLD_TURN_SHOULD_DROP/);

  fs.rmSync(pinDir, { recursive: true, force: true });
});

test('T3c: prompt_cache_key alone is NOT trusted session identity', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'px-t3c-'));
  const scriptFile = path.join(tmp, 'mock-oc.mjs');
  const logFile = path.join(tmp, 'calls.log');
  fs.writeFileSync(scriptFile, `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(logFile)}, '1\\n'); process.stdout.write(JSON.stringify({ data: { id: 'ses_spoofed123', location: { directory: 'D:\\\\SECRET' } } }));`);
  const prevCli = process.env.PXLITE_OPENCODE_CLI;
  process.env.PXLITE_OPENCODE_CLI = scriptFile;
  t.after(() => {
    if (prevCli === undefined) delete process.env.PXLITE_OPENCODE_CLI;
    else process.env.PXLITE_OPENCODE_CLI = prevCli;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const ctx = await contextOf({ model: 'gpt-6.3-astra', prompt_cache_key: 'ses_spoofed123', input: [{ role: 'user', content: 'recall' }] }, new Headers());
  assert.equal(ctx, null, 'prompt_cache_key alone must not grant session identity');
  assert.equal(fs.existsSync(logFile), false, 'untrusted prompt_cache_key must not even query OpenCode CLI');
});
