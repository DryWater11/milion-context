import { createFilter } from './filter.ts';
import type { IncomingMessage } from 'node:http';
import type { Block, Body, OwnCall, Turn } from './engine/host.ts';

export const maxRounds = 10;

type Json = Record<string, unknown>;
interface Event { type: string; index?: number; content_block?: Block; delta?: Json; message?: Json; usage?: Json; [key: string]: unknown }
interface Round { blocks: Block[]; calls: OwnCall[]; harness: Event[][]; usage: Json; terminal: Event | null; stop: string }

export interface Exchange {
  turn: Turn;
  send: (body: Body) => Promise<IncomingMessage>;
  write: (text: string) => Promise<void>;
}

export const frame = (event: { type: string; [key: string]: unknown }) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

/** Reads what is left of a reply, so that its connection can be reused. A reply that does not end soon is closed. */
function drain(reply: IncomingMessage) {
  if (reply.readableEnded || reply.destroyed) return;
  const timer = setTimeout(() => reply.destroy(), 1000).unref();
  reply.once('close', () => clearTimeout(timer)).resume();
}

export async function* sse<T = Event>(reply: IncomingMessage, allowDone = false, onDone?: () => void) {
  const decoder = new TextDecoder();
  let pending = '';
  const boundary = allowDone ? /((?:\r\n|\r(?!\n)|\n){2})/ : /(\r?\n\r?\n)/;
  function parse(raw: string, separator = '\n\n') {
    const data = raw.split(allowDone ? /\r\n?|\n/ : /\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (allowDone && data === '[DONE]') return;
    return { raw: raw + separator, event: data ? JSON.parse(data) as T : null };
  }
  let afterCR = false;
  try {
    for await (const chunk of allowDone ? reply.iterator({ destroyOnReturn: false }) : reply) {
      const text = decoder.decode(chunk as Buffer, { stream: true });
      if (!text) continue;
      pending += afterCR && text.startsWith('\n') ? text.slice(1) : text;
      const events = pending.split(boundary);
      pending = events.pop()!;
      // A bare CR terminates a Codex event immediately, even on an open socket.
      afterCR = !pending && !!events.at(-1)?.endsWith('\r');
      for (let i = 0; i < events.length; i += 2) {
        const parsed = parse(events[i]!, allowDone ? events[i + 1] : undefined);
        if (!parsed) {
          onDone?.();
          return;
        }
        yield parsed;
      }
    }
    if (allowDone && pending) {
      const last = parse(pending + decoder.decode());
      if (last) yield last;
    }
  } finally {
    if (allowDone) drain(reply);
  }
}

function addDelta(block: Block, delta: Json) {
  if (delta.type === 'text_delta') block.text = `${block.text as string ?? ''}${delta.text as string}`;
  else if (delta.type === 'thinking_delta') block.thinking = `${block.thinking as string ?? ''}${delta.thinking as string}`;
  else if (delta.type === 'signature_delta') block.signature = `${block.signature as string ?? ''}${delta.signature as string}`;
  else if (delta.type === 'citations_delta') block.citations = [...(block.citations as unknown[] | null) ?? [], delta.citation];
}

function parseInput(json: string): unknown {
  try {
    const input: unknown = json ? JSON.parse(json) : {};
    if (input && typeof input === 'object' && !Array.isArray(input)) return input;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // billion-context loop/core.ts: replay malformed arguments as a valid object.
    return { _bili: 'model produced non-JSON tool-call arguments; replaced with this valid placeholder so the continuation request stays parseable — see the tool result' };
  }
  return {};
}

export function contextTokens(usage: Json) {
  const count = (key: string) => typeof usage[key] === 'number' ? usage[key] : 0;
  return count('input_tokens') + count('cache_read_input_tokens') + count('cache_creation_input_tokens');
}

/** Later non-zero values win: some frames repeat the input counts as 0. */
function mergeUsage(usage: Json, update: Json = {}) {
  for (const [key, value] of Object.entries(update)) if (value || !usage[key]) usage[key] = value;
}

/** Streams a reply to the harness, joining rounds in which the model called only our tools. */
export async function relayStream({ turn, send, write }: Exchange, first: IncomingMessage) {
  let reply = first;
  let nextIndex = 0;
  for (let round = 1; ; round++) {
    const result = await readRound(reply, round);
    if (!result) return round;
    turn.usage(contextTokens(result.usage), result.usage);
    // A reply cut off by a limit may hold half a call: it ends here, for the harness to resume.
    const outcomes = result.stop === 'tool_use' ? turn.run(result.calls) : [];
    const { lines, stuck } = turn.feedback(outcomes);
    for (const text of lines) {
      const index = nextIndex++;
      await write(frame({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } }) +
        frame({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } }) + frame({ type: 'content_block_stop', index }));
    }
    // Claude Code sees the markers before the harness calls, even when the model called Bash first.
    for (const events of result.harness) {
      const index = nextIndex++;
      for (const event of events) await write(frame({ ...event, index }));
    }
    if (!outcomes.length || result.harness.length || stuck || round === maxRounds) {
      const stop = outcomes.length && !result.harness.length ? 'max_tokens' : result.stop;
      const { terminal } = result;
      // At least 1, or the size sent at the start would stay and be added to the cache counts.
      const usage = contextTokens(result.usage) ? { ...result.usage, input_tokens: result.usage.input_tokens || 1 } : result.usage;
      await write(frame({ ...terminal!, delta: { ...terminal!.delta, stop_reason: stop }, usage }));
      await write(frame({ type: 'message_stop' }));
      return round;
    }
    reply = await send(turn.next(result.blocks, outcomes));
    if (reply.statusCode !== 200) {
      await write(frame(await upstreamError(reply)));
      return round + 1;
    }
  }

  async function readRound(source: IncomingMessage, round: number): Promise<Round | null> {
    const result: Round = { blocks: [], calls: [], harness: [], usage: {}, terminal: null, stop: 'end_turn' };
    const open = new Map<number, { block: Block; json: string; index: number | null; events?: Event[]; filter?: ReturnType<typeof createFilter> }>();
    let ended = false;
    let failed = false;
    // Read to the real end: leaving earlier would destroy a reply that is still open.
    for await (const { raw, event } of sse(source)) {
      if (ended) continue;
      if (!event) {
        await write(raw);
        continue;
      }
      const slot = event.index === undefined ? undefined : open.get(event.index);
      switch (event.type) {
        case 'message_start':
          mergeUsage(result.usage, event.message?.usage as Json);
          // Claude Code shows these counts until the end replaces them. A fold in this reply makes the cache counts wrong, and
          // it keeps a start count whose end is 0: so the whole size goes into the one count that the end always replaces.
          if (round === 1) await write(frame({ ...event, message: { ...event.message, usage: { input_tokens: contextTokens(result.usage), output_tokens: 0 } } }));
          continue;
        case 'content_block_start': {
          const block = { ...event.content_block! };
          const own = block.type === 'tool_use' && turn.isOwnTool(block.name);
          const events = block.type === 'tool_use' && !own ? [event] : undefined;
          if (events) result.harness.push(events);
          const filter = block.type === 'text' ? createFilter() : undefined;
          if (filter && typeof block.text === 'string') block.text = filter.push(block.text);
          result.blocks.push(block);
          const index = own || events ? null : nextIndex++;
          open.set(event.index!, { block, json: '', index, events, filter });
          if (index !== null) await write(frame({ ...event, content_block: block, index }));
          continue;
        }
        case 'content_block_delta':
        case 'content_block_stop':
          if (!slot) throw new Error(`Upstream sent ${event.type} for a block that is not open`);
          if (slot.events) {
            slot.events.push(event);
            if (event.type === 'content_block_stop') open.delete(event.index!);
            continue;
          }
          if (slot.filter && event.delta?.type === 'text_delta') {
            event.delta.text = slot.filter.push(event.delta.text as string);
          }
          if (event.delta?.type === 'input_json_delta') slot.json += event.delta.partial_json as string;
          else if (event.delta) addDelta(slot.block, event.delta);
          if (event.type === 'content_block_stop') {
            open.delete(event.index!);
            const tail = slot.filter?.flush();
            if (tail) {
              const delta = { type: 'text_delta', text: tail };
              addDelta(slot.block, delta);
              await write(frame({ type: 'content_block_delta', index: slot.index!, delta }));
            }
            if (slot.index === null) result.calls.push({ id: slot.block.id as string, name: slot.block.name as string, json: slot.json });
            if (slot.index === null || slot.json) slot.block.input = parseInput(slot.json);
          }
          if (slot.index !== null) await write(frame({ ...event, index: slot.index }));
          continue;
        case 'message_delta':
          mergeUsage(result.usage, event.usage);
          result.terminal = { ...result.terminal, ...event, delta: { ...result.terminal?.delta, ...event.delta } };
          if (typeof event.delta?.stop_reason === 'string') result.stop = event.delta.stop_reason;
          continue;
        case 'message_stop':
          if (!result.terminal || open.size) throw new Error('Upstream sent an incomplete reply');
          ended = true;
          continue;
        case 'error':
          await write(raw);
          ended = failed = true;
          continue;
        default:
          await write(raw);
      }
    }
    if (!ended) throw new Error('Upstream ended the stream early');
    return failed ? null : result;
  }
}

