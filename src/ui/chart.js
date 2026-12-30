/**
 * @typedef {{at: number, value: number, sampleId?: string, hit?: number, estimated?: boolean}} Sample
 * @typedef {{at: number, blocks: string[], sampleId?: string, priced?: boolean,
 *   payback?: {cost: number, saving: number, needed: number, after: number}}} Fold
 */

/** @param {Sample | undefined} sample */
const requestKey = sample => sample?.sampleId ?? sample?.at;

/** @template {keyof SVGElementTagNameMap} T @param {T} tag @param {Record<string, string | number>} attrs @param {string} [text] */
function svg(tag, attrs, text = '') {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  node.textContent = text;
  return node;
}

/** @param {HTMLElement} container @param {(id: string) => void} select */
export function chart(container, select) {
  container.classList.add('chart');
  const heading = document.createElement('h2');
  heading.textContent = 'Context size per request';
  const reset = document.createElement('button');
  reset.textContent = 'Reset zoom';
  reset.hidden = true;
  const plot = svg('svg', { role: 'group', 'aria-label': heading.textContent });
  const grid = svg('g', {});
  const cursor = svg('rect', { role: 'slider', tabindex: 0, 'aria-label': 'Request', fill: 'transparent', width: '100%', height: '100%' });
  const marks = svg('g', { class: 'folds' });
  const dot = svg('circle', { r: 4 });
  const band = svg('rect', { class: 'zoom', y: 24, height: 144, width: 0 });
  plot.append(grid, cursor, marks, band, dot);
  const note = document.createElement('div');
  const readout = document.createElement('div');
  const related = document.createElement('div');
  container.append(reset, heading, plot, readout, note, related);

  /** @type {Sample[]} */
  let samples = [];
  /** @type {Map<number, Set<string>>} */
  const markers = new Map();
  let limit = 0, percent = 0, first = 0, last = -1, current = 0;
  /** @type {string | number | undefined} */
  let picked;
  /** @param {number} i */
  function showRelated(i) {
    const focused = related.contains(document.activeElement) && document.activeElement?.textContent;
    const [id, ...others] = markers.get(i) ?? [];
    picked = id ? requestKey(samples[i]) : undefined;
    related.replaceChildren();
    if (others.length) related.append('Also folded at this request: ');
    for (const other of others) {
      const button = document.createElement('button');
      button.textContent = other;
      button.onclick = () => select(other);
      related.append(button);
      if (other === focused) button.focus({ preventScroll: true });
    }
  }
  let left = 0, right = 0, peak = 1;
  const bottom = 168;
  /** @param {number} i */
  const x = i => first === last ? (left + right) / 2 : left + (right - left) * (i - first) / (last - first);
  /** @param {number} value */
  const y = value => bottom - 126 * value / peak;
  /** @param {number} i */
  const clamp = i => Math.max(first, Math.min(last, i));
  /** @param {number} clientX */
  const index = clientX => clamp(Math.round(first + (clientX - plot.getBoundingClientRect().left - left) * (last - first) / (right - left)));

  /** @param {number} i */
  function show(i) {
    const sample = samples[i];
    if (!sample) return;
    current = i;
    dot.setAttribute('cx', String(x(i)));
    dot.setAttribute('cy', String(y(sample.value)));
    readout.textContent = `Request #${i + 1} · ${new Date(sample.at).toLocaleTimeString()} · ${sample.estimated ? 'Estimated ' : ''}${sample.value.toLocaleString()} tokens${sample.hit === undefined ? '' : ` · hit rate ${sample.hit.toFixed(1)}%`}`;
    cursor.setAttribute('aria-valuenow', String(i + 1));
    cursor.setAttribute('aria-valuetext', readout.textContent);
  }

  cursor.onkeydown = event => {
    const keys = new Map([
      ['ArrowLeft', current - 1], ['ArrowDown', current - 1], ['ArrowRight', current + 1],
      ['ArrowUp', current + 1], ['Home', first], ['End', last],
    ]);
    const i = keys.get(event.key);
    if (i === undefined) return;
    event.preventDefault();
    show(clamp(i));
  };

  let start = 0, dragged = false;
  plot.onpointerdown = event => {
    if (event.button !== 0 || !event.isPrimary) return;
    start = event.clientX;
    dragged = false;
    if (event.target instanceof Element) event.target.setPointerCapture(event.pointerId);
  };
  plot.onpointermove = event => {
    if (!event.isPrimary) return;
    show(index(event.clientX));
    if (!(event.target instanceof Element && event.target.hasPointerCapture(event.pointerId))) return;
    const width = Math.abs(start - event.clientX);
    if (width > 5) dragged = true;
    band.setAttribute('x', String(Math.min(start, event.clientX) - plot.getBoundingClientRect().left));
    band.setAttribute('width', String(width));
  };
  plot.onpointercancel = () => band.setAttribute('width', '0');
  plot.onpointerup = event => {
    if (!event.isPrimary || event.button !== 0) return;
    band.setAttribute('width', '0');
    const a = index(start), b = index(event.clientX);
    if (!dragged) {
      if (event.target === cursor) show(b);
      return;
    }
    if (a === b) return;
    first = Math.min(a, b);
    last = Math.max(a, b);
    draw();
  };
  reset.onclick = plot.ondblclick = () => {
    first = 0;
    last = samples.length - 1;
    draw();
  };

  function draw() {
    const width = plot.clientWidth;
    if (!width || !samples.length) return;
    const focused = document.activeElement;
    if (focused === reset && first === 0 && last === samples.length - 1) cursor.focus({ preventScroll: true });
    const focus = marks.contains(focused) ? focused?.getAttribute('data-request') : null;
    grid.replaceChildren();
    marks.replaceChildren();
    const visible = samples.slice(first, last + 1);
    peak = Math.max(1, limit, ...visible.map(s => s.value));
    left = 14 + peak.toLocaleString().length * 8;
    right = width - 22;
    for (const value of [0, Math.round(peak / 2), peak]) {
      grid.append(svg('line', { x1: left, x2: right, y1: y(value), y2: y(value) }),
        svg('text', { x: left - 8, y: y(value) + 4, 'text-anchor': 'end' }, value.toLocaleString()));
    }
    if (limit) grid.append(svg('line', { x1: left, x2: right, y1: y(limit), y2: y(limit), 'stroke-dasharray': '4 4' }),
      svg('line', { x1: right + 4, x2: right + 20, y1: 10, y2: 10, 'stroke-dasharray': '4 4' }),
      svg('text', { x: right, y: 14, 'text-anchor': 'end' }, `Maximum (${percent}%): ${limit.toLocaleString()} tokens`));
    const intervals = Math.min(last - first, Math.max(1, Math.floor((right - left) / 60)));
    for (let tick = 0; tick <= intervals; tick++) {
      const i = first + Math.round(tick * (last - first) / (intervals || 1));
      grid.append(svg('text', { x: x(i), y: bottom + 20, 'text-anchor': 'middle' }, `#${i + 1}`));
    }
    grid.append(svg('polyline', { points: visible.map((s, i) => `${x(first + i)},${y(s.value)}`).join(' ') }));
    cursor.setAttribute('aria-valuemin', String(first + 1));
    cursor.setAttribute('aria-valuemax', String(last + 1));
    show(clamp(current));

    let labelEnd = 0;
    const indices = [...markers.keys()].filter(i => i >= first && i <= last).sort((a, b) => a - b);
    for (const [n, i] of indices.entries()) {
      const [id, ...others] = markers.get(i) ?? [];
      const mark = svg('g', {});
      mark.append(svg('line', { x1: x(i), x2: x(i), y1: 38, y2: bottom }));
      if (id) {
        const name = `Show block ${id}`;
        mark.setAttribute('role', 'button');
        mark.setAttribute('aria-label', name);
        mark.setAttribute('data-request', String(requestKey(samples[i])));
        mark.setAttribute('tabindex', '0');
        const label = others.length ? `${id} +${others.length}` : id;
        const size = label.length * 8;
        const at = Math.min(x(i) - size / 2, width - size);
        if (at > labelEnd) {
          mark.append(svg('text', { x: at, y: 33 }, label));
          labelEnd = at + size + 4;
        }
        const prev = indices[n - 1], next = indices[n + 1];
        const from = prev === undefined ? x(i) - 8 : Math.max(x(i) - 8, (x(prev) + x(i)) / 2);
        const to = next === undefined ? x(i) + 8 : Math.min(x(i) + 8, (x(next) + x(i)) / 2);
        mark.append(svg('rect', { x: from, y: 34, width: to - from, height: bottom - 34, fill: 'transparent' }));
        mark.onfocus = () => show(i);
        const pick = () => {
          show(i);
          showRelated(i);
          select(id);
        };
        mark.onclick = event => { if (!dragged || !event.detail) pick(); };
        mark.onkeydown = event => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          pick();
        };
      }
      marks.append(mark);
      if (focus && mark.getAttribute('data-request') === focus) mark.focus({ preventScroll: true });
    }
    reset.hidden = first === 0 && last === samples.length - 1;
  }
  new ResizeObserver(draw).observe(plot);

  /** @param {Sample[]} next @param {Fold[]} events @param {number} modelContextLimit @param {number} maxContextPercent */
  return function update(next, events, modelContextLimit, maxContextPercent) {
    const zoomed = first > 0 || last < samples.length - 1;
    // At 1200 samples a new request shifts every saved request number down by one.
    const offset = samples.findIndex(s => requestKey(s) === requestKey(next[0]));
    if (zoomed && offset >= 0 && last > offset && last - offset < next.length) {
      first = Math.max(0, first - offset);
      last -= offset;
    } else {
      first = 0;
      last = next.length - 1;
    }
    current = offset < 0 || (current === samples.length - 1 && document.activeElement !== cursor) ? last : current - offset;
    samples = next;
    markers.clear();
    for (const fold of events) {
      // Only legacy folds use time. A missing ID means the request fell off the chart.
      const i = fold.sampleId === undefined ? samples.findLastIndex(s => s.at <= fold.at)
        : samples.findIndex(s => s.sampleId === fold.sampleId);
      if (i < 0) continue;
      const ids = markers.get(i) ?? new Set();
      for (const id of fold.blocks) ids.add(id);
      markers.set(i, ids);
    }
    percent = maxContextPercent;
    limit = Math.round(modelContextLimit * percent / 100) || 0;
    plot.toggleAttribute('hidden', !samples.length);
    reset.hidden = !samples.length || !zoomed;
    const range = samples.length === 1200 ? 'Last 1200 requests. ' : '';
    note.textContent = samples.length
      ? `${range}Red lines are folds. Drag to zoom. Double-click to reset. Use arrow keys to explore.`
      : 'No samples yet.';
    if (!samples.length) readout.textContent = '';
    if (picked !== undefined) showRelated(samples.findLastIndex(s => requestKey(s) === picked));
    draw();
  };
}
