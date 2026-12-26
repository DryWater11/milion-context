import { createHash } from 'node:crypto';
import type { AnthropicWireMessage, ResponseInputItem, ResponseContentPart } from '#acp-kernel/wire';
import type { OwnCall } from './host.ts';

const icons = new Map([['compress', '📦'], ['decompress', '📤'], ['search_context', '🔍'], ['acp_status', '📊'], ['acp_retrieve', '📦'], ['acp_read_original_image', '📦']]);

// A late reply may be appended to the new history. Reserve exact, fixed
// receipts at the boundary so stripping never needs a write by an old turn.
export const compacted = 'Compression FAILED: history was compacted meanwhile.';
export const lateMarkers = new Map([...icons].map(([name, icon]) => [name, name === 'compress'
  ? `\n❌ [ACP] ${compacted}\n` : `\n${icon} [ACP] ${name} ran on the pre-compact history.\n`]));

// billion-context 0.1.219 loop/core.ts: dedupe by the entire receipt, not its visible first line.
export function markers(results: readonly { call: OwnCall; ok: boolean; text: string }[], seen: Set<string>): string[] {
  const lines: string[] = [];
  for (const { call: { name }, text } of results) {
    const key = `${name}\0${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // The reference chooses the icon from the receipt wording, even for successful calls.
    const failed = text.includes('FAILED') || text.includes('not found') || text.includes('is required');
    const icon = failed ? '❌' : icons.get(name) ?? '📦';
    if (name === 'acp_status') {
      lines.push(`\n${icon} [ACP] acp_status result:\n[acp-status]\n${text.trim()}\n[/acp-status]\n`);
    } else {
      const first = text.trimStart().split('\n', 1)[0]!.trimEnd();
      lines.push(`\n${icon} [ACP] ${first.replace(/^\[/, '').replace(/\]$/, '').trim()}\n`);
    }
  }
  return lines;
}

// Forks inherit these receipts. Match them exactly without saving search IDs or export paths.
export function fingerprint(marker: string) {
  return marker.startsWith('\n') ? `${marker.length}:${createHash('sha256').update(marker).digest('hex')}` : marker;
}

function cleaner(emitted: ReadonlySet<string>) {
  const lengths = new Set([...emitted].map(key => parseInt(key, 10)));
  return function clean(text: string) {
    if (!emitted.size || !text.includes('[ACP]')) return text;
    // The harness may trim either edge newline. Pad for matching only, and
    // copy surviving slices from the original so adjacent prose is untouched.
    const padded = `\n${text}\n`;
    let from = 0, result = '';
    for (let i = 0; i >= 0; i = padded.indexOf('\n', i + 1)) {
      if (!padded.slice(i, i + 12).includes('[ACP]')) continue;
      for (const length of lengths) {
        if (padded[i + length - 1] !== '\n') continue;
        if (!emitted.has(fingerprint(padded.slice(i, i + length)))) continue;
        result += text.slice(from, Math.max(0, i - 1));
        from = i + length - 1;
        i = from;
        break;
      }
    }
    // Keep an empty slot as a space like billion-context marker/engine.ts, so refs don't shift.
    return from ? result + text.slice(from) || ' ' : text;
  };
}

export function stripResponses(items: ResponseInputItem[], emitted: ReadonlySet<string>) {
  const clean = cleaner(emitted);
  return items.map(item => {
    if (item.role !== 'assistant') return item;
    if (typeof item.content === 'string') return { ...item, content: clean(item.content) };
    if (!Array.isArray(item.content)) return item;
    const content = (item.content as ResponseContentPart[]).map(part => part.type === 'output_text' && typeof part.text === 'string'
      ? { ...part, text: clean(part.text) } : part);
    return { ...item, content };
  });
}

export function strip(messages: readonly AnthropicWireMessage[], emitted: ReadonlySet<string>): AnthropicWireMessage[] {
  const clean = cleaner(emitted);
  return messages.map(message => {
    if (message.role !== 'assistant') return message;
    const { content } = message;
    if (typeof content === 'string') return { ...message, content: clean(content) };
    return { ...message, content: content.map(block => block.type === 'text' ? { ...block, text: clean(block.text) } : block) };
  });
}