/** The same for a request with `stream: false`. Returns the joined message, or upstream's error reply. */
export async function relayMessage({ turn, send }: Omit<Exchange, 'write'>, first: IncomingMessage) {
  let reply = first;
  const content: Block[] = [];
  for (let round = 1; ; round++) {
    const message = JSON.parse(await text(reply)) as Json & { content: Block[]; usage?: Json };
    turn.usage(contextTokens(message.usage ?? {}), message.usage);
    const own = message.content.filter(block => block.type === 'tool_use' && turn.isOwnTool(block.name));
    content.push(...message.content.filter(block => block.type !== 'tool_use'));
    const outcomes = message.stop_reason === 'tool_use'
      ? turn.run(own.map(block => ({ id: block.id as string, name: block.name as string, json: JSON.stringify(block.input) }))) : [];
    const { lines, stuck } = turn.feedback(outcomes);
    const harness = message.content.filter(block => block.type === 'tool_use' && !own.includes(block));
    content.push(...lines.map(text => ({ type: 'text', text })), ...harness);
    if (!outcomes.length || harness.length || stuck || round === maxRounds) {
      const stopped = outcomes.length && !harness.length;
      return { rounds: round, status: 200, body: { ...message, content, ...(stopped ? { stop_reason: 'max_tokens' } : {}) } };
    }
    reply = await send(turn.next(message.content, outcomes));
    if (reply.statusCode !== 200) return { rounds: round + 1, status: reply.statusCode!, body: await upstreamError(reply) };
  }
}

export async function text(reply: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of reply) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString();
}

async function upstreamError(reply: IncomingMessage): Promise<Event> {
  const body = await text(reply);
  try {
    const error = JSON.parse(body) as Event;
    if (error.type === 'error') return error;
  } catch { /* Not JSON: described below. */ }
  return { type: 'error', error: { type: 'api_error', message: `Upstream answered ${reply.statusCode} after a compression` } };
}
