import { config } from './config.js';
import { detail } from './detail.js';
import { logs } from './logs.js';

const tabs = [...document.querySelectorAll('nav a')];

/** @type {ReturnType<typeof sessions> | undefined} */
let view;
let back = '#sessions';
/** @type {(() => void) | undefined} */
let closePage;

function route() {
  const [page, query] = location.hash.split('?');
  const active = tabs.find(tab => tab.getAttribute('href') === page) ?? tabs[0];
  for (const tab of tabs) {
    if (tab === active) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
  const heading = document.querySelector('h1');
  if (heading && active) heading.textContent = active.textContent;
  const section = document.querySelector('section');
  if (!section) return;
  closePage?.();
  closePage = undefined;
  const match = /^#sessions\/([\w-]{1,128})(?:\/([\w-]{1,128}))?$/.exec(page ?? '');
  section.hidden = active !== tabs[0] || !!match;
  if (heading) heading.hidden = !!match;
  if (match) {
    /** @type {unknown} */
    const saved = history.state;
    if (typeof saved === 'string' && saved.startsWith('#sessions?')) back = saved;
    history.replaceState(back, '');
    closePage = detail(section, match[1] ?? '', match[2], back);
  } else if (page === '#logs') {
    closePage = logs(section, new URLSearchParams(query));
  } else if (page === '#config') {
    closePage = config(section, new URLSearchParams(query).get('scope') || 'global');
  }
  if (section.hidden) {
    view?.stop();
    view = undefined;
  } else {
    back = page === '#sessions' ? location.hash : '#sessions';
    view ??= sessions(section);
    view.filter(new URLSearchParams(query).get('project') ?? '');
  }
}

/** @param {(signal: AbortSignal) => Promise<void>} refresh */
export function poll(refresh) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer = 0;
  let busy = false;
  let queued = false;

  function update() {
    clearTimeout(timer);
    if (document.hidden || signal.aborted) return;
    if (busy) {
      queued = true;
      return;
    }
    busy = true;
    queued = false;
    void refresh(signal).finally(() => {
      busy = false;
      if (document.hidden || signal.aborted) return;
      if (queued) update();
      else timer = window.setTimeout(update, 3000);
    });
  }

  document.addEventListener('visibilitychange', update, { signal });
  update();
  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}

/**
 * @typedef {{id: string, label?: string, model?: string, lastUse: number, damaged: boolean}} Agent
 * @typedef {Agent & {project: string, harness?: string, size: number, active: boolean, agents: Agent[]}} Session
 */

