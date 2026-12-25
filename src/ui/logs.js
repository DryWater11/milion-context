import { element, poll, size } from './app.js';

/**
 * @typedef {{time:string, warning?:string, problem:boolean, session?:string, requestClass:string|null,
 *   method:string, path:string, status:number|null, durationMs:number, bytesIn:number, bytesOut:number,
 *   outcome:string, rounds?:number, blocks?:number}} Line
 * @typedef {{rows:Line[], head:string, older:string, ids:string[], foreground:boolean}} Page
 */

/** @param {HTMLElement} section @param {URLSearchParams} query */
export function logs(section, query) {
  const page = element('div');
  page.className = 'logs';
  const filters = element('form');
  const label = element('label', 'Session');
  const session = element('input');
  session.type = 'search';
  session.placeholder = 'ID prefix';
  session.value = query.get('session') ?? '';
  label.append(session);
  const only = element('label');
  const problems = element('input');
  problems.type = 'checkbox';
  problems.checked = query.has('problems');
  only.append(problems, 'Problems only');
  filters.append(label, only, element('button', 'Apply'));
  problems.onchange = () => filters.requestSubmit();
  filters.onsubmit = event => {
    event.preventDefault();
    const params = new URLSearchParams();
    if (session.value.trim()) params.set('session', session.value.trim().slice(0, 8));
    if (problems.checked) params.set('problems', '1');
    location.hash = params.size ? `logs?${params}` : 'logs';
  };

  const notice = element('p', 'Loading…');
  const error = element('p');
  error.setAttribute('role', 'alert');
  const scroll = element('div');
  const table = element('table');
  const header = table.createTHead().insertRow();
  for (const name of ['Local time', 'Request', 'Session', 'Status', 'Duration', 'In / out', 'Outcome', 'Rounds', 'Blocks']) {
    header.append(element('th', name));
  }
  const body = table.createTBody();
  scroll.append(table);
  const more = element('button', 'Load older');
  const paused = element('p', 'Updates paused: too many new log lines. ');
  const reset = element('button', 'Show newest');
  paused.append(reset);
  paused.hidden = more.hidden = scroll.hidden = true;
  page.append(filters, error, notice, scroll, paused, more);
  section.after(page);

  let head = '', older = '', liveRows = 0;
  const controller = new AbortController();
  /** @param {'refresh' | 'older' | 'newest'} mode */
  async function load(mode) {
    if (mode === 'refresh' && !paused.hidden) return;
    const { signal } = controller;
    const params = new URLSearchParams();
    if (query.has('session')) params.set('session', query.get('session') ?? '');
    if (query.has('problems')) params.set('problems', '1');
    if (mode === 'older') params.set('before', older);
    if (mode === 'refresh' && head) params.set('after', head);
    let first;
    const lines = [];
    try {
      for (let count = 1; ; count++) {
        const response = await fetch(`/_mc/api/logs?${params}`, {
          headers: { 'X-MC-Control': '1' }, signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
        });
        if (!response.ok) throw new Error();
        /** @type {unknown} */
        const data = await response.json();
        let result = /** @type {Page} */ (data);
        if (signal.aborted || (mode === 'refresh' && document.hidden)) return;
        first ??= result;
        lines.push(...result.rows);
        if (params.has('after') && result.older) {
          if (count === 5) {
            paused.hidden = false;
            error.textContent = '';
            return;
          }
          params.set('before', result.older);
          continue;
        }
        if (mode === 'refresh' && head) {
          if (!params.has('after') || liveRows + lines.length > 1000) {
            if (scroll.scrollTop || table.contains(document.activeElement) || more.disabled) {
              paused.hidden = false;
              return;
            }
            // A short incremental page has no cursor for the older rows.
            if (params.has('after') && !first.older) {
              params.delete('after');
              first = undefined;
              lines.length = 0;
              continue;
            }
            mode = 'newest';
            result = first;
          } else liveRows += lines.length;
        }
        const fragment = document.createDocumentFragment();
        for (const line of mode === 'newest' ? first.rows : lines) {
          const row = element('tr');
          const time = row.insertCell();
          time.textContent = new Date(line.time).toLocaleString();
          if (line.problem) time.append(element('strong', line.warning != null ? 'Warning' : 'Problem'));
          if (line.warning != null) {
            const cell = row.insertCell();
            cell.colSpan = 8;
            cell.textContent = line.warning;
          } else {
            row.insertCell().textContent = line.requestClass || `${line.method} ${line.path}`;
            const cell = row.insertCell();
            cell.textContent = line.session || '—';
            if (line.session) cell.dataset.session = line.session;
            for (const value of [line.status, `${Math.round(line.durationMs)} ms`, `${size(line.bytesIn)} / ${size(line.bytesOut)}`,
              line.outcome, line.rounds, line.blocks]) row.insertCell().textContent = String(value ?? '—');
          }
          fragment.append(row);
        }
        const top = scroll.scrollTop, height = table.offsetHeight;
        if (mode !== 'refresh' || !head) older = result.older;
        if (mode !== 'older') head = first.head;
        if (mode === 'newest') {
          liveRows = 0;
          body.replaceChildren(fragment);
          scroll.scrollTop = 0;
          paused.hidden = true;
        } else if (mode === 'older') body.append(fragment);
        else body.prepend(fragment);
        /** @type {Map<string, string | undefined>} */
        const links = new Map();
        for (const cell of body.querySelectorAll('td[data-session]')) {
          const prefix = cell.getAttribute('data-session') ?? '';
          if (!links.has(prefix)) {
            const matches = result.ids.filter(id => id.startsWith(prefix));
            links.set(prefix, matches.length === 1 ? matches[0] : undefined);
          }
          const id = links.get(prefix);
          if (id) {
            const href = `#sessions/${id}`;
            if (cell.firstElementChild?.getAttribute('href') === href) continue;
            const link = element('a', prefix);
            link.href = href;
            cell.replaceChildren(link);
          } else if (cell.firstElementChild) cell.textContent = prefix;
        }
        scroll.hidden = !body.rows.length;
        if (mode === 'refresh' && top) scroll.scrollTop = top + table.offsetHeight - height;
        more.hidden = !older;
        notice.hidden = !scroll.hidden && !result.foreground;
        const empty = head && query.size ? 'No matching log lines.' : 'No logs yet.';
        const foreground = 'This proxy prints new lines to the terminal instead of saving them.';
        notice.textContent = [scroll.hidden && empty, result.foreground && foreground].filter(Boolean).join(' ');
        error.textContent = '';
        break;
      }
    } catch {
      if (!signal.aborted) error.textContent = 'Could not read the logs.';
    }
  }
  for (const button of [more, reset]) button.onclick = async () => {
    more.disabled = reset.disabled = true;
    await load(button === more ? 'older' : 'newest');
    more.disabled = reset.disabled = false;
  };
  const stop = poll(() => load('refresh'));
  return () => {
    stop();
    controller.abort();
    page.remove();
  };
}
