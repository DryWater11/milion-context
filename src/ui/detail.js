import { ask, element, poll, size } from './app.js';
import { chart } from './chart.js';

/**
 * @typedef {{id:string, topic?:string, summary:string, active:boolean, before:number, after:number, at:number,
 *   tier:number, startRef?:string, endRef?:string, merged:string[]}} Block
 * @typedef {import('./app.js').Session & {version:string, created?:string, error?:string, blocks:Block[], modelContextLimit:number,
 *   maxContextPercent:number, samples:import('./chart.js').Sample[], folds:import('./chart.js').Fold[],
 *   cache?:{hit:number, fresh:number, folds:number, other:number}, scale?:number}} Detail
 * @typedef {{kind:'system'|'tools'|'block'|'result'|'conversation'|'call', role:string, ref?:string, tool?:string,
 *   block?:string, tokens:number, preview:string, key:string}} Entry
 * @typedef {{version:string, entries:Entry[]}} Context
 */

const names = { system: 'System prompt', tools: 'Tool definitions', block: 'Block summaries', result: 'Tool results',
  conversation: 'Conversation and tool calls', free: 'Free' };
const gone = 'This entry is no longer in the sent context.';

/** @param {Entry} entry */
function rowKey(entry) {
  return entry.block ? `block-${entry.block}` : `entry-${entry.key}`;
}

/** @param {Entry} entry */
function label(entry) {
  const { kind, role, tool } = entry;
  if (kind === 'system' || kind === 'tools') return names[kind];
  const action = kind === 'call' ? 'Tool call' : kind === 'result' ? 'Tool result' : '';
  return [role, action, tool].filter(Boolean).join(' · ');
}

/** Sizes are counted locally; `scale` is the session's measured ratio of real to local tokens. @param {Block} b @param {number} [scale] */
function tokens(b, scale = 1) {
  return `${Math.round(b.before * scale).toLocaleString()} → ${Math.round(b.after * scale).toLocaleString()} tokens`;
}

/** @param {number} n */
const requests = n => `${n.toLocaleString()} request${n === 1 ? '' : 's'}`;

/** @param {string} name @param {string} value @param {string[]} lines */
function tile(name, value, lines) {
  const node = element('div');
  node.append(element('h2', name), element('b', value), ...lines.map(line => element('span', line)));
  return node;
}

/** @param {Detail} data */
function cacheTiles({ cache, folds }) {
  if (!cache) return [tile('Cache hit rate', '—', ['No cache data yet. It starts with the next request.'])];
  const priced = folds.filter(f => f.priced);
  const paid = priced.filter(f => f.payback && f.payback.after >= f.payback.needed).length;
  const open = priced.filter(f => !f.payback || f.payback.after < f.payback.needed).slice(-3).map(({ blocks, payback: p }) =>
    `${blocks.join(', ')}: ${p ? `about ${requests(p.needed - p.after)} to go` : 'the next reply shows its cost'}`);
  return [
    tile('Cache hit rate', `${cache.hit.toFixed(1)}%`, [`New content ${cache.fresh.toFixed(1)}%`,
      `Cached again after folds ${cache.folds.toFixed(1)}%`, `Other misses, such as an expired cache ${cache.other.toFixed(1)}%`]),
    priced.length ? tile('Fold payback', `${paid} of ${priced.length} ${priced.length === 1 ? 'fold' : 'folds'} paid back`, open)
      : tile('Fold payback', '—', ['No measured folds yet.']),
  ];
}

