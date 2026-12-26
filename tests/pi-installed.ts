import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { text } from 'node:stream/consumers';
import { projectName } from '../src/store.ts';
import type { Snapshot } from '../src/engine/session.ts';
import { createProxy } from '../src/proxy.ts';
import { createUpstream } from '../src/upstream.ts';
import { call, codex, message, model, stream, usage, type Reply } from './pi-codex.ts';
import { listen, options, setup } from './pi-helper.ts';
import { listen as bind } from './replay-driver.ts';

async function installed(t: TestContext, reply: Reply) {
  const { run, common, sessionRpc, configure, home, cwd } = setup(t);
  const fake = codex(reply);
  const port = await listen(t, fake.handler);
  const upstream = createUpstream(new URL(`http://127.0.0.1:${port}`));
  const proxy = createProxy(upstream, () => {}, undefined, home, {}, undefined, upstream);
  const parents = new Map<string, string | string[] | undefined>();
  proxy.on('request', req => {
    if (req.method !== 'POST') return;
    const id = req.headers['session-id'];
    if (typeof id === 'string' && !parents.has(id)) parents.set(id, req.headers['x-mc-parent']);
  });
  t.after(() => { proxy.close(); proxy.closeAllConnections(); upstream.destroy(); });
  const address = Number((await bind(proxy)).port);
  configure(address);
  // RPC exposes /fork and /compact, but /tree navigation needs a command context.
  const tree = join(home, 'tree.ts');
  writeFileSync(tree, `export default function (pi) {
    pi.registerCommand('test-tree', { handler: async (args, ctx) => {
      const [id, summarize] = args.split(' ');
      await ctx.navigateTree(id, { summarize: !!summarize });
    } });
  }`);

  async function session(body: (send: typeof command) => Promise<void>, file?: string) {
    const proc = run([address], ...sessionRpc, '-e', tree, '--model', model, ...file ? ['--session', file] : []);
    const lines = createInterface({ input: proc.child.stdout })[Symbol.asyncIterator]();
    async function command(type: string, fields: object = {}, until = 'response') {
      proc.child.stdin.write(JSON.stringify({ type, ...fields }) + '\n');
      const compactions: { reason: string; aborted: boolean }[] = [];
      for (;;) {
        const line = await lines.next();
        assert.ok(!line.done, proc.errors());
        const event = JSON.parse(line.value) as {
          type: string; success?: boolean; reason: string; aborted: boolean; message?: { errorMessage?: string };
          data: { sessionId: string; sessionFile: string; model: { contextWindow: number }; leafId: string;
            messages: { entryId: string; text: string }[]; summary: string };
        };
        assert.notEqual(event.success, false, line.value);
        if (event.type === 'message_end') assert.equal(event.message?.errorMessage, undefined);
        if (event.type === 'compaction_end') compactions.push({ reason: event.reason, aborted: event.aborted });
        if (event.type === until) return { data: event.data, compactions };
      }
    }
    try {
      await body(command);
    } finally {
      await proc.stop();
      assert.doesNotMatch(proc.errors(), /Blocked non-test connection/);
    }
  }
  function history() {
    const input = fake.seen.at(-1)!.input;
    return JSON.stringify(input.slice(input.findIndex(item => item.role === 'user')));
  }
  function state(id: string) {
    const dir = join(home, 'sessions', projectName(cwd), id);
    return JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as Snapshot;
  }
  async function print() {
    const proc = run([address], ...common, '--no-session', '--print', '--model', model, 'Print this.');
    proc.child.stdin.end();
    try {
      assert.match(await text(proc.child.stdout), /Printed/);
    } finally {
      await proc.stop();
      assert.doesNotMatch(proc.errors(), /Blocked non-test connection/);
    }
  }
  return { session, cwd, history, parents, state, print };
}

