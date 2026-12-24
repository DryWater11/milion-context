// Stream rules adapted from billion-context 0.1.219, src/loop/tag-echo-filter.ts.
// Models also echo misspelled names: one extra a/c/p/i, or these observed variants.
const names = new Set(['accessp', 'acacp', 'acb']);
for (const core of ['acp', 'apc', 'cap', 'cpa', 'pac', 'pca']) {
  names.add(core);
  for (let i = 0; i <= core.length; i++) {
    for (const ch of 'acpi') names.add(core.slice(0, i) + ch + core.slice(i));
  }
}
const name = `(?:${[...names].join('|')})`;
// Hold only prefixes that can still complete, not arbitrary words after '<'.
const heads = new Set<string>();
for (const n of names) {
  for (const head of [`<${n}/`, `</${n}`]) {
    for (let i = 1; i <= head.length; i++) heads.add(head.slice(0, i));
  }
}
// A misspelling such as <cap is also ordinary code. Require actual attributes,
// and use the same grammar for complete tags, partial deltas and EOF.
const key = '(?:tokens|type|time)';
const keyPrefix = '(?:t|to|tok|toke|token|ty|typ|ti|tim)';
const value = String.raw`(?:"[^"<>]*"|'[^'<>]*'|[\w.:+-]+)`;
const quote = String.raw`(?:"[^"<>]*|'[^'<>]*)`;
const assign = String.raw`\s+${key}\s*=\s*`;
const attr = `${assign}${value}`;
const attrs = `(?:${attr})*`;
// <acp=1> is the specific malformed shorthand attested in tag-echo-filter.ts.
const close = new RegExp(String.raw`</${name}\s{0,32}>`, 'i');
const tag = new RegExp(String.raw`<${name}${attrs}\s*/?>|<acp=1>|${close.source}`, 'i');
const partial = new RegExp(String.raw`^<${name}${attrs}(?:\s*/?|\s+${keyPrefix}|\s+${key}\s*|${assign}${quote}?)$`, 'i');
const partialClose = new RegExp(String.raw`^</${name}\s{0,32}$`, 'i');
const evidence = new RegExp(String.raw`^<${name}(?:${attr}|${assign}["'])`, 'i');
const tool = new RegExp(String.raw`^<${name}${attrs}\s+type\s*=\s*["']?\s*tool:`, 'i');
heads.add('<acp=');
heads.add('<acp=1');
const run = 'm\\d{4,}(?:\\s*(?:[–—,-]\\s*)?m\\d{4,})*';
const refs = new RegExp(`^\\s*${run}\\s*$`);
const pending = `${run}\\s*(?:[–—,-]\\s*)?(?:m\\d{0,3})?`;
const pendingBody = new RegExp(`^\\s*(?:m\\d{0,3}|(?:${pending})?(?:<|</[^<>]{0,32})?)$`);
const orphan = new RegExp(`(?<![\\w>])${run}\\s*$`);
const refTail = new RegExp(`(?<![\\w>])(?:${pending}|m\\d{0,3})$`);
const dead = new RegExp(`(?<![\\w>])${run}\\s*</[a-zA-Z]{0,32}(?![a-zA-Z])(?![^<>]{0,32}>)`, 'g');

const holdLimit = 4096;
const proseLimit = 80;