/** @param {HTMLElement} section @param {string} id @param {string | undefined} agent @param {string} back */
export function detail(section, id, agent, back) {
  const path = `${id}${agent ? `/${agent}` : ''}`;
  const url = `/_mc/api/sessions/${path}`;
  const sent = `${url}/sent/context`;
  const headers = { 'X-MC-Control': '1' };
  const page = element('article');
  const link = element('a', agent ? '← Parent session' : '← Sessions');
  link.href = agent ? `#sessions/${id}` : back;
  const title = element('h1', agent || id);
  const meta = element('div');
  const remove = element('button', 'Delete');
  remove.className = 'delete';
  remove.hidden = true;
  const loading = element('p', 'Loading session…');
  const notice = element('p');
  notice.role = 'alert';
  const cache = element('div');
  cache.className = 'cache';
  const plot = element('div');
  const sizes = element('div');
  sizes.className = 'sizes';
  const columns = element('div');
  sizes.hidden = cache.hidden = plot.hidden = columns.hidden = true;
  columns.className = 'columns';
  const list = element('div');
  const side = element('div');
  const selected = element('div');
  const heading = element('h2');
  const info = element('div');
  const payback = element('div');
  const merged = element('div');
  const rewritten = element('p', 'This block was rewritten after it was sent.');
  const summary = element('pre');
  const show = element('button');
  const original = element('pre');
  selected.append(heading, info, payback, merged, rewritten, summary, show, original);
  const pending = element('div');
  const agents = element('div');
  const old = element('details');
  const toggle = element('summary');
  const inactive = element('div');
  old.append(toggle, inactive);
  side.append(selected, pending, agents, old);
  columns.append(list, side);
  const logs = element('a', 'View logs');
  logs.href = `#logs?session=${id.slice(0, 8)}`;
  page.append(link, ' · ', logs, remove, title, meta, loading, notice, cache, plot, sizes, columns);
  section.after(page);
  window.scrollTo(0, 0);
  const update = chart(plot, pickBlock);
  /** @type {Detail | undefined} */
  let data;
  /** @type {Context} */
  let context = { version: '', entries: [] };
  let chosen = '';
  let blockId = '';
  let loaded = '';
  /** @type {AbortController | undefined} */
  let originals;
  /** @type {Map<string, HTMLButtonElement>} */
  const rows = new Map();
  /** @type {AbortController | undefined} */
  let request;

  /** @param {string} id */
  function pickBlock(id) {
    pick(`block-${id}`);
  }

  /** @param {string} key */
  function pick(key) {
    const index = context.entries.findIndex(e => rowKey(e) === key);
    const entry = context.entries[index];
    const b = data?.blocks.find(b => entry ? b.id === entry.block : `block-${b.id}` === key);
    rows.get(chosen)?.setAttribute('aria-pressed', 'false');
    rows.get(key)?.setAttribute('aria-pressed', 'true');
    if (chosen !== key || (b?.id ?? '') !== blockId) {
      chosen = key;
      blockId = b?.id ?? '';
      originals?.abort();
      originals = undefined;
      loaded = '';
      original.hidden = true;
      original.textContent = summary.textContent = '';
      show.textContent = 'Show original messages';
      side.scrollTop = 0;
    }
    const loadKey = entry?.block ? context.version : key;
    if (!entry || loaded !== loadKey) {
      request?.abort();
      loaded = '';
      rewritten.hidden = true;
    }
    selected.hidden = !key;
    show.hidden = !b;
    merged.replaceChildren();
    payback.textContent = '';
    if (b) {
      heading.textContent = `${b.id} · ${b.topic || 'Untitled'}`;
      const range = b.startRef ? `${b.startRef}–${b.endRef}` : 'Unknown range';
      info.textContent = `${b.active ? 'Active' : 'Inactive'} · Tier ${b.tier} · ${range} · ${tokens(b, data?.scale)} · ${new Date(b.at).toLocaleString()}`;
      const cost = data?.folds.findLast(f => f.blocks.includes(b.id))?.payback;
      if (cost) payback.textContent = `This fold cost as much as ${cost.cost.toLocaleString()} input tokens and saves ${cost.saving.toLocaleString()} per request. Pays back after ${requests(cost.needed)}, ${cost.after.toLocaleString()} so far.`;
      if (b.merged.length) merged.append('Merged from: ');
      for (const other of b.merged) {
        const button = element('button', other);
        button.dataset.key = `merged-${other}`;
        button.onclick = () => pickBlock(other);
        merged.append(button);
      }
      if (!entry) {
        if (summary.textContent !== b.summary) summary.textContent = b.summary;
        return;
      }
    } else if (!entry) {
      heading.textContent = gone;
      info.textContent = summary.textContent = '';
      return;
    } else {
      heading.textContent = [entry.ref, entry.block, label(entry)].filter(Boolean).join(' · ');
      info.textContent = `${Math.round(entry.tokens * (data?.scale ?? 1)).toLocaleString()} tokens (estimated)`;
    }
    if (loaded) return;
    request = new AbortController();
    const { signal } = request;
    summary.textContent = 'Loading…';
    void fetch(`${sent}/${index}?version=${context.version}`, { headers, signal })
      .then(async response => {
        if (!response.ok) throw new Error();
        /** @type {unknown} */
        const body = await response.json();
        if (signal.aborted) return;
        if (body && typeof body === 'object' && 'text' in body && typeof body.text === 'string') {
          loaded = loadKey;
          rewritten.hidden = !b || !('summary' in body) || body.summary === b.summary;
          summary.textContent = body.text;
        } else summary.textContent = gone;
      }).catch(() => {
        if (!signal.aborted) summary.textContent = 'Could not read this entry. Select it again to retry.';
      });
  }
  show.onclick = () => {
    original.hidden = !original.hidden;
    show.textContent = original.hidden ? 'Show original messages' : 'Hide original messages';
    if (original.hidden || originals) return;
    originals = new AbortController();
    const { signal } = originals;
    original.textContent = 'Loading…';
    void fetch(`${url}/blocks/${encodeURIComponent(blockId)}/originals`, { headers, signal })
      .then(response => {
        if (!response.ok) throw new Error();
        return response.text();
      }).then(text => { if (!signal.aborted) original.textContent = text; })
      .catch(() => {
        if (signal.aborted) return;
        originals = undefined;
        original.textContent = 'Could not read the original messages. Close and reopen to retry.';
      });
  };

  const stop = poll(async signal => {
    try {
      const options = { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) };
      const response = await fetch(url + (data ? `?version=${data.version}` : ''), options);
      if (signal.aborted) return;
      if (response.status === 404) {
        notice.textContent = 'This session no longer exists.';
        remove.hidden = columns.hidden = cache.hidden = plot.hidden = sizes.hidden = true;
        data = undefined;
        context = { version: '', entries: [] };
        pick('');
        return;
      }
      if (!response.ok) throw new Error();
      const next = response.status === 204 ? data : /** @type {Detail} */ (await response.json());
      if (!next || signal.aborted) return;
      const reply = await fetch(sent + (context.version ? `?version=${context.version}` : ''), options);
      if (!reply.ok) throw new Error();
      const capture = reply.status === 204 ? context : /** @type {Context} */ (await reply.json());
      if (signal.aborted) return;
      notice.textContent = next.error ?? '';
      if (next === data && context.version === capture.version) return;
      const top = window.scrollY, scroll = list.scrollTop, panel = side.scrollTop;
      const fromSent = list.classList.contains('sent') && list.contains(document.activeElement);
      const focus = document.activeElement instanceof HTMLElement && document.activeElement.dataset.key;
      const before = data?.blocks.find(b => b.id === blockId);
      const after = next.blocks.find(b => b.id === blockId);
      if (data?.created !== next.created || (before && after && before.at !== after.at)) pick('');
      if (before?.summary !== after?.summary) loaded = '';
      if (next !== data) {
        title.textContent = next.label || agent || id;
        if (next.harness) title.append(element('small', next.harness));
        meta.textContent = `${path} · ${next.project} · ${next.model || 'Unknown model'} · Last used ${new Date(next.lastUse).toLocaleString()} · ${size(next.size)}`;
        remove.hidden = !!agent;
        remove.onclick = () => ask(page, next, () => { location.hash = back; });
        cache.hidden = plot.hidden = columns.hidden = false;
        cache.replaceChildren(...cacheTiles(next));
        update(next.samples, next.folds, next.modelContextLimit, next.maxContextPercent);
        agents.replaceChildren(element('h2', 'Subagents'));
        agents.hidden = !next.agents.length;
        for (const a of next.agents) {
          const link = element('a', a.label || a.id);
          link.href = `#sessions/${id}/${a.id}`;
          link.dataset.key = `agent-${a.id}`;
          agents.append(link);
        }
      }
      data = next;
      context = capture;
      rows.clear();
      sizes.hidden = !context.version;
      list.classList.toggle('sent', !!context.version);
      list.replaceChildren(element('h2', context.version ? 'Sent context' : 'Blocks'));
      if (!context.version) list.append(element('p', 'The rest of the sent context will appear with the next request.'));
      inactive.replaceChildren();
      pending.replaceChildren(element('p', 'These blocks take effect with the next request.'));
      const sentBlocks = new Set(context.entries.map(e => e.block));
      for (const b of next.blocks) {
        if (b.active && sentBlocks.has(b.id)) continue;
        const button = element('button');
        button.dataset.block = b.id;
        button.dataset.key = `block-${b.id}`;
        rows.set(button.dataset.key, button);
        button.setAttribute('aria-pressed', 'false');
        button.append(element('b', `${b.id} · ${b.topic || 'Untitled'}`), element('span', `${b.active ? 'Active' : 'Inactive'} · ${tokens(b, next.scale)}`));
        button.onclick = () => pickBlock(b.id);
        const section = b.active ? (context.version ? pending : list) : inactive;
        section.append(button);
      }
      pending.hidden = pending.childElementCount === 1;
      if (!context.version && !list.querySelector('button')) list.append('No active blocks.');
      old.hidden = !inactive.childElementCount;
      toggle.textContent = `Inactive blocks (${inactive.childElementCount})`;
      if (context.version) {
        const sums = { system: 0, tools: 0, block: 0, result: 0, conversation: 0, free: 0 };
        const { scale = 1 } = next;
        let total = 0, max = 1;
        for (const entry of context.entries) {
          sums[entry.kind === 'call' ? 'conversation' : entry.kind] += entry.tokens;
          max = Math.max(max, entry.tokens);
        }
        for (const kind of /** @type {(keyof typeof sums)[]} */ (Object.keys(sums))) total += sums[kind] = Math.round(sums[kind] * scale);
        sums.free = Math.max(0, next.modelContextLimit - total);
        const bar = element('div'), legend = element('div');
        for (const kind of /** @type {(keyof typeof names)[]} */ (Object.keys(names))) {
          const count = sums[kind];
          const part = element('i');
          part.className = kind;
          part.style.flexGrow = String(count);
          if (count) bar.append(part);
          const item = element('span', `${names[kind]} ${count.toLocaleString()}`);
          item.className = kind;
          legend.append(item);
        }
        sizes.replaceChildren(element('h2', `${total.toLocaleString()} of ${next.modelContextLimit.toLocaleString()} tokens sent (estimated)`), bar, legend);
        const blocks = new Map(next.blocks.map(b => [b.id, b]));
        for (const entry of context.entries) {
          const button = element('button');
          const key = rowKey(entry);
          button.dataset.key = key;
          rows.set(key, button);
          button.className = entry.kind;
          button.setAttribute('aria-pressed', 'false');
          const description = element('span');
          const b = entry.block && blocks.get(entry.block);
          if (entry.block) button.dataset.block = entry.block;
          if (b) description.append(element('b', b.topic || 'Untitled'), element('small', tokens(b, scale)));
          else description.textContent = entry.kind === 'system' || entry.kind === 'tools' ? label(entry) : `${label(entry)} · ${entry.preview}`;
          const meter = element('i');
          meter.style.width = `${entry.tokens / max * 100}%`;
          button.append(element('span', entry.block || entry.ref || '—'), description, meter, element('span', Math.round(entry.tokens * scale).toLocaleString()));
          button.onclick = () => pick(key);
          list.append(button);
        }
      }
      if (chosen) pick(chosen);
      else {
        const first = context.version ? next.blocks.find(b => b.active && context.entries.some(e => e.block === b.id))?.id
          : (next.blocks.find(b => b.active) ?? next.blocks[0])?.id;
        if (first) pickBlock(first);
        else pick('');
      }
      const target = focus && (rows.get(focus) ?? [...page.querySelectorAll('[data-key]')].find(node => node.getAttribute('data-key') === focus));
      if (target instanceof HTMLElement) {
        if (fromSent && inactive.contains(target)) old.open = true;
        const visible = !old.open && inactive.contains(target) ? toggle : target;
        visible.focus({ preventScroll: true });
      }
      list.scrollTop = scroll;
      side.scrollTop = panel;
      window.scrollTo(0, top);
    } catch {
      if (signal.aborted) return;
      notice.textContent = 'Could not refresh this session.';
    } finally {
      loading.remove();
    }
  });
  return () => {
    stop();
    request?.abort();
    originals?.abort();
    page.querySelector('dialog')?.close();
    page.remove();
  };
}
