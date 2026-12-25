import { ask, element, poll, size } from './app.js';
import { chart } from './chart.js';

/**
 * @typedef {{id:string, topic?:string, summary:string, active:boolean, before:number, after:number, at:number,
 *   tier:number, startRef?:string, endRef?:string, merged:string[]}} Block
 * @typedef {import('./app.js').Session & {version:string, created?:string, error?:string, blocks:Block[], modelContextLimit:number,
 *   maxContextPercent:number, samples:import('./chart.js').Sample[], folds:import('./chart.js').Fold[]}} Detail
 */

/** @param {HTMLElement} section @param {string} id @param {string | undefined} agent @param {string} back */
export function detail(section, id, agent, back) {
  const path = `${id}${agent ? `/${agent}` : ''}`;
  const url = `/_mc/api/sessions/${path}`;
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
  const plot = element('div');
  const columns = element('div');
  plot.hidden = columns.hidden = true;
  columns.className = 'columns';
  const list = element('div');
  const side = element('div');
  const selected = element('div');
  const heading = element('h2');
  const info = element('div');
  const merged = element('div');
  const summary = element('pre');
  const show = element('button');
  const original = element('pre');
  selected.append(heading, info, merged, summary, show, original);
  const agents = element('div');
  const old = element('details');
  const toggle = element('summary');
  const inactive = element('div');
  old.append(toggle, inactive);
  side.append(selected, agents, old);
  columns.append(list, side);
  page.append(link, remove, title, meta, loading, notice, plot, columns);
  section.after(page);
  window.scrollTo(0, 0);
  const update = chart(plot, pick);
  /** @type {Detail | undefined} */
  let data;
  let chosen = '';
  /** @type {AbortController | undefined} */
  let request;

  /** @param {string} id */
  function pick(id) {
    const b = data?.blocks.find(block => block.id === id);
    selected.hidden = !b;
    if (chosen !== id) {
      chosen = id;
      request?.abort();
      request = undefined;
      original.hidden = true;
      original.textContent = '';
      show.textContent = 'Show original messages';
    }
    if (!b) return;
    for (const row of page.querySelectorAll('button[data-block]')) {
      row.setAttribute('aria-pressed', String(row.getAttribute('data-block') === id));
    }
    heading.textContent = `${id} · ${b.topic || 'Untitled'}`;
    const range = b.startRef ? `${b.startRef}–${b.endRef}` : 'Unknown range';
    info.textContent = `${b.active ? 'Active' : 'Inactive'} · Tier ${b.tier} · ${range} · ${tokens(b)} · ${new Date(b.at).toLocaleString()}`;
    merged.replaceChildren();
    if (b.merged.length) merged.append('Merged from: ');
    for (const other of b.merged) {
      const button = element('button', other);
      button.dataset.key = `merged-${other}`;
      button.onclick = () => pick(other);
      merged.append(button);
    }
    summary.textContent = b.summary;
  }
  /** @param {Block} b */
  function tokens(b) {
    return `${b.before.toLocaleString()} → ${b.after.toLocaleString()} tokens`;
  }
  show.onclick = () => {
    original.hidden = !original.hidden;
    show.textContent = original.hidden ? 'Show original messages' : 'Hide original messages';
    if (original.hidden || request) return;
    request = new AbortController();
    const { signal } = request;
    original.textContent = 'Loading…';
    void fetch(`${url}/blocks/${encodeURIComponent(chosen)}/originals`, { headers, signal })
      .then(response => {
        if (!response.ok) throw new Error();
        return response.text();
      }).then(text => { if (!signal.aborted) original.textContent = text; })
      .catch(() => {
        if (signal.aborted) return;
        request = undefined;
        original.textContent = 'Could not read the original messages. Close and reopen to retry.';
      });
  };

  const stop = poll(async signal => {
    try {
      const response = await fetch(url + (data ? `?version=${data.version}` : ''), {
        headers, signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
      });
      if (signal.aborted) return;
      if (response.status === 404) {
        notice.textContent = 'This session no longer exists.';
        remove.hidden = columns.hidden = plot.hidden = true;
        data = undefined;
        pick('');
        return;
      }
      if (response.status === 204) {
        notice.textContent = data?.error ?? '';
        return;
      }
      if (!response.ok) throw new Error();
      /** @type {unknown} */
      const body = await response.json();
      const next = /** @type {Detail} */ (body);
      if (signal.aborted) return;
      const top = window.scrollY;
      const focus = document.activeElement instanceof HTMLElement && document.activeElement.dataset.key;
      const before = data?.blocks.find(b => b.id === chosen);
      const after = next.blocks.find(b => b.id === chosen);
      if (data?.created !== next.created || before?.at !== after?.at) pick('');
      data = next;
      notice.textContent = next.error ?? '';
      title.textContent = next.label || agent || id;
      meta.textContent = `${path} · ${next.project} · ${next.model || 'Unknown model'} · Last used ${new Date(next.lastUse).toLocaleString()} · ${size(next.size)}`;
      remove.hidden = !!agent;
      remove.onclick = () => ask(page, next, () => { location.hash = back; });
      plot.hidden = columns.hidden = false;
      update(next.samples, next.folds, next.modelContextLimit, next.maxContextPercent);
      list.replaceChildren(element('h2', 'Blocks'));
      inactive.replaceChildren();
      for (const b of next.blocks) {
        const button = element('button');
        button.dataset.block = b.id;
        button.dataset.key = `block-${b.id}`;
        button.append(element('b', `${b.id} · ${b.topic || 'Untitled'}`), element('span', `${b.active ? 'Active' : 'Inactive'} · ${tokens(b)}`));
        button.onclick = () => pick(b.id);
        (b.active ? list : inactive).append(button);
      }
      if (list.childElementCount === 1) list.append('No active blocks.');
      old.hidden = !inactive.childElementCount;
      toggle.textContent = `Inactive blocks (${inactive.childElementCount})`;
      agents.replaceChildren(element('h2', 'Subagents'));
      agents.hidden = !next.agents.length;
      for (const a of next.agents) {
        const link = element('a', a.label || a.id);
        link.href = `#sessions/${id}/${a.id}`;
        link.dataset.key = `agent-${a.id}`;
        agents.append(link);
      }
      pick(next.blocks.find(b => b.id === chosen)?.id ?? next.blocks.find(b => b.active)?.id ?? next.blocks[0]?.id ?? '');
      const target = focus && [...page.querySelectorAll('[data-key]')].find(node => node.getAttribute('data-key') === focus);
      if (target instanceof HTMLElement) {
        const visible = !old.open && inactive.contains(target) ? toggle : target;
        visible.focus({ preventScroll: true });
      }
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
    page.querySelector('dialog')?.close();
    page.remove();
  };
}