export function installedTests() {
  test('--print --no-session gets a normal saved proxy session', options, async t => {
    const { print, parents, state } = await installed(t, stream([message('done', 'Printed.')]));
    await print();
    assert.equal(parents.size, 1);
    assert.ok(state([...parents.keys()][0]!).chain.depth);
  });

  test('resume, switch away and back with /tree, then /fork before the last turn', options, async t => {
    const fold = { content: 'm00004–m00005 Inventory\nThe assistant read sample.txt and found the old records for the inventory.' };
    const { session, cwd, history, parents } = await installed(t, (res, body, n) => {
      const item = n >= 2 && n <= 6 ? call(String(n), 'read', { path: n === 2 ? 'sample.txt' : 'recent.txt' })
        : n === 7 ? call('hidden', 'compress', fold) : message(String(n), `Answer ${n}.`);
      stream([item])(res, body, n);
    });
    writeFileSync(join(cwd, 'sample.txt'), 'old inventory '.repeat(2400));
    writeFileSync(join(cwd, 'recent.txt'), 'recent stock '.repeat(2400));
    function folded() {
      assert.ok(history().includes('old records'), 'missing inventory fold');
      assert.ok(!history().includes('old inventory'), 'original inventory was sent');
    }
    const file = join(cwd, 'work.jsonl');
    let parent = '';
    await session(async send => {
      await send('prompt', { message: 'Start here.' }, 'agent_settled');
      await send('prompt', { message: 'Read the inventory.' }, 'agent_settled');
      folded();
      const { data } = await send('get_state');
      assert.equal(data.sessionFile, file);
      parent = data.sessionId;
      assert.ok(parent);
    }, file);
    await session(async send => {
      assert.equal((await send('get_state')).data.sessionId, parent);
      await send('prompt', { message: 'Parent only.' }, 'agent_settled');
      folded();
      const leaf = (await send('get_tree')).data.leafId;
      const { messages } = (await send('get_fork_messages')).data;
      const entry = (text: string) => messages.find(m => m.text === text)!.entryId;
      await send('prompt', { message: `/test-tree ${entry('Read the inventory.')} summarize` });
      await send('prompt', { message: 'Other branch.' }, 'agent_settled');
      assert.match(history(), /summary of a branch.*Other branch/s);
      assert.doesNotMatch(history(), /old records|old inventory|Parent only/);
      await send('prompt', { message: `/test-tree ${leaf}` });
      await send('prompt', { message: 'Back again.' }, 'agent_settled');
      assert.equal((await send('get_state')).data.sessionId, parent);
      folded();
      assert.match(history(), /Parent only.*Back again/s);
      assert.doesNotMatch(history(), /Other branch/);
      await send('fork', { entryId: entry('Parent only.') });
      const fork = (await send('get_state')).data.sessionId;
      assert.notEqual(fork, parent);
      await send('prompt', { message: 'Fork instead.' }, 'agent_settled');
      assert.deepEqual([...parents], [[parent, undefined], [fork, parent]]);
      folded();
      assert.match(history(), /Fork instead/);
      assert.doesNotMatch(history(), /Parent only|Back again/);
    }, file);
  });

  test('only threshold compaction is cancelled, not manual /compact or overflow recovery', options, async t => {
    let tokens = 0;
    const { session, history, state } = await installed(t, (res, body, n) => {
      stream([message(String(n), 'Done.')], usage(tokens))(res, body, n);
    });
    await session(async send => {
      // Above the threshold, but below the window (which would trigger overflow recovery).
      const { sessionId, model: { contextWindow } } = (await send('get_state')).data;
      tokens = contextWindow - 1000;
      for (const message of ['First task.', 'Next task.']) {
        const { compactions } = await send('prompt', { message }, 'agent_settled');
        // pi may try again in preflight as well as after the reply.
        assert.ok(compactions.length > 0);
        for (const result of compactions) assert.deepEqual(result, { reason: 'threshold', aborted: true });
      }
      assert.match(history(), /First task.*Next task/s);
      const first = state(sessionId).state.messageRefs.byRef.m00001!;
      assert.ok(first);
      assert.match((await send('compact')).data.summary, /Summary\./);
      tokens = contextWindow + 1000;
      const { compactions } = await send('prompt', { message: 'Continue.' }, 'agent_settled');
      assert.deepEqual(compactions, [{ reason: 'overflow', aborted: false }]);
      assert.match(history(), /was compacted into the following summary.*Summary\..*Continue/s);
      assert.doesNotMatch(history(), /First task/);
      assert.equal(state(sessionId).state.messageRefs.byRaw[first], 'm00001');
    });
  });
}
