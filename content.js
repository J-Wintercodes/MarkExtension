// Content Script für Gemini, ChatGPT und Claude: Textmarker und Radierer.
// Markierungen werden pro Chat lokal gespeichert und beim Öffnen wiederhergestellt.
// Gemini erzwingt Trusted Types, deshalb wird das UI nur mit createElement gebaut (kein innerHTML).

(() => {
  'use strict';
  if (window.__lernmodusLoaded) return;
  window.__lernmodusLoaded = true;

  // Pro Seite: wo die Nachrichten stehen, und welcher Pfad ein noch ungespeicherter neuer Chat ist.
  const SITES = {
    'gemini.google.com': {
      messages: 'user-query, model-response',
      role: (host) => (host.tagName === 'USER-QUERY' ? 'user' : 'model'),
      root: (host, role) => role === 'user'
        ? host.querySelector('.query-text') || host
        : host.querySelector('message-content .markdown') || host.querySelector('message-content') || host,
      // u. a. die "Gedanken" von Gemini Pro
      skip: 'model-thoughts, .thoughts-container, .thoughts-header, mat-icon, .cdk-visually-hidden, message-actions, .response-footer, sources-carousel, sources-carousel-inline',
      isDraft: (path) => /\/app\/?$/.test(path),
    },
    'chatgpt.com': {
      messages: '[data-message-author-role]',
      role: (host) => (host.dataset.messageAuthorRole === 'user' ? 'user' : 'model'),
      root: (host) => host.querySelector('.markdown') || host,
      skip: '',
      isDraft: (path) => !path.includes('/c/'),
    },
    'claude.ai': {
      messages: '[data-testid="user-message"], [data-is-streaming], .font-claude-response, .font-claude-message',
      role: (host) => (host.matches('[data-testid="user-message"]') ? 'user' : 'model'),
      root: (host) => host,
      skip: '',
      isDraft: (path) => !path.startsWith('/chat/'),
    },
  };
  SITES['chat.openai.com'] = SITES['chatgpt.com'];

  const site = SITES[location.hostname];
  if (!site) return;

  const SKIP_SELECTOR = [
    'button', 'svg', 'script', 'style', '.sr-only', '.screen-reader-only', '.lm-ui', site.skip,
  ].filter(Boolean).join(',');
  // Gemini-Markierungen liegen aus älteren Versionen ohne Hostnamen im Speicher.
  const keyPrefix = location.hostname === 'gemini.google.com' ? '' : location.hostname;

  const state = {
    active: false,
    erasing: false,
    chatKey: location.pathname,
    highlights: [],
    // Für Strg+Z: { added: hl, time } oder { removed: [hl, …], time }, das Neueste zuletzt.
    undo: [],
    // Wann zuletzt in einem Eingabefeld getippt wurde (für Strg+Z, s. onKeyDown).
    lastTyped: 0,
  };

  const EDITABLE = 'input, textarea, [contenteditable]:not([contenteditable="false"])';

  // ---------- kleine Helfer ----------

  function h(tag, attrs = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') el.className = v;
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v);
    }
    for (const c of children) if (c != null) el.append(c);
    return el;
  }

  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const normKey = (text) => text.replace(/\s+/g, ' ').trim().slice(0, 150);

  let toastTimer;
  function toast(text) {
    let el = document.querySelector('.lm-toast');
    if (!el) {
      el = h('div', { class: 'lm-ui lm-toast' });
      document.body.append(el);
    }
    el.textContent = text;
    el.classList.add('lm-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('lm-show'), 3000);
  }

  // ---------- Speicher ----------

  const MAX_AGE = 7 * 24 * 60 * 60 * 1000; // eine Woche
  const storeKey = (chatKey) => 'hl:' + keyPrefix + chatKey;

  async function loadHighlights() {
    const key = storeKey(state.chatKey);
    const res = await chrome.storage.local.get(key);
    const all = res[key] || [];
    // Markierungen älter als eine Woche verfallen (gilt für alle Seiten, siehe auch background.js).
    const cutoff = Date.now() - MAX_AGE;
    state.highlights = all.filter((hl) => !(hl.created < cutoff));
    if (state.highlights.length !== all.length) {
      if (state.highlights.length) chrome.storage.local.set({ [key]: state.highlights });
      else chrome.storage.local.remove(key);
    }
  }

  function saveHighlights() {
    const key = storeKey(state.chatKey);
    if (state.highlights.length) chrome.storage.local.set({ [key]: state.highlights });
    else chrome.storage.local.remove(key);
    updateNav();
  }

  // ---------- Nachrichten im DOM ----------

  function toMessage(host) {
    const role = site.role(host);
    return { host, role, root: site.root(host, role) };
  }

  // Nur die äußersten Treffer zählen, falls sich Selektoren verschachteln (z. B. bei Claude).
  const isOuter = (el) => !el.parentElement?.closest(site.messages);

  function getMessages() {
    return [...document.querySelectorAll(site.messages)].filter(isOuter).map(toMessage);
  }

  function findMessage(node) {
    const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    let host = el?.closest(site.messages);
    while (host && !isOuter(host)) host = host.parentElement.closest(site.messages);
    if (!host) return null;
    const msg = toMessage(host);
    return msg.root.contains(el) ? msg : null;
  }

  // Liste aller sichtbaren Textknoten einer Nachricht mit ihrer Position im Gesamttext.
  function buildIndex(root) {
    const nodes = [];
    let text = '';
    // Elemente mitlaufen lassen: ein ausgeschlossenes Element wird samt Inhalt übersprungen
    // (FILTER_REJECT), statt für jeden Textknoten erneut closest() nach oben zu suchen.
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (n.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
        return n.matches(SKIP_SELECTOR) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
      },
    });
    while (walker.nextNode()) {
      nodes.push({ node: walker.currentNode, start: text.length });
      text += walker.currentNode.data;
    }
    return { nodes, text };
  }

  function offsetOf(index, container, offset) {
    if (container.nodeType === Node.TEXT_NODE) {
      const entry = index.nodes.find((e) => e.node === container);
      if (entry) return entry.start + offset;
    }
    const point = document.createRange();
    point.setStart(container, offset);
    point.collapse(true);
    let pos = 0;
    for (const e of index.nodes) {
      if (point.comparePoint(e.node, 0) >= 0) break;
      pos = e.start + e.node.length;
    }
    return pos;
  }

  function wrapRange(index, start, end, hl) {
    const targets = [];
    for (const e of index.nodes) {
      const nodeEnd = e.start + e.node.length;
      if (nodeEnd <= start || e.start >= end) continue;
      targets.push({ node: e.node, from: Math.max(0, start - e.start), to: Math.min(e.node.length, end - e.start) });
    }
    for (const t of targets) {
      let node = t.node;
      if (!node.data.slice(t.from, t.to).trim()) continue;
      if (t.to < node.length) node.splitText(t.to);
      if (t.from > 0) node = node.splitText(t.from);
      const mark = h('mark', { class: `lm-mark lm-${hl.color}`, dataset: { lmId: hl.id } });
      node.parentNode.insertBefore(mark, node);
      mark.append(node);
    }
  }

  function unwrap(id) {
    document.querySelectorAll(`mark.lm-mark[data-lm-id="${id}"]`).forEach((mark) => {
      const parent = mark.parentNode;
      while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
      mark.remove();
      parent.normalize();
    });
  }

  // Sucht die gespeicherte Stelle; bei mehreren Treffern gewinnt der mit dem passendsten Text davor.
  function locate(text, hl) {
    let best = -1;
    let bestScore = -1;
    for (let i = text.indexOf(hl.text); i !== -1; i = text.indexOf(hl.text, i + 1)) {
      const before = text.slice(Math.max(0, i - hl.prefix.length), i);
      let score = 0;
      while (score < before.length && before[before.length - 1 - score] === hl.prefix[hl.prefix.length - 1 - score]) score++;
      if (score > bestScore) {
        best = i;
        bestScore = score;
      }
    }
    return { pos: best, score: bestScore };
  }

  // Erst die Nachricht mit gleichem Anfang; sonst (z. B. wenn Claude den Kopf der Antwort anders
  // rendert) jede Nachricht derselben Rolle, die den Text enthält.
  function findTarget(msgs, hl) {
    const exact = msgs.find((m) => m.role === hl.role && m.key === hl.msgKey);
    if (exact) {
      const { pos } = locate(exact.index.text, hl);
      if (pos >= 0) return { msg: exact, pos };
    }
    let best = null;
    for (const m of msgs) {
      if (m.role !== hl.role || m === exact) continue;
      const { pos, score } = locate(m.index.text, hl);
      if (pos >= 0 && (!best || score > best.score)) best = { msg: m, pos, score };
    }
    return best;
  }

  function restoreAll() {
    const missing = state.highlights.filter((hl) => !document.querySelector(`mark.lm-mark[data-lm-id="${hl.id}"]`));
    if (!missing.length) return;
    // Index erst bauen, wenn eine Nachricht wirklich gebraucht wird (findTarget hört bei der
    // ersten passenden auf).
    const msgs = getMessages().map((m) => {
      let index = null;
      let key = null;
      return {
        ...m,
        get index() { return index || (index = buildIndex(m.root)); },
        set index(v) { index = v; },
        get key() { return key ?? (key = normKey(this.index.text)); },
      };
    });
    // Erst alle Ziele suchen (Markieren ändert den Text nicht, nur die Knoten), dann je Nachricht
    // von hinten nach vorn wrappen: splitText verschiebt so keine Index-Einträge davor, und der
    // Index muss nur bei überlappenden Markierungen neu gebaut werden statt nach jeder.
    const byMsg = new Map();
    for (const hl of missing) {
      const target = findTarget(msgs, hl);
      if (!target) continue; // Nachricht noch nicht geladen (ältere Nachrichten kommen erst beim Hochscrollen)
      if (!byMsg.has(target.msg)) byMsg.set(target.msg, []);
      byMsg.get(target.msg).push({ hl, pos: target.pos });
    }
    for (const [msg, list] of byMsg) {
      const sorted = [...list].sort((a, b) => b.pos - a.pos);
      const overlaps = sorted.some((x, i) => i > 0 && x.pos + x.hl.text.length > sorted[i - 1].pos);
      if (overlaps) {
        // Überlappende Markierungen: Reihenfolge bestimmt, welche Farbe oben liegt (die jüngere
        // innen) – also wie bisher in Speicherreihenfolge und mit frischem Index je Markierung.
        list.forEach(({ hl, pos }, i) => {
          if (i > 0) msg.index = buildIndex(msg.root);
          wrapRange(msg.index, pos, pos + hl.text.length, hl);
        });
        continue;
      }
      for (const { hl, pos } of sorted) wrapRange(msg.index, pos, pos + hl.text.length, hl);
    }
  }

  // Läuft, wenn die Seite 400 ms ruhig ist – spätestens aber nach 3 s, weil manche Seiten
  // (z. B. Claude) das DOM fast ununterbrochen ändern und der Timer sonst nie abläuft.
  let restoreTimer;
  let restoreDeadline = 0;
  function scheduleRestore() {
    if (!state.highlights.length) return;
    clearTimeout(restoreTimer);
    const now = Date.now();
    if (!restoreDeadline) restoreDeadline = now + 3000;
    restoreTimer = setTimeout(() => {
      restoreDeadline = 0;
      restoreAll();
      updateNav();
    },Math.max(0, Math.min(400, restoreDeadline - now)));
  }

  // ---------- Markieren ----------

  function makeHighlight(index, start, end, role) {
    return {
      id: uid(),
      text: index.text.slice(start, end),
      color: 'yellow',
      role,
      msgKey: normKey(index.text),
      prefix: index.text.slice(Math.max(0, start - 40), start),
      created: Date.now(),
    };
  }

  function removeHighlights(ids, undoable = true) {
    if (!ids.size) return;
    ids.forEach(unwrap);
    const removed = state.highlights.filter((x) => ids.has(x.id));
    if (undoable && removed.length) state.undo.push({ removed, time: Date.now() });
    state.highlights = state.highlights.filter((x) => !ids.has(x.id));
    saveHighlights();
  }

  function undo() {
    const step = state.undo.pop();
    if (!step) {
      toast('Nichts zum Rückgängigmachen.');
      return;
    }
    if (step.added) {
      removeHighlights(new Set([step.added.id]), false);
      return;
    }
    state.highlights.push(...step.removed);
    saveHighlights();
    restoreAll();
    updateNav();
  }

  // Radierer: jede Markierung, die den Bereich [start, end) auch nur berührt, wird komplett entfernt.
  function eraseRange(msg, index, start, end) {
    const ids = new Set();
    for (const e of index.nodes) {
      if (e.start + e.node.length <= start || e.start >= end) continue;
      for (let p = e.node.parentElement; p && p !== msg.root; p = p.parentElement) {
        if (p.matches('mark.lm-mark')) ids.add(p.dataset.lmId);
      }
    }
    removeHighlights(ids);
  }

  function onMouseUp(e) {
    if (!alive() || !state.active || e.button !== 0 || e.target.closest('.lm-ui')) return;
    setTimeout(() => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return;
      const range = sel.getRangeAt(0);
      const msg = findMessage(range.startContainer);
      if (!msg) return;
      const endMsg = findMessage(range.endContainer);
      if (!endMsg || endMsg.root !== msg.root) {
        toast('Bitte nur innerhalb einer Nachricht markieren.');
        return;
      }
      const index = buildIndex(msg.root);
      let start = offsetOf(index, range.startContainer, range.startOffset);
      let end = offsetOf(index, range.endContainer, range.endOffset);
      while (start < end && /\s/.test(index.text[start])) start++;
      while (end > start && /\s/.test(index.text[end - 1])) end--;
      sel.removeAllRanges();
      if (state.erasing) {
        if (end > start) eraseRange(msg, index, start, end);
        return;
      }
      if (end - start < 2) return;

      const hl = makeHighlight(index, start, end, msg.role);
      wrapRange(index, start, end, hl);
      state.highlights.push(hl);
      state.undo.push({ added: hl, time: Date.now() });
      saveHighlights();
    }, 0);
  }

  // Mit dem Radierer reicht ein Klick auf eine Markierung.
  function onClick(e) {
    if (!alive() || !state.active || !state.erasing) return;
    const mark = e.target.closest('mark.lm-mark');
    if (!mark || !window.getSelection().isCollapsed) return;
    e.preventDefault();
    e.stopPropagation();
    removeHighlights(new Set([mark.dataset.lmId]));
  }

  // ---------- Leiste ----------

  let bar;
  function buildBar() {
    if (bar) return bar;
    bar = h('div', { class: 'lm-ui lm-bar' },
      h('button', { class: 'lm-tool lm-pen', title: 'Textmarker', onclick: () => setErasing(false) }, '🖍️'),
      h('button', {
        class: 'lm-tool lm-eraser',
        title: 'Radierer: Markierung anklicken oder darüberziehen',
        onclick: () => setErasing(true),
      }, '🧽'),
      h('button', { class: 'lm-tool lm-nav lm-prev', title: 'Vorherige Markierung (Alt+↑)', onclick: () => jump(-1) }, '▲'),
      h('div', { class: 'lm-count', title: 'Markierungen in diesem Chat' }),
      h('button', { class: 'lm-tool lm-nav lm-next', title: 'Nächste Markierung (Alt+↓)', onclick: () => jump(1) }, '▼')
    );
    document.body.append(bar);
    updateNav();
    return bar;
  }

  // ---------- Durch Markierungen springen (wie Strg+F) ----------

  let currentId = null;

  // Eine Markierung kann aus mehreren <mark> bestehen (z. B. über Absätze hinweg) – zählt einmal.
  function markIds() {
    const ids = [];
    for (const m of document.querySelectorAll('mark.lm-mark')) {
      if (!m.closest('.lm-ui') && !ids.includes(m.dataset.lmId)) ids.push(m.dataset.lmId);
    }
    return ids;
  }

  const marksOf = (id) => document.querySelectorAll(`mark.lm-mark[data-lm-id="${id}"]`);

  // Ohne aktuelle Stelle geht es wie bei Strg+F ab der Position im sichtbaren Bereich los.
  function startIndex(ids, dir) {
    const tops = ids.map((id) => marksOf(id)[0].getBoundingClientRect().top);
    if (dir > 0) {
      const i = tops.findIndex((t) => t >= 0);
      return i === -1 ? 0 : i;
    }
    const i = tops.findLastIndex((t) => t < window.innerHeight);
    return i === -1 ? ids.length - 1 : i;
  }

  function jump(dir) {
    const ids = markIds();
    if (!ids.length) {
      toast(state.highlights.length
        ? 'Die Markierungen sind noch nicht geladen – weiter hochscrollen.'
        : 'In diesem Chat gibt es noch keine Markierungen.');
      return;
    }
    const i = ids.indexOf(currentId);
    currentId = ids[i === -1 ? startIndex(ids, dir) : (i + dir + ids.length) % ids.length];
    document.querySelectorAll('mark.lm-current').forEach((m) => m.classList.remove('lm-current'));
    const marks = marksOf(currentId);
    marks.forEach((m) => m.classList.add('lm-current'));
    marks[0].scrollIntoView({ block: 'center', behavior: 'smooth' });
    updateNav();
  }

  function updateNav() {
    if (!bar) return;
    const ids = markIds();
    const i = ids.indexOf(currentId);
    // Nach dem Neu-Rendern einer Nachricht fehlt die Klasse wieder.
    if (i !== -1) marksOf(currentId).forEach((m) => m.classList.add('lm-current'));
    const text = !ids.length ? '0' : i === -1 ? String(ids.length) : `${i + 1}/${ids.length}`;
    const count = bar.querySelector('.lm-count');
    // Nur bei Änderung schreiben, sonst löst der MutationObserver endlos neu aus.
    if (count.textContent !== text) count.textContent = text;
    bar.querySelectorAll('.lm-nav').forEach((b) => { b.disabled = !ids.length; });
  }

  function onKeyDown(e) {
    if (!alive()) return;
    // Strg+M schaltet den Textmarker um, auch während man im Eingabefeld tippt.
    // e.code statt e.key, damit es auch bei anderen Tastaturlayouts/Eingabemethoden greift;
    // gedrückt gehaltene Tasten (e.repeat) würden sonst sofort wieder zurückschalten.
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.code === 'KeyM' || e.key.toLowerCase() === 'm')) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.repeat) return;
      setActive(!state.active);
      toast(state.active ? 'Textmarker an' : 'Textmarker aus');
      return;
    }
    // Strg+Z macht das letzte Markieren/Radieren rückgängig. Im Eingabefeld nur, wenn seitdem
    // nicht getippt wurde – Claude lässt das Eingabefeld nämlich fast immer fokussiert.
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.code === 'KeyZ' || e.key.toLowerCase() === 'z')) {
      if (!state.active) return;
      const last = state.undo[state.undo.length - 1];
      if (e.target.closest?.(EDITABLE) && !(last && last.time > state.lastTyped)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      undo();
      return;
    }
    if (!state.active || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    e.stopPropagation();
    jump(e.key === 'ArrowDown' ? 1 : -1);
  }

  function updateTools() {
    bar?.querySelector('.lm-pen').classList.toggle('lm-selected', !state.erasing);
    bar?.querySelector('.lm-eraser').classList.toggle('lm-selected', state.erasing);
    document.documentElement.classList.toggle('lm-erasing', state.active && state.erasing);
  }

  function setErasing(erasing) {
    state.erasing = erasing;
    updateTools();
  }

  // Beim Einschalten ist immer der Textmarker aktiv, nicht der Radierer.
  function setActive(active) {
    state.active = active;
    state.erasing = false;
    chrome.storage.local.set({ lmActive: active });
    document.documentElement.classList.toggle('lm-active', active);
    buildBar().classList.toggle('lm-hidden', !active);
    updateTools();
    chrome.runtime.sendMessage({ type: 'state', active }).catch(() => {});
  }

  // ---------- Navigation innerhalb der Seite ----------

  async function onChatChange() {
    const oldKey = state.chatKey;
    const newKey = location.pathname;
    // Neuer Chat: die Chat-ID kommt erst nach der ersten Antwort – Markierungen mitnehmen.
    const carried = site.isDraft(oldKey) && !site.isDraft(newKey) ? state.highlights : [];
    state.chatKey = newKey;
    state.undo = [];
    currentId = null;
    await loadHighlights();
    if (carried.length && !state.highlights.length) {
      state.highlights = carried;
      chrome.storage.local.remove(storeKey(oldKey));
      saveHighlights();
    }
    updateNav();
    scheduleRestore();
  }

  // ---------- Verwaistes Skript ----------

  // Nach Neuladen/Update der Extension läuft dieses Skript im offenen Tab weiter, kommt aber nicht
  // mehr an chrome.storage heran. Dann räumt es sich komplett weg, statt halb weiterzumarkieren.
  let observer;
  let chatTimer;
  function onInput(e) {
    if (e.target.closest?.(EDITABLE)) state.lastTyped = Date.now();
  }

  function alive() {
    if (chrome.runtime?.id) return true;
    window.removeEventListener('pointerup', onMouseUp, true);
    window.removeEventListener('mouseup', onMouseUp, true);
    document.removeEventListener('click', onClick, true);
    window.removeEventListener('keydown', onKeyDown, true);
    document.removeEventListener('input', onInput, true);
    observer?.disconnect();
    clearInterval(chatTimer);
    clearTimeout(restoreTimer);
    bar?.remove();
    document.documentElement.classList.remove('lm-active', 'lm-erasing');
    return false;
  }

  // ---------- Start ----------

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type !== 'toggle') return;
    setActive(!state.active);
    sendResponse({ active: state.active });
  });

  (async () => {
    // Leiste/Toast einer verwaisten Vorgängerversion entfernen.
    document.querySelectorAll('.lm-bar, .lm-toast').forEach((el) => el.remove());

    const { lmActive } = await chrome.storage.local.get('lmActive');
    await loadHighlights();
    setActive(lmActive !== false);
    scheduleRestore();

    // pointerup zusätzlich: manche Seiten stoppen mouseup, bevor es bei uns ankommt.
    // Doppelt verarbeitet wird nichts, weil die Auswahl nach dem ersten Durchlauf geleert ist.
    window.addEventListener('pointerup', onMouseUp, true);
    window.addEventListener('mouseup', onMouseUp, true);
    document.addEventListener('click', onClick, true);
    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('input', onInput, true);

    observer = new MutationObserver(() => alive() && scheduleRestore());
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    chatTimer = setInterval(() => {
      if (alive() && location.pathname !== state.chatKey) onChatChange();
    }, 1000);
  })();
})();