function createTags() {
  let held = '';
  let body: 'bare' | 'attributes' | 'discard' | undefined;
  let releasedBodies = 0;
  let dropped = false;
  let boundary = '';
  let afterWord = false;

  // Use the input character, not the last emitted one: a preceding tag or
  // broken ref may have been stripped at the previous delta boundary.
  function attached(text: string, index: number) {
    return index === 0 ? afterWord : /\w/.test(text[index - 1]!);
  }

  // Preserve the lookbehind across deltas, including when the first ref of a
  // range is part of a word but a later one starts after a separator.
  function refStart(pattern: RegExp, text: string) {
    const match = pattern.exec(boundary + text);
    return match ? match.index - boundary.length : text.length;
  }

  // Only a confirmed echo makes an unterminated ref + close head safe to remove.
  function release(text: string, nextTag = 0) {
    const clean = dropped || nextTag ? (boundary + text).replace(dead, (match: string, at: number) => {
      // Don't erase a unit that a shorter delta would already have released.
      if (match.length + 32 >= holdLimit) return match;
      if (!dropped && boundary.length + text.length - at + nextTag > holdLimit) return match;
      return '';
    }).slice(boundary.length) : text;
    if (clean) boundary = /[\w>]$/.test(clean) ? 'x' : '';
    return clean;
  }

  function hold(text: string, from: number) {
    // A later tag may be the first evidence the broken close is an echo.
    if (!dropped) {
      dead.lastIndex = 0;
      const broken = refStart(dead, text);
      if (text.length - broken < holdLimit) from = Math.min(from, broken);
    }
    // Ambiguity is never a reason to discard bytes. Stop waiting at the cap.
    if (text.length - from >= holdLimit) from = text.length;
    held = text.slice(from);
    afterWord = attached(text, from);
    return release(text.slice(0, from));
  }

  function tail(text: string) {
    const cut = text.lastIndexOf('<');
    const head = cut < 0 ? '' : text.slice(cut);
    const candidate = head.length < holdLimit && (partial.test(head) || partialClose.test(head) || heads.has(head.toLowerCase()));
    const start = candidate ? cut : text.length;
    let from = refStart(refTail, text.slice(0, start));
    if (text.length - from >= holdLimit) from = start;
    // The dead-close rule looks ahead up to 32 characters after the name
    // for '>'. Hold the entire unit until we can distinguish HTML from debris.
    if (/^<\/[a-zA-Z]{0,32}[^<>]{0,32}$/.test(head)) {
      const ref = refStart(orphan, text.slice(0, cut));
      if (ref < cut && text.length - ref < holdLimit) from = ref;
    }
    return hold(text, from);
  }

  function push(text: string) {
    let buf = held + text;
    held = '';
    let out = '';
    while (buf) {
      if (body) {
        const end = close.exec(buf);
        const stray = body !== 'discard' && /^\s*m\d{4,}\s*<\/[^<>]{1,32}>/.exec(buf);
        const inner = end && buf.slice(0, end.index);
        if (stray && stray[0].length <= holdLimit) {
          buf = buf.slice(stray[0].length);
        } else if (end && (body === 'discard' || (end.index + end[0].length <= holdLimit && (!inner?.trim() || refs.test(inner))))) {
          buf = buf.slice(end.index + end[0].length);
        } else if (!end && body === 'discard') {
          // Only a complete tool tag enters discard mode. Retain a possible close.
          held = buf.slice(-('</accessp'.length + 32));
          break;
        } else if (!end && buf.length < holdLimit && (buf.length <= proseLimit || pendingBody.test(buf))) {
          held = buf;
          break;
        } else {
          // Scan prose identically whether the close is here or in a later delta.
          // Only an orphan close may swallow a trailing citation.
          releasedBodies++;
        }
        body = undefined;
        continue;
      }

      const match = tag.exec(buf);
      if (!match) return out + tail(buf);
      const token = match[0];
      const adjacent = attached(buf, match.index);
      afterWord = false;
      let prefix = buf.slice(0, match.index);
      buf = buf.slice(match.index + token.length);
      // Adjacent aliases can be generics (Vec<Cap>) or comparisons. Only a
      // paired ref payload disambiguates a bare alias from an ordinary type.
      if (token.length > holdLimit) {
        out += release(prefix + token);
        continue;
      }
      if (adjacent && /^<\w+\s*>$/.test(token) && !/^<acp[>\s]/i.test(token)) {
        const end = close.exec(buf);
        if (token.length + buf.length < holdLimit && pendingBody.test(buf)) {
          afterWord = adjacent;
          return out + hold(prefix + token + buf, prefix.length);
        }
        if (!end || token.length + end.index + end[0].length > holdLimit || !refs.test(buf.slice(0, end.index))) {
          out += release(prefix + token);
          continue;
        }
      }
      if (token.startsWith('</')) {
        if (releasedBodies) releasedBodies--;
        else {
          const ref = refStart(orphan, prefix);
          if (prefix.length - ref + token.length <= holdLimit) prefix = prefix.slice(0, ref);
        }
      } else if (!token.endsWith('/>') && !/^<\w+=/.test(token)) {
        if (tool.test(token)) body = 'discard';
        else body = /\s/.test(token) ? 'attributes' : 'bare';
      }
      out += release(prefix, token.length);
      dropped = true;
    }
    return out;
  }

  function flush() {
    let rest = held;
    held = '';
    if (body === 'discard' || (body && (refs.test(rest) || (body === 'attributes' && /^\s*m\d{0,3}$/.test(rest))))) return '';
    // An unclosed bare tag can still contain prose with a malformed close.
    let out = '';
    if (body && tag.test(rest)) {
      body = undefined;
      out = push(rest);
      rest = held;
      held = '';
    }
    const cut = rest.lastIndexOf('<');
    const head = rest.slice(cut);
    if (cut >= 0 && partial.test(head) && evidence.test(head)) rest = rest.slice(0, cut);
    return out + release(rest);
  }
  return { push, flush };
}

// One model text block. Never feed thinking, tool arguments or proxy markers here.
export function createFilter() {
  const tags = createTags();
  let line: 'start' | 'prose' | 'marker' = 'start';
  let prefix = '';

  function lines(text: string) {
    let buf = prefix + text;
    prefix = '';
    let out = '';
    while (buf) {
      if (line === 'start') {
        if (/^[📦📤🔍📊❌][ \t]?\[ACP\]/u.test(buf)) line = 'marker';
        else if (/^(?:[\uD800-\uDBFF]|[📦📤🔍📊❌][ \t]?(?:\[|\[A|\[AC|\[ACP)?)$/u.test(buf)) {
          prefix = buf;
          break;
        } else line = 'prose';
      }
      const nl = buf.indexOf('\n');
      if (line === 'prose') out += nl < 0 ? buf : buf.slice(0, nl + 1);
      if (nl < 0) break;
      buf = buf.slice(nl + 1);
      line = 'start';
    }
    return out;
  }

  return {
    push(text: string) { return lines(tags.push(text)); },
    flush() {
      const rest = lines(tags.flush()) + prefix;
      prefix = '';
      return rest;
    },
  };
}
