const tabs = [...document.querySelectorAll('nav a')];

function route() {
  const active = tabs.find(tab => tab.getAttribute('href') === location.hash) ?? tabs[0];
  for (const tab of tabs) {
    if (tab === active) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
  const heading = document.querySelector('h1');
  if (heading && active) heading.textContent = active.textContent;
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
