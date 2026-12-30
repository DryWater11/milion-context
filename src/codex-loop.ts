import type { IncomingMessage } from 'node:http';
import type { Block, OwnCall } from './engine/host.ts';
import { createFilter } from './filter.ts';
import { frame, maxRounds, sse, text, type Exchange } from './loop.ts';

type Turn = Exchange['turn'];
interface CodexExchange<B> {
  turn: Pick<Turn, 'response' | 'usage' | 'isOwnTool' | 'run' | 'feedback'> & { next(...args: Parameters<Turn['next']>): B };
  send: (body: B) => Promise<IncomingMessage>;
  write: Exchange['write'];
  onFailure: (render: (message: string) => string) => void;
  onTerminal?: () => void;
}

type Json = Record<string, unknown>;
interface Item extends Block { id: string; content?: Block[]; call_id?: string; name?: string; arguments?: string }
interface Event extends Block {
  response?: Json & { id: string; output?: Item[]; usage?: Json };
  output_index?: number;
  item?: Item;
  content_index?: number;
  part?: Block;
  delta?: string;
  text?: string;
}
interface Slot {
  id: string;
  index?: number;
  filters: Map<number, ReturnType<typeof createFilter>>;
  done?: Item;
  visibleDone?: Item;
}

function clean(text: string) {
  const filter = createFilter();
  return filter.push(text) + filter.flush();
}

function cleanPart(part: Block) {
  if (part.type === 'output_text' && typeof part.text === 'string') part.text = clean(part.text);
}

function filterText(event: Event, slot: Slot) {
  if (event.item?.type === 'message') event.item.content?.forEach(cleanPart);
  if (event.part) cleanPart(event.part);
  const part = event.content_index ?? 0;
  if (event.type === 'response.output_text.delta') {
    const filter = slot.filters.get(part) ?? createFilter();
    slot.filters.set(part, filter);
    event.delta = filter.push(event.delta!);
  }
  if (event.type === 'response.output_text.done') event.text = clean(event.text!);
  const tails: Event[] = [];
  if (event.type.endsWith('.done')) {
    for (const [index, filter] of slot.filters) {
      if (event.type !== 'response.output_item.done' && index !== part) continue;
      const delta = filter.flush();
      slot.filters.delete(index);
      if (delta) tails.push({ type: 'response.output_text.delta', output_index: slot.index, item_id: slot.id, content_index: index, delta });
    }
  }
  return tails;
}

async function httpError(reply: IncomingMessage): Promise<Event> {
  const body = await text(reply);
  try {
    const event = JSON.parse(body) as Event;
    if (event.type === 'error' || event.type === 'response.failed') return event;
    if (event.error) return { type: 'error', error: event.error };
    if (event.message) return { ...event, type: 'error' };
  } catch { /* A plain text error is also useful to pi. */ }
  return { type: 'error', message: body || 'Upstream refused the request after a compression' };
}

