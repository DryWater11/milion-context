import { element, poll } from './app.js';

/**
 * @typedef {{key: string, value: string, source: string, inherited: string, reason?: string}} Row
 * @typedef {{scopes: {id: string, name: string}[], incomplete: boolean, path: string, exists: boolean, version: string,
 *   models: Record<string, Record<string, number>>, rows: Row[], error?: string, warning?: string}} Config
 */

/** @type {Record<string, string>} */
const descriptions = {
  port: 'Port the local proxy listens on.',
  upstreamProxy: 'Replace the whole proxy URL, including any password. Takes effect after mc stop and mc start.',
  sessionExpiryDays: 'Days to keep unused sessions.',
  modelContextLimit: 'Size of the model’s context window in tokens.',
  maxContextPercent: 'Percentage of the context window to use before asking for compression.',
  emergencyPercent: 'Percentage that triggers an urgent compression request.',
  nudgeGrowthTokens: 'Context growth in tokens between compression reminders.',
  largeResults: 'Shorten large tool results and let the model retrieve the full text.',
  images: 'Reduce image sizes and let the model retrieve the originals.',
  models: 'All model rules in this file as JSON. Reset removes them all.',
};

/** @param {Response} response */
async function readConfig(response) {
  /** @type {unknown} */
  const data = await response.json();
  if (!data || typeof data !== 'object' || !('scopes' in data) || !Array.isArray(data.scopes)) throw new Error();
  return /** @type {Config} */ (data);
}

