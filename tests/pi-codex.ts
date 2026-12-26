import type { RequestListener, ServerResponse } from 'node:http';
import { buffer } from 'node:stream/consumers';
import { zstdDecompressSync } from 'node:zlib';

export const model = 'gpt-6.3-astra';
export type Item = { type?: string; role?: string; id?: string; name?: string; call_id?: string; content?: unknown; output?: unknown; tools?: Item[] };
export type Body = { input: Item[]; tools: Item[] };
export type Reply = (res: ServerResponse, body: Body, round: number) => void;
export const refused = { type: 'error', code: 'invalid_request_error', message: 'Unpaired function call', param: 'input' };
export const event = (value: { type: string }) => `event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`;
export const sse = (res: ServerResponse) => res.writeHead(200, { 'content-type': 'text/event-stream' });

export function codex(reply: Reply) {
  const seen: Body[] = [], raw: string[] = [];
  const handler: RequestListener = (req, res) => void buffer(req).then(data => {
    const encoded = req.headers['content-encoding'] === 'zstd';
    const bytes = (encoded ? zstdDecompressSync(data) : data).toString();
    const body = JSON.parse(bytes) as Body;
    if (encoded && !('prompt_cache_key' in body)) return stream([message('summary', 'Summary.')])(res, body, 0);
    raw.push(bytes);
    seen.push(body);
    const pending = new Set<string>();
    for (const item of body.input) {
      const isCall = item.type === 'function_call' || item.type === 'custom_tool_call';
      if (!isCall && item.type !== 'function_call_output' && item.type !== 'custom_tool_call_output') continue;
      if (!isCall && item.call_id === undefined) continue;
      const id = `${item.type!.replace(/_output$/, '')}:${item.call_id}`;
      if (!item.call_id || (isCall ? pending.has(id) : !pending.delete(id))) return sse(res).end(event(refused));
      if (isCall) pending.add(id);
    }
    if (pending.size) return sse(res).end(event(refused));
    reply(res, body, seen.length);
  }, () => res.destroy());
  return { seen, raw, handler };
}

export const call = (id: string, name: string, args: object) => ({ type: 'function_call' as const, id: `fc_${id}`, call_id: `call_${id}`,
  status: 'completed', name, arguments: JSON.stringify(args) });
export const message = (id: string, value: string) => ({ type: 'message' as const, id: `msg_${id}`, role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', annotations: [], text: value }] });
export const reasoning = (id: string) => ({ type: 'reasoning' as const, id: `rs_${id}`, summary: [], encrypted_content: `encrypted_${id}` });
type Output = ReturnType<typeof call | typeof message | typeof reasoning>;
export const usage = (input_tokens: number, cached_tokens?: number) => ({ input_tokens, output_tokens: 10, total_tokens: input_tokens + 10,
  input_tokens_details: cached_tokens === undefined ? {} : { cached_tokens } });

export function stream(output: Output[], tokens = usage(24000, 1000)): Reply {
  return (res, _, round) => {
    sse(res);
    let sequence = 0;
    function emit(type: string, fields: object) {
      const frame = { type, sequence_number: sequence++, ...fields };
      res.write(event(frame));
    }
    const response = { id: `resp_${round}`, object: 'response', model, status: 'in_progress', output: [] };
    emit('response.created', { response });
    for (const [output_index, item] of output.entries()) {
      const at = { output_index, item_id: item.id };
      const start = item.type === 'reasoning' ? { type: item.type, id: item.id, summary: [] }
        : { ...item, status: 'in_progress', ...item.type === 'message' ? { content: [] } : { arguments: '' } };
      emit('response.output_item.added', { output_index, item: start });
      if (item.type === 'function_call') {
        emit('response.function_call_arguments.delta', { ...at, delta: item.arguments });
        emit('response.function_call_arguments.done', { ...at, name: item.name, arguments: item.arguments });
      } else if (item.type === 'message') {
        const index = { ...at, content_index: 0 }, part = item.content[0]!;
        emit('response.content_part.added', { ...index, part: { ...part, text: '' } });
        for (const delta of [part.text.slice(0, 6), part.text.slice(6)]) if (delta) emit('response.output_text.delta', { ...index, delta });
        emit('response.output_text.done', { ...index, text: part.text });
        emit('response.content_part.done', { ...index, part });
      }
      emit('response.output_item.done', { output_index, item });
    }
    emit('response.completed', { response: { ...response, status: 'completed', output, usage: tokens } });
    res.end();
  };
}
