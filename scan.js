/* SCAN: DOM-only global search. No dependency on aviation panel markup. */
// Export the literal search rules without exposing browser state.
export function literalPattern(ordered, caseSensitive) {
  return new RegExp(ordered.map(k => k.term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), caseSensitive ? 'gu' : 'giu');
}
export function matchingKeyword(ordered, text, caseSensitive) {
  return ordered.find(k => new RegExp(`^(?:${k.term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})$`, caseSensitive ? 'u' : 'iu').test(text));
}
const MARK_LIMIT = 20;
const DEFAULT_COLORS = {text: '#000000', background: '#ff0000'};
const COLOR_FIELDS = Object.keys(DEFAULT_COLORS);

function searchTerms({keywords, caseSensitive}) {
  const seen = new Set();
  return keywords.split(',').map(s => s.trim()).filter(term => {
    const key = caseSensitive ? term : term.toLocaleLowerCase();
    if (!term || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function hexColor(value) {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : undefined;
}

function legacyText(background) {
  const rgb = background.slice(1).match(/../g).map(c => parseInt(c, 16) / 255).map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const luminance = rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
  return luminance > 0.179 ? '#000000' : '#ffffff';
}

function migrateMarks(saved, terms) {
  const palette = new Map(Object.entries(saved.paletteColors || {}).map(([key, pair]) => [key.toLowerCase(), pair]));
  return terms.slice(0, MARK_LIMIT).map(term => {
    const slot = saved.colors && Object.hasOwn(saved.colors, term) ? hexColor(saved.colors[term]) : undefined;
    const pair = slot && palette.get(slot);
    const text = hexColor(pair?.text), background = hexColor(pair?.background);
    return {
      term,
      text: text && text !== legacyText(slot) ? text : DEFAULT_COLORS.text,
      background: background && background !== slot ? background : DEFAULT_COLORS.background,
    };
  });
}

function assignMarks(previous, terms, caseSensitive) {
  const assigned = previous.filter(mark => typeof mark?.term === 'string');
  return Array.from({length: MARK_LIMIT}, (_, index) => {
    const term = terms[index];
    // Keep the color with a surviving term when it moves. An unused Mark can
    // be configured in advance at its position.
    let colors = previous[index]?.term === undefined ? previous[index] : undefined;
    if (term !== undefined) {
      const match = assigned.find(mark => mark.term === term) || (!caseSensitive &&
        assigned.find(mark => mark.term.toLocaleLowerCase() === term.toLocaleLowerCase()));
      colors = match || colors;
    }
    return {
      term,
      text: hexColor(colors?.text) ?? DEFAULT_COLORS.text,
      background: hexColor(colors?.background) ?? DEFAULT_COLORS.background,
    };
  });
}

function startScan() {
  const KEY = 'spatchin-scan-v1';
  const ui = Object.fromEntries(['terms', 'enabled', 'case', 'prev', 'next', 'count', 'legend', 'toggle', 'panel', 'indicator', 'keyword-count', 'color-overflow'].map(id => [id, document.getElementById(`scan-${id}`)]));
  const settings = {keywords: '', enabled: true, caseSensitive: false, expanded: false, marks: []};
  try {
    const saved = JSON.parse(localStorage.getItem(KEY));
    if (saved && typeof saved === 'object') {
      if (typeof saved.keywords === 'string') settings.keywords = saved.keywords;
      for (const key of ['enabled', 'caseSensitive', 'expanded']) if (typeof saved[key] === 'boolean') settings[key] = saved[key];
      settings.marks = Array.isArray(saved.marks)
        ? saved.marks.slice(0, MARK_LIMIT)
        : migrateMarks(saved, searchTerms(settings));
    }
  } catch { /* Storage unavailable or malformed: use session defaults. */ }
  ui.terms.value = settings.keywords;
  ui.enabled.checked = settings.enabled;
  ui.case.checked = settings.caseSensitive;
  let matches = [], active = -1, timer;
  const fragments = new WeakMap();
  function selectMatch(mark, selected) {
    for (const part of fragments.get(mark) || [mark]) part.classList.toggle('scan-current', selected);
  }
  const excluded = 'script, style, noscript, input, textarea, select, option, [contenteditable]:not([contenteditable="false"]), [data-scan-ignore], #clock';
  function persist() {
    try {
      localStorage.setItem(KEY, JSON.stringify(settings));
    } catch { /* SCAN still works without storage. */ }
  }
  function disclosure() {
    ui.toggle.setAttribute('aria-expanded', String(settings.expanded));
    ui.panel.hidden = !settings.expanded;
    ui.indicator.textContent = settings.expanded ? '▴' : '▾';
  }
  function paint(element, colors) {
    element.style.backgroundColor = colors.background;
    element.style.color = colors.text;
  }
  const colorList = document.getElementById('scan-color-list');
  const colorRows = colorList ? Array.from({length: MARK_LIMIT}, (_, index) => {
    const row = document.createElement('div');
    row.className = 'scan-color-row';
    const preview = document.createElement('span');
    preview.className = 'scan-color-preview';
    row.append(preview);
    const inputs = {};
    for (const field of COLOR_FIELDS) {
      const label = document.createElement('label');
      label.textContent = field === 'text' ? 'Text' : 'Background';
      const input = document.createElement('input');
      input.type = 'color';
      input.dataset.colorField = field;
      input.setAttribute('aria-label', `Mark ${index + 1} ${field} color`);
      input.addEventListener('input', () => {
        settings.marks[index][field] = input.value;
        apply();
      });
      inputs[field] = input;
      label.append(input);
      row.append(label);
    }
    colorList.append(row);
    return {preview, inputs};
  }) : [];
  function syncColors() {
    colorRows.forEach(({preview, inputs}, index) => {
      const mark = settings.marks[index];
      preview.textContent = mark.term ?? `Mark ${index + 1}`;
      preview.title = preview.textContent;
      paint(preview, mark);
      for (const field of COLOR_FIELDS) inputs[field].value = mark[field];
    });
  }
  document.getElementById('scan-color-reset')?.addEventListener('click', () => {
    settings.marks = [];
    apply();
  });
  function status() {
    const incomplete = [...document.querySelectorAll('[data-scan-incomplete]')]
      .map(element => element.dataset.scanIncomplete);
    const count = !settings.enabled ? 'Highlighting off' : `${active < 0 ? 0 : active + 1} / ${matches.length} matches`;
    ui.count.textContent = settings.enabled && incomplete.length ? `${count} · Incomplete NOTAM coverage` : count;
    if (settings.enabled && incomplete.length) ui.count.title = `Incomplete NOTAM coverage at ${incomplete.join(', ')}`;
    else ui.count.removeAttribute('title');
    ui.prev.disabled = ui.next.disabled = !matches.length;
  }
  function apply() {
    observer.disconnect();
    try {
      const oldActive = active;
      const parents = new Set();
      document.querySelectorAll('mark[data-scan-match]').forEach(mark => {
        parents.add(mark.parentNode);
        mark.replaceWith(document.createTextNode(mark.textContent));
      });
      parents.forEach(parent => parent.normalize());
      matches = [];
      const terms = searchTerms(settings);
      settings.marks = assignMarks(settings.marks, terms, settings.caseSensitive);
      const keywords = terms.map((term, index) => ({term, index, colors: settings.marks[index] ?? DEFAULT_COLORS}));
      if (ui['color-overflow']) ui['color-overflow'].hidden = keywords.length <= MARK_LIMIT;
      const activeKeywords = settings.enabled ? keywords.length : 0;
      const suffix = document.createElement('span');
      suffix.className = 'scan-keyword-label';
      suffix.textContent = ` active keyword${activeKeywords === 1 ? '' : 's'}`;
      ui['keyword-count'].replaceChildren(document.createTextNode(String(activeKeywords)), suffix);
      ui['keyword-count'].title = ui['keyword-count'].textContent;
      ui.legend.replaceChildren(...keywords.map(({term, colors}) => {
        const chip = document.createElement('span');
        chip.className = 'scan-chip'; paint(chip, colors);
        chip.textContent = term;
        return chip;
      }));
      syncColors();
      if (settings.enabled && keywords.length) {
        // Escape every keyword: searches are literal, never user-provided regex or HTML.
        const ordered = [...keywords].sort((a, b) => b.term.length - a.term.length || a.index - b.index);
        const pattern = literalPattern(ordered, settings.caseSensitive);
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
          acceptNode: node => (node.nodeValue.trim() || (node.nodeValue && node.parentElement.closest('[data-scan-flow]'))) && !node.parentElement.closest(excluded) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
        });
        // Explicit report flows retain one logical text stream across source links.
        const groups = [], flows = new Map();
        while (walker.nextNode()) {
          const node = walker.currentNode, flow = node.parentElement.closest('[data-scan-flow]');
          if (!flow) { groups.push([node]); continue; }
          if (!flows.has(flow)) { const group = []; flows.set(flow, group); groups.push(group); }
          flows.get(flow).push(node);
        }
        for (const nodes of groups) {
          const text = nodes.map(node => node.nodeValue).join('');
          const found = [...text.matchAll(pattern)].map(match => ({
            start: match.index, end: match.index + match[0].length,
            keyword: matchingKeyword(ordered, match[0], settings.caseSensitive), parts: []
          }));
          if (!found.length) continue;
          let base = 0;
          for (const node of nodes) {
            const value = node.nodeValue, end = base + value.length;
            const local = found.filter(match => match.start < end && match.end > base);
            if (local.length) {
              const fragment = document.createDocumentFragment();
              let offset = 0;
              for (const match of local) {
                const start = Math.max(0, match.start - base), stop = Math.min(value.length, match.end - base);
                fragment.append(document.createTextNode(value.slice(offset, start)));
                const mark = document.createElement('mark');
                mark.dataset.scanMatch = ''; paint(mark, match.keyword.colors);
                mark.textContent = value.slice(start, stop); fragment.append(mark); match.parts.push(mark);
                offset = stop;
              }
              fragment.append(document.createTextNode(value.slice(offset)));
              node.replaceWith(fragment);
            }
            base = end;
          }
          for (const match of found) {
            const first = match.parts[0];
            fragments.set(first, match.parts); matches.push(first);
          }
        }
      }
      active = oldActive < 0 || !matches.length ? -1 : Math.min(oldActive, matches.length - 1);
      if (active >= 0) selectMatch(matches[active], true);
      persist(); status();
    } finally {
      observer.observe(document.body, {subtree: true, childList: true, characterData: true});
    }
  }
  function navigate(direction) {
    // Flush a pending refresh before selecting a match in replaced content.
    if (timer) { clearTimeout(timer); timer = null; apply(); }
    if (!matches.length) return;
    if (active >= 0) selectMatch(matches[active], false);
    active = active < 0 ? (direction > 0 ? 0 : matches.length - 1) : (active + direction + matches.length) % matches.length;
    const target = matches[active];
    // Standard disclosure mechanisms; custom panels can also handle scan:reveal.
    for (let parent = target.parentElement; parent; parent = parent.parentElement) {
      if (parent instanceof HTMLDetailsElement) parent.open = true;
      if (parent.hidden) {
        parent.hidden = false;
        document.querySelectorAll('[aria-controls], [data-expand]').forEach(control => {
          if ((parent.id && control.getAttribute('aria-controls')?.split(/\s+/).includes(parent.id)) || (control.dataset.expand && parent.id === `detail-${control.dataset.expand}`)) {
            control.setAttribute('aria-expanded', 'true');
            if (control.dataset.expand) control.textContent = 'Hide details ▴';
          }
        });
      }
    }
    target.dispatchEvent(new CustomEvent('scan:reveal', {bubbles: true}));
    selectMatch(target, true);
    target.scrollIntoView({block: 'center', behavior: 'instant'});
    status();
  }
  const observer = new MutationObserver(records => {
    if (!records.some(record => !record.target.parentElement?.closest(excluded) && !(record.target instanceof Element && record.target.closest(excluded)))) return;
    clearTimeout(timer);
    timer = setTimeout(() => { timer = null; apply(); }, 80);
  });
  function change() {
    settings.keywords = ui.terms.value;
    settings.enabled = ui.enabled.checked;
    settings.caseSensitive = ui.case.checked;
    active = -1;
    clearTimeout(timer); timer = null; apply();
  }
  ui.terms.addEventListener('input', change);
  ui.toggle.addEventListener('click', () => {
    settings.expanded = !settings.expanded;
    disclosure(); persist();
  });
  ui.enabled.addEventListener('change', change);
  ui.case.addEventListener('change', change);
  ui.prev.addEventListener('click', () => navigate(-1));
  ui.next.addEventListener('click', () => navigate(1));
  ui.terms.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); navigate(event.shiftKey ? -1 : 1); }
  });
  disclosure(); apply();
}

// Node can import and test the pure helpers without a browser.
if (typeof document !== 'undefined') startScan();