/** @param {HTMLElement} section @param {string} scope */
export function config(section, scope) {
  const page = element('article');
  page.className = 'config';
  const select = element('select');
  select.name = 'scope';
  select.onchange = () => { location.hash = `config?${new URLSearchParams({ scope: select.value })}`; };
  const scopeLabel = element('label', 'Scope');
  scopeLabel.append(select);
  const path = element('div');
  const model = element('input');
  model.name = 'model';
  model.placeholder = 'All models';
  model.autocomplete = 'off';
  const modelLabel = element('label', 'Model');
  modelLabel.append(model, element('span', 'Applies to model names containing this text. Leave blank for base settings.'));
  const models = element('div');
  const notice = element('p');
  const error = element('p');
  notice.role = error.role = 'alert';
  const list = element('div');
  page.append(scopeLabel, path, modelLabel, models, notice, error, list);
  section.before(page);

  /** @type {Map<string, ReturnType<typeof setting>>} */
  const fields = new Map();
  const controller = new AbortController();
  let saving = false;
  let revision = 0;
  let choices = '';
  let modelChoices = '';
  // A single-line input strips line breaks from a selected rule's key.
  let modelKey = '';
  let conflict = '';

  /** @param {string} key */
  function setting(key) {
    const node = element('div');
    node.className = 'setting';
    const info = element('div');
    const current = element('div');
    const reason = element('div');
    const message = element('div');
    message.role = 'alert';
    info.append(element('strong', key), element('div', descriptions[key]), current, reason, message);
    const input = element('input');
    input.name = key;
    input.autocomplete = 'off';
    input.setAttribute('aria-label', key);
    if (key === 'upstreamProxy') {
      input.type = 'password';
      input.autocomplete = 'new-password';
      input.placeholder = 'New proxy URL';
    }
    const toggle = key === 'largeResults' || key === 'images';
    if (toggle) {
      input.type = 'checkbox';
      input.role = 'switch';
    }
    const save = element('button', 'Save');
    const reset = element('button', 'Reset');
    const actions = element('div');
    actions.append(input, save, reset);
    node.append(info, actions);
    let version = '';
    let dirty = false;
    input.oninput = () => {
      dirty = true;
      message.textContent = '';
    };
    save.onclick = () => { void submit(false); };
    reset.onclick = () => { void submit(true); };

    /** @param {boolean} unset */
    async function submit(unset) {
      if (saving) return;
      saving = true;
      if (!unset) dirty = true;
      revision++;
      const pressed = unset ? reset : save;
      const focused = document.activeElement === pressed;
      const enabled = [...page.querySelectorAll('button')].filter(button => !button.disabled);
      for (const button of enabled) button.disabled = true;
      model.disabled = select.disabled = input.disabled = true;
      const value = toggle ? String(input.checked) : input.value;
      const change = { scope, model: modelKey, version, key, ...(unset ? { unset } : { value }) };
      try {
        const response = await fetch('/_mc/api/config', {
          method: 'POST', headers: { 'X-MC-Control': '1', 'Content-Type': 'application/json' },
          body: JSON.stringify(change), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
        });
        if (response.status === 422) {
          /** @type {unknown} */
          const problem = await response.json();
          if (!problem || typeof problem !== 'object' || !('error' in problem)) throw new Error();
          message.textContent = String(problem.error);
          return;
        }
        const data = await readConfig(response);
        if (controller.signal.aborted) return;
        if (response.ok) {
          dirty = false;
          message.textContent = '';
        } else if (response.status === 409) {
          message.textContent = 'The file changed. Nothing was saved. Check the current value before trying again.';
          if (data.error) conflict = 'The file changed. Nothing was saved. ';
          else version = data.version;
        } else if (response.status !== 404) throw new Error();
        render(data, response.status);
      } catch {
        message.textContent = 'Could not save this setting. Try again.';
      } finally {
        saving = model.disabled = select.disabled = input.disabled = false;
        for (const button of enabled) button.disabled = false;
        if (focused && document.activeElement === document.body) pressed.focus({ preventScroll: true });
      }
    }

    return {
      /** @param {Row} row @param {string} latest */
      update(row, latest) {
        current.textContent = `Current: ${row.value} · Source: ${row.source} · Inherited: ${row.inherited}`;
        reason.textContent = row.reason ?? '';
        input.disabled = save.disabled = reset.disabled = !!row.reason;
        // A draft belongs to the file the user saw, even after a poll shows newer values.
        if (!dirty && input !== document.activeElement) {
          if (toggle) input.checked = row.value === 'true';
          else input.value = key === 'upstreamProxy' ? '' : row.value;
          version = latest;
        }
        if (!node.isConnected) list.append(node);
      },
    };
  }

  /** @param {Config} data @param {number} status */
  function render(data, status) {
    notice.textContent = '';
    if (data.incomplete || status === 503) {
      const found = new Set(data.scopes.map(item => item.id));
      for (const option of select.options) {
        if (!found.has(option.value)) data.scopes.push({ id: option.value, name: option.textContent });
      }
      if (status === 503 && !data.scopes.some(item => item.id === scope)) {
        data.scopes.push({ id: scope, name: 'Unavailable project' });
      }
    }
    const scopes = JSON.stringify(data.scopes);
    if (choices !== scopes) {
      choices = scopes;
      select.replaceChildren(...data.scopes.map(({ id, name }) => {
        const option = element('option', name);
        option.value = id;
        return option;
      }));
      select.value = scope;
    }
    model.disabled = status === 503 && !fields.size;
    if (status === 503) {
      notice.textContent = 'Could not refresh config. Values may be stale.';
      return;
    }
    const missing = status === 404;
    path.textContent = missing ? '' : data.exists ? data.path : `Saving will create ${data.path}`;
    error.textContent = missing ? 'This scope is no longer available.' : data.error
      ? `${conflict}${data.error} New conversation requests that use this file stop with an error.`
      : data.warning ? `${data.warning} New conversation requests stop until the global file is fixed.` : '';
    if (missing || data.error) {
      modelChoices = '';
      models.replaceChildren();
      list.replaceChildren();
      return;
    }
    conflict = '';
    const entries = JSON.stringify(data.models);
    if (modelChoices !== entries) {
      modelChoices = entries;
      models.replaceChildren();
      for (const [name, values] of Object.entries(data.models)) {
        const button = element('button', name);
        button.onclick = () => {
          if (saving || modelKey === name) return;
          model.value = name;
          load(name);
        };
        models.append(button, element('span', Object.entries(values).map(([k, v]) => `${k}: ${v}`).join(', ')));
      }
    }
    for (const row of data.rows) {
      const field = fields.get(row.key) ?? setting(row.key);
      fields.set(row.key, field);
      field.update(row, data.version);
    }
  }

  /** @type {(() => void) | undefined} */
  let stop;
  function load(key = '') {
    modelKey = key;
    stop?.();
    fields.clear();
    list.replaceChildren();
    const query = new URLSearchParams({ scope, model: modelKey });
    stop = poll(async signal => {
      if (saving) return;
      const start = revision;
      try {
        const response = await fetch(`/_mc/api/config?${query}`, {
          headers: { 'X-MC-Control': '1' }, signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
        });
        if (!response.ok && response.status !== 404 && response.status !== 503) throw new Error();
        const data = await readConfig(response);
        if (!signal.aborted && start === revision) render(data, response.status);
      } catch {
        if (!signal.aborted && start === revision) notice.textContent = 'Could not refresh config. Values may be stale.';
      }
    });
  }
  model.oninput = () => load(model.value);
  load();
  return () => {
    stop?.();
    controller.abort();
    page.remove();
  };
}