/** Join Responses streams without exposing proxy calls or restarting pi's output slots. */
export async function codexLoop<B>({ turn, send, write, onFailure, onTerminal }: CodexExchange<B>, first: IncomingMessage) {
  let reply = first;
  let sequence = 0;
  let responseId: string | undefined;
  const output: Item[] = [];
  const ids = new Set<string>();
  const emit = (event: Event) => {
    if (event.type === 'response.output_item.done') output[event.output_index!] = event.item!;
    return write(frame({ ...event, sequence_number: sequence++ }));
  };
  function joined(event: Event) {
    const response = event.response;
    // A refusal may precede creation and may list calls that were never streamed.
    if (response) {
      response.id = responseId ?? response.id;
      if ('output' in response) response.output = output.filter(Boolean);
    }
    if ('response_id' in event && responseId) event.response_id = responseId;
    if ('output' in event) event.output = output.filter(Boolean);
    return event;
  }
  function upstreamError(event: Event, raw?: string) {
    if (event.response || 'response_id' in event || 'output' in event) return emit(joined(event));
    return write(raw ?? frame(event));
  }
  onFailure(message => frame({ type: 'response.failed', sequence_number: sequence,
    response: { id: responseId, status: 'failed', output: output.filter(Boolean), error: { message } } }));

  async function marker(text: string) {
    const id = `msg_${crypto.randomUUID().replaceAll('-', '')}`;
    ids.add(id);
    const item: Item = { type: 'message', id, role: 'assistant', status: 'in_progress', content: [] };
    const index = { output_index: output.length };
    const at = { ...index, item_id: id, content_index: 0 };
    const part = { type: 'output_text', annotations: [], text };
    await emit({ type: 'response.output_item.added', ...index, item });
    await emit({ type: 'response.content_part.added', ...at, part: { ...part, text: '' } });
    await emit({ type: 'response.output_text.delta', ...at, delta: text });
    await emit({ type: 'response.output_text.done', ...at, text });
    await emit({ type: 'response.content_part.done', ...at, part });
    const done = { ...item, status: 'completed', content: [part] };
    await emit({ type: 'response.output_item.done', ...index, item: done });
  }

  for (let round = 1; ; round++) {
    const slots = new Map<number, Slot>();
    let nextIndex = output.length;
    // Once a harness call appears, the marker must precede the entire remaining
    // stream. Queue events, not slots, to preserve interleaved deltas as well.
    let bufferStart = Infinity;
    const buffered: Event[] = [];
    const visible = async (event: Event) => {
      if (bufferStart !== Infinity && (event.output_index ?? Infinity) >= bufferStart) buffered.push(event);
      else await emit(event);
    };
    let created = false;
    let terminal: Event | undefined;
    // After the loop, sse() reads the rest briefly for reuse, then closes even a provider that keeps sending heartbeats.
    for await (const { raw, event } of sse<Event>(reply, true, onTerminal)) {
      if (!event) {
        if (created) await write(raw);
        continue;
      }
      if (event.type === 'error' || event.type === 'response.failed') {
        onTerminal?.();
        if (!created && round === 1) turn.response(400);
        await upstreamError(event, raw);
        return round;
      }
      if (event.type === 'response.created') {
        if (created) throw new Error('Duplicate Codex response start');
        created = true;
        if (round === 1) {
          responseId = event.response!.id;
          await emit(event);
        }
        continue;
      }
      if (['response.completed', 'response.incomplete', 'response.done'].includes(event.type)) {
        onTerminal?.();
        terminal = event;
        break;
      }
      if (event.output_index === undefined) {
        if (round === 1 || !event.response) await visible(event);
        continue;
      }
      const key = event.output_index;
      let slot = slots.get(key);
      if (!slot && event.item) {
        const { type, id } = event.item;
        const call = type === 'function_call' || type === 'custom_tool_call';
        const own = type === 'function_call' && turn.isOwnTool(event.item.name);
        let visibleId = id || `mc_${round}_${key}`;
        while (ids.has(visibleId)) visibleId += `_${round}_${key}`;
        if (!own) ids.add(visibleId);
        if (call && !own && bufferStart === Infinity) bufferStart = nextIndex;
        slot = { id: visibleId, index: own ? undefined : nextIndex++, filters: new Map() };
        slots.set(key, slot);
      }
      if (!slot || slot.done) throw new Error('Unexpected Codex output item event');
      if (slot.index !== undefined) {
        event.output_index = slot.index;
        for (const tail of filterText(event, slot)) await visible(tail);
      }
      const original = event.item;
      if (original) event.item = { ...original, id: slot.id };
      if (event.type === 'response.output_item.done') {
        slot.done = original;
        slot.visibleDone = event.item;
      }
      if (event.item_id !== undefined) event.item_id = slot.id;
      if (slot.index !== undefined) await visible(event);
    }
    if (!created || !terminal?.response) throw new Error('Upstream ended the Codex stream early');
    if ((terminal.response.output?.length ?? 0) > slots.size) throw new Error('Missing Codex output item events');
    const response = terminal.response;
    const blocks: Item[] = [];
    const calls: OwnCall[] = [];
    for (const [key, slot] of slots) {
      const item = slot.done;
      if (!item) throw new Error('Upstream sent an incomplete Codex item');
      // Some providers only include the encrypted reasoning in the terminal output.
      const final = response.output?.[key];
      if (item.type === 'reasoning' && final?.encrypted_content) {
        item.encrypted_content = final.encrypted_content;
        slot.visibleDone!.encrypted_content = final.encrypted_content;
      }
      blocks.push(item);
      if (slot.index === undefined) calls.push({ id: item.call_id!, name: item.name!, json: item.arguments! });
    }
    const usage = response.usage ?? {};
    turn.usage(typeof usage.input_tokens === 'number' ? usage.input_tokens : 0, usage, response.input_transformations);
    const outcomes = response.status === 'completed' && terminal.type !== 'response.incomplete' ? turn.run(calls) : [];
    const { lines, stuck } = turn.feedback(outcomes);
    for (const line of lines) await marker(line);
    for (const event of buffered) {
      if (event.output_index !== undefined) event.output_index += lines.length;
      await emit(event);
    }
    if (!outcomes.length || buffered.length || stuck || round === maxRounds) {
      // Keep the completed stop at our round limit. A synthetic length stop makes
      // pi compact and retry; other incomplete reasons discard the reply.
      await emit(joined(terminal));
      return round;
    }
    reply = await send(turn.next(blocks, outcomes));
    if (reply.statusCode !== 200) {
      await upstreamError(await httpError(reply));
      return round + 1;
    }
  }
}