/** @template {keyof HTMLElementTagNameMap} T @param {T} tag @param {string} [text] */
export function element(tag, text = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

/** @param {number} bytes */
export function size(bytes) {
  return bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB`
    : `${(bytes / 1048576).toFixed(1)} MB`;
}

/** @param {HTMLElement} section @param {Agent} session @param {() => void} deleted @param {() => void} [closed] */
export function ask(section, session, deleted, closed) {
  const dialog = element('dialog');
  const title = element('h2', 'Delete session?');
  title.id = 'delete-title';
  dialog.setAttribute('aria-labelledby', title.id);
  const warning = element('p', 'This also deletes its agents. This cannot be undone.');
  const error = element('p');
  error.role = 'alert';
  const cancel = element('button', 'Cancel');
  const remove = element('button', 'Delete');
  remove.className = 'delete';
  let recent = Date.now() - session.lastUse < 3600000;
  if (recent) warning.prepend('Used in the last hour. ');
  cancel.onclick = () => dialog.close();
  dialog.onclose = () => {
    dialog.remove();
    closed?.();
  };
  remove.onclick = () => { void submit(); };
  async function submit() {
    dialog.closedBy = 'none';
    cancel.disabled = remove.disabled = true;
    error.textContent = '';
    try {
      const url = `/_mc/api/sessions/${encodeURIComponent(session.id)}${recent ? '?confirm=1' : ''}`;
      const response = await fetch(url, {
        method: 'DELETE', headers: { 'X-MC-Control': '1' }, signal: AbortSignal.timeout(10000),
      });
      /** @type {unknown} */
      const result = await response.json();
      if (!result || typeof result !== 'object') throw new Error();
      if (!dialog.open) return;
      if (response.ok) {
        deleted();
        dialog.close();
      } else if (!('reason' in result)) throw new Error();
      else if (result.reason === 'recent') {
        recent = true;
        error.textContent = 'Used in the last hour. Delete anyway?';
      } else if (result.reason === 'active') {
        error.textContent = 'A request is running. Wait for it to finish before deleting.';
      } else if (result.reason === 'missing') {
        error.textContent = 'This session no longer exists.';
      } else throw new Error();
    } catch {
      error.textContent = 'Could not delete this session. Try again.';
    } finally {
      dialog.closedBy = 'closerequest';
      cancel.disabled = remove.disabled = false;
    }
  }
  dialog.append(title, element('strong', session.label || session.id), warning, error, cancel, remove);
  section.append(dialog);
  dialog.showModal();
}

/** @param {HTMLElement} section */
function sessions(section) {
  const select = section.querySelector('select');
  const notice = section.querySelector('p');
  const empty = element('p', 'No sessions.');
  empty.hidden = true;
  section.append(empty);
  const list = section.querySelector('ul');
  if (!select || !notice || !list) throw new Error('Missing session controls');
  let project = '';
  let ignoreCase = false;
  /** @param {string} path */
  const projectKey = path => ignoreCase ? path.toLowerCase() : path;
  /** @type {Session[]} */
  let data = [];
  let loaded = false;
  // Ignore a list request that started before a successful delete.
  let revision = 0;
  select.onchange = () => {
    location.hash = select.value ? `sessions?${new URLSearchParams({ project: select.value })}` : 'sessions';
  };

  /** @param {Agent | Session} item @param {string} href */
  function describe(item, href) {
    const link = element('a', item.label || item.id);
    link.href = href;
    const name = element('strong');
    name.append(link);
    if (item.damaged) name.append(element('span', 'damaged'));
    const used = new Date(item.lastUse).toLocaleString('en-US');
    const meta = element('div', `${item.model || 'Unknown model'} · Last used ${used}`);
    if (!('project' in item)) return [name, meta];
    if (item.harness) name.append(element('small', item.harness));
    if (item.active) name.append(element('em', 'active now'));
    meta.append(` · ${size(item.size)}`);
    return [name, element('div', item.project), meta];
  }

  /** @param {Session} session @param {HTMLButtonElement} opener */
  function confirmDelete(session, opener) {
    ask(section, session, () => {
      revision++;
      data = data.filter(item => item.id !== session.id);
      render();
    }, () => {
      if (!opener.isConnected && !section.hidden) select?.focus({ preventScroll: true });
    });
  }

  /** @type {Map<string, {node: HTMLLIElement, remove: HTMLButtonElement, info: HTMLElement, details: HTMLDetailsElement, version: string}>} */
  const rows = new Map();
  const render = () => {
    const top = window.scrollY;
    const paths = new Map(data.map(item => [projectKey(item.project), item.project]));
    const key = projectKey(project);
    if (project && !paths.has(key)) paths.set(key, project);
    const projects = [...paths.values()].sort();
    if (select.length !== projects.length + 1 || projects.some((p, i) => select.options[i + 1]?.value !== p)) {
      select.length = 1;
      for (const path of projects) {
        const option = element('option', path);
        option.value = path;
        select.add(option);
      }
    }
    select.value = paths.get(key) ?? '';
    const visible = data.filter(item => !project || projectKey(item.project) === key);
    const ids = new Set(visible.map(item => item.id));
    for (const [id, entry] of rows) {
      if (ids.has(id)) continue;
      if (entry.node.contains(document.activeElement)) select.focus({ preventScroll: true });
      entry.node.remove();
      rows.delete(id);
    }
    for (const [index, item] of visible.entries()) {
      let entry = rows.get(item.id);
      if (!entry) {
        const node = element('li');
        const remove = element('button', 'Delete');
        remove.className = 'delete';
        const info = element('div');
        const details = element('details');
        details.append(element('summary'), element('ul'));
        node.append(remove, info, details);
        entry = { node, remove, info, details, version: '' };
        rows.set(item.id, entry);
      }
      const { node, remove, info, details } = entry;
      const version = JSON.stringify(item);
      if (entry.version !== version) {
        info.replaceChildren(...describe(item, `#sessions/${item.id}`));
        remove.onclick = () => confirmDelete(item, remove);
        if (!item.agents.length && details.contains(document.activeElement)) remove.focus({ preventScroll: true });
        details.hidden = !item.agents.length;
        const summary = details.querySelector('summary');
        if (summary) summary.textContent = `Agents (${item.agents.length})`;
        details.querySelector('ul')?.replaceChildren(...item.agents.map(agent => {
          const child = element('li');
          child.append(...describe(agent, `#sessions/${item.id}/${agent.id}`));
          return child;
        }));
        entry.version = version;
      }
      const target = list.children.item(index);
      if (!node.isConnected) list.insertBefore(node, target);
      else if (node !== target) list.moveBefore(node, target);
    }
    empty.hidden = !loaded || visible.length !== 0;
    window.scrollTo(0, top);
  };

  const stop = poll(async signal => {
    const start = revision;
    try {
      const response = await fetch('/_mc/api/sessions', {
        headers: { 'X-MC-Control': '1' }, signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      });
      if (!response.ok) throw new Error();
      /** @type {unknown} */
      const next = await response.json();
      if (signal.aborted || start !== revision) return;
      if (!Array.isArray(next) || !next.every(/** @param {unknown} item @returns {item is Session} */
        item => !!item && typeof item === 'object' && 'agents' in item && Array.isArray(item.agents))) throw new Error();
      ignoreCase = response.headers.get('X-MC-Ignore-Project-Case') === '1';
      data = next;
      loaded = true;
      render();
      notice.textContent = '';
    } catch {
      if (!signal.aborted) notice.textContent = 'Could not refresh sessions. The list may be stale.';
    }
  });
  return {
    /** @param {string} value */
    filter(value) {
      project = value;
      render();
    },
    stop() {
      stop();
      section.querySelector('dialog')?.close();
      select.onchange = null;
      select.length = 1;
      empty.remove();
      list.replaceChildren();
      notice.textContent = '';
    },
  };
}

window.addEventListener('hashchange', route);
route();
const state = document.querySelector('[role=status]');
if (state) poll(async signal => {
  try {
    const response = await fetch('/_mc/api/proxy', {
      headers: { 'X-MC-Control': '1' }, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
    if (!response.ok) throw new Error();
    /** @type {unknown} */
    const data = await response.json();
    if (!data || typeof data !== 'object' || !('port' in data) || typeof data.port !== 'number' ||
        !('uptime' in data) || typeof data.uptime !== 'number') throw new Error();
    const minutes = Math.floor(data.uptime / 60);
    state.textContent = `Running · port ${data.port} · up ${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  } catch {
    state.textContent = 'Proxy is not responding';
  }
});
