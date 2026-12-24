import { crc32, deflateSync } from 'node:zlib';

type Block = Record<string, unknown>;
export interface Message { role: string; content: Block[] }
export interface Turn {
  user: Block[];
  rounds: Block[][];
  usage?: number;
  lane?: 'main' | 'subagent' | 'workflow' | 'compaction' | 'side_reply';
  restart?: boolean;
  fork?: boolean;
}
export interface Features { largeResults?: boolean; images?: boolean }
export interface Conversation { name: string; features?: Features; history?: Message[]; turns: Turn[] }

export const text = (text: string) => ({ type: 'text', text });
const call = (name: string, input: Block = {}) => ({ type: 'tool_use', id: `toolu_${name}`, name, input });
const bash = call('Bash', { command: 'list-crates' });
const result = (content: string | Block[]) => ({ type: 'tool_result', tool_use_id: bash.id, content });
const done = [text('Inventory checked.')];
const ask = (question: string, ...rounds: Block[][]): Turn => ({ user: [text(question)], rounds: rounds.length ? rounds : [done] });
const fold = call('compress', { content: 'm00004–m00005 Inventory\nThe old manifest lists blue crates of pears in bay seven. All labels checked.' });
const compress = ask('Save the old manifest.', [fold], done);
const next = ask('Which bay?');

// A resumed harness history: enough text beyond the manifest to put it
// outside both the recent-message and the recent-token protection windows.
const history: Message[] = [
  { role: 'assistant', content: [text('Blue crates of pears in bay seven. '.repeat(220))] },
  { role: 'user', content: [text('Check the labels.')] },
  { role: 'assistant', content: [text('Labels checked.')] },
  { role: 'user', content: [text('Read the current ledger.')] },
  { role: 'assistant', content: [text('New ledger: green crates of apples. '.repeat(850))] },
];
const resumed = (name: string, ...turns: Turn[]): Conversation => ({ name, history, turns });
// Decompress is a copy, not an unfold. Give the child a second foldable
// range instead, so a shared state would hide the labels from the parent.
function branched(name: 'fork' | 'subagent'): Conversation {
  const labels = { role: 'assistant', content: [text('All serial numbers verified. '.repeat(230))] };
  const branch = ask('Save the label checks.', [call('compress', {
    content: 'm00006–m00007 Labels\nEvery serial number was verified. The current ledger is next.',
  })], done);
  if (name === 'fork') branch.fork = true;
  else branch.lane = 'subagent';
  return { name, history: history.with(2, labels), turns: [compress, branch, ask('Back to the original.')] };
}

// The reference exports retrieved results >= 4000 tokens to a file. Read
// two distinct pages below that threshold so they don't get stored again.
export const pages = ['Crate of ripe fruit. '.repeat(700), 'Crate of green fruit. '.repeat(700)];
export const largeResult = pages.join('');
const reads = pages.map((_, i) => ({ ...bash, id: `toolu_page_${i}`, input: { command: `read-page m00006.txt ${i + 1}` } }));

// A 3200 × 4 grayscale PNG. Adjacent pixels average to gray at half size.
function uint(n: number) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(n);
  return bytes;
}
function chunk(name: string, data: Buffer) {
  const body = Buffer.concat([Buffer.from(name), data]);
  return Buffer.concat([uint(data.length), body, uint(crc32(body))]);
}
const row = Buffer.alloc(3201); // filter byte then 3200 pixels
for (let i = 0; i < 1600; i++) {
  row[2 * i + 1] = i % 256;
  row[2 * i + 2] = 255 - i % 256;
}
export const image = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'),
  chunk('IHDR', Buffer.concat([uint(3200), uint(4), Buffer.from([8, 0, 0, 0, 0])])),
  chunk('IDAT', deflateSync(Buffer.concat([row, row, row, row]))), chunk('IEND', Buffer.alloc(0)),
]).toString('base64');

const label = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: image } };

export const cases: Conversation[] = [
  { name: 'plain', turns: [ask('List crates.', [{ type: 'thinking', thinking: '', signature: 'sig_inventory' }, bash]),
    { user: [result('seven')], rounds: [done] }, next] },
  { name: 'workflow', turns: [{ ...next, lane: 'workflow' }] },
  { name: 'nudges', history: [{ role: 'assistant', content: [text('Apricot ledger. '.repeat(15500))] }, ...history.slice(1)],
    turns: [{ ...next, usage: 175000 }, { ...ask('Read on.'), usage: 249000 }, ask('One more page.')] },
  resumed('compress', compress, next, ask('And the fruit?')),
  resumed('mixed', ask('Save and list.', [fold, bash]), { user: [result('seven')], rounds: [done] }),
  resumed('failure', ask('Save.', [call('compress', { content: 'not a range' })], done)),
  resumed('decompress', compress, ask('Restore.', [call('decompress', { blockId: 'b1' })], done)),
  resumed('search', compress, ask('Find pears.', [call('search_context', { query: 'pears' })], done)),
  resumed('status', compress, ask('Show usage.', [call('acp_status')], done)),
  branched('subagent'),
  resumed('compaction', compress, { ...ask('Summarize the ledger.'), lane: 'compaction' }),
  resumed('side-reply', compress, { ...next, lane: 'side_reply' }),
  branched('fork'),
  resumed('resume', compress, { ...next, restart: true }),
  { name: 'large-off', turns: [ask('List crates.', [bash]), { user: [result(largeResult)], rounds: [done] }] },
  { name: 'image-off', turns: [{ user: [text('Read the label.'),
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: image } }], rounds: [done] }] },
  { name: 'large', features: { largeResults: true }, turns: [ask('List crates.', [bash]),
    { user: [result(largeResult)], rounds: [[call('acp_retrieve', { ref: 'm00006' })], reads] },
    { user: pages.map((page, i) => ({ ...result(page), tool_use_id: reads[i]!.id })), rounds: [done] }] },
  { name: 'image', features: { images: true }, history: [{ role: 'assistant', content: [text('Show me the label.')] }], turns: [
    { user: [text('Compare this label with the manifest.'), label], rounds: [[bash]] },
    { user: [result([label])], rounds: [done] },
    ask('Check the original label.', [call('acp_read_original_image', { ref: 'm00006' })], done),
  ] },
];
