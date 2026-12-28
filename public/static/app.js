// flaredesk client glue: local times, clickable rows, keyboard shortcuts,
// composer mode and live updates. Plain JS; no build step. CSP forbids inline
// scripts, so everything lives here.
(function () {
  'use strict';

  // "5m ago", "3h ago", "2d ago", then a short date: lists stay scannable and
  // the full local date is one hover away.
  function relative(d) {
    var s = Math.round((Date.now() - d.getTime()) / 1000);
    if (s < 0) return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    if (s < 7 * 86400) return Math.floor(s / 86400) + 'd ago';
    var sameYear = d.getFullYear() === new Date().getFullYear();
    return d.toLocaleDateString(undefined, sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
  }

  function localTimes(root) {
    root.querySelectorAll('time[datetime]').forEach(function (el) {
      if (el.dataset.local) return;
      var d = new Date(el.getAttribute('datetime'));
      if (isNaN(d)) return;
      var full = d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
      if (el.dataset.rel) {
        el.title = full;
        el.textContent = relative(d);
      } else {
        el.title = el.textContent;
        el.textContent = full;
      }
      el.dataset.local = '1';
    });
  }

  // Sidebar queue sizes, refreshed whenever the workspace reports a change.
  var countsTimer = null;
  function loadCounts() {
    var slots = document.querySelectorAll('[data-count]');
    if (!slots.length) return;
    fetch('/tickets/counts', { credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (c) {
        if (!c) return;
        slots.forEach(function (el) {
          var n = c[el.dataset.count];
          el.textContent = n ? String(n) : '';
        });
      })
      .catch(function () {});
  }
  document.addEventListener('DOMContentLoaded', loadCounts);
  document.addEventListener('live', function () {
    clearTimeout(countsTimer);
    countsTimer = setTimeout(loadCounts, 800);
  });

  // Mobile navigation drawer. The links work without this (via :target);
  // the class avoids the hash jump and lets Esc close it.
  function setNav(open) {
    document.body.classList.toggle('nav-open', open);
    if (!open && location.hash === '#sidebar') history.replaceState(null, '', location.pathname + location.search);
  }
  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest ? e.target.closest('[data-nav-open], [data-nav-close], [data-palette-open], [data-shortcuts-open]') : null;
    if (!t) return;
    if (t.hasAttribute('data-nav-open')) { e.preventDefault(); setNav(true); }
    else if (t.hasAttribute('data-nav-close')) { e.preventDefault(); setNav(false); }
    else if (t.hasAttribute('data-shortcuts-open')) {
      var help = document.getElementById('shortcut-help');
      if (help && help.showModal && !help.open) help.showModal();
    } else if (window.fdOpenPalette) window.fdOpenPalette();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && document.body.classList.contains('nav-open')) setNav(false);
  });
  document.addEventListener('DOMContentLoaded', function () {
    // Show the shortcut the way this platform types it.
    if (!/Mac|iPhone|iPad/.test(navigator.platform || '')) {
      document.querySelectorAll('.search-trigger kbd').forEach(function (k) { k.textContent = 'Ctrl K'; });
    }
  });

  function composerMode() {
    var form = document.getElementById('composer');
    if (!form) return;
    var note = document.getElementById('kind-note');
    form.classList.toggle('note-mode', !!(note && note.checked));
    var btn = document.getElementById('send-btn');
    var later = document.getElementById('send-later');
    var scheduling = !!(later && later.value);
    if (btn) btn.textContent = scheduling ? 'Schedule' : note && note.checked ? 'Add note' : 'Send reply';
    var solve = document.getElementById('send-solve');
    if (solve) solve.textContent = note && note.checked ? 'Note & solve' : 'Send & solve';
  }

  // Small transient notices. Server code triggers them with
  // `HX-Trigger: {"toast": "Saved"}`; network/server errors raise them too.
  function toast(msg, kind) {
    var box = document.getElementById('toasts');
    if (!box || !msg) return;
    var el = document.createElement('div');
    el.className = 'toast' + (kind === 'error' ? ' toast-error' : '');
    el.textContent = msg;
    box.appendChild(el);
    if (kind === 'error') {
      // Errors stay until dismissed: they're easy to miss and may need re-reading.
      var close = document.createElement('button');
      close.type = 'button';
      close.className = 'toast-close';
      close.setAttribute('aria-label', 'Dismiss');
      close.textContent = '\u00d7';
      close.addEventListener('click', function () { el.remove(); });
      el.appendChild(close);
      return;
    }
    setTimeout(function () { el.classList.add('out'); }, 3500);
    setTimeout(function () { el.remove(); }, 4000);
  }
  window.fdToast = toast;
  document.addEventListener('toast', function (e) { toast(e.detail && e.detail.value); });
  document.addEventListener('htmx:responseError', function (e) {
    var xhr = e.detail && e.detail.xhr;
    var text = xhr && xhr.status < 500 && xhr.responseText && xhr.responseText.length < 200 ? xhr.responseText : 'Something went wrong. Please try again.';
    toast(text, 'error');
  });
  document.addEventListener('htmx:sendError', function () {
    toast('Network error — check your connection and try again.', 'error');
  });

  document.addEventListener('DOMContentLoaded', function () {
    localTimes(document);
    composerMode();
    connectLive();
  });
  document.addEventListener('htmx:afterSettle', function (e) {
    localTimes(e.target);
  });
  document.addEventListener('change', function (e) {
    if (e.target && (e.target.name === 'kind' || e.target.id === 'send-later')) composerMode();
  });

  // Composer suggestions: "@" in a note picks a teammate to mention; "/" at
  // the start of a word picks a macro (same as the "Insert macro" menu).
  (function () {
    var body = document.getElementById('body');
    var list = document.getElementById('mention-list');
    if (!body || !list) return;
    var people = [];
    try { people = JSON.parse(body.dataset.mentions || '[]'); } catch (x) { people = []; }
    var macroSel = document.getElementById('macro-select');
    var macros = macroSel ? Array.prototype.slice.call(macroSel.options).filter(function (o) { return o.value; }).map(function (o) { return { id: o.value, n: o.textContent }; }) : [];
    var MENTION = /(?:^|[^\p{L}\p{N}_@])@([\p{L}\p{N}._-]{0,40})$/u;
    var SLASH = /(?:^|\s)\/([\p{L}\p{N} _-]{0,40})$/u;
    var matches = [];
    var mode = null;
    var active = 0;
    function isNote() { var r = document.getElementById('kind-note'); return !r || r.checked; }
    function close() { list.hidden = true; matches = []; mode = null; }
    function before() { return body.value.slice(0, body.selectionStart || 0); }
    function render() {
      list.textContent = '';
      list.setAttribute('aria-label', mode === 'macro' ? 'Insert a macro' : 'Mention a teammate');
      matches.forEach(function (p, i) {
        var li = document.createElement('li');
        li.setAttribute('role', 'option');
        li.className = 'mention-item' + (i === active ? ' active' : '');
        li.textContent = mode === 'macro' ? p.n : p.n + ' (@' + p.h + ')';
        li.addEventListener('mousedown', function (e) { e.preventDefault(); pick(p); });
        list.appendChild(li);
      });
      list.hidden = matches.length === 0;
    }
    function pick(p) {
      var pos = body.selectionStart || 0;
      var head = before();
      if (mode === 'macro') {
        // Drop the typed "/query", then insert the macro where it was.
        head = head.replace(/\/[\p{L}\p{N} _-]{0,40}$/u, '');
        body.value = head + body.value.slice(pos);
        body.setSelectionRange(head.length, head.length);
        close();
        applyMacro(p.id, macroSel.dataset.ticket);
        return;
      }
      head = head.replace(/@([\p{L}\p{N}._-]{0,40})$/u, '@' + p.h + ' ');
      body.value = head + body.value.slice(pos);
      body.setSelectionRange(head.length, head.length);
      body.dispatchEvent(new Event('input', { bubbles: true }));
      close();
      body.focus();
    }
    body.addEventListener('input', function () {
      var text = before();
      var m = macros.length ? SLASH.exec(text) : null;
      if (m) {
        var q = m[1].toLowerCase();
        mode = 'macro';
        matches = macros.filter(function (x) { return x.n.toLowerCase().indexOf(q) !== -1; }).slice(0, 8);
      } else if (people.length && isNote() && (m = MENTION.exec(text))) {
        var h = m[1].toLowerCase();
        mode = 'mention';
        matches = people.filter(function (p) { return p.h.indexOf(h) === 0 || p.n.toLowerCase().indexOf(h) !== -1; }).slice(0, 6);
      } else return close();
      active = 0;
      render();
    });
    body.addEventListener('keydown', function (e) {
      if (list.hidden || !matches.length) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); active = (active + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length; render(); }
      else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pick(matches[active]); }
      else if (e.key === 'Escape') { e.preventDefault(); close(); }
    });
    body.addEventListener('blur', function () { setTimeout(close, 150); });
  })();

  // Pasting a screenshot into the composer attaches it (agents paste far more
  // often than they browse for files).
  document.addEventListener('paste', function (e) {
    var body = e.target;
    if (!body || body.id !== 'body' || !e.clipboardData || !window.DataTransfer) return;
    var pasted = Array.prototype.filter.call(e.clipboardData.files || [], function (f) { return /^image\//.test(f.type); });
    var input = document.querySelector('#composer input[type=file][name=files]');
    if (!pasted.length || !input) return;
    e.preventDefault();
    var dt = new DataTransfer();
    Array.prototype.forEach.call(input.files || [], function (f) { dt.items.add(f); });
    pasted.forEach(function (f, i) {
      // Clipboard images are all called "image.png"; give each a distinct name.
      var ext = (f.type.split('/')[1] || 'png').replace(/[^a-z0-9]/g, '');
      dt.items.add(new File([f], 'pasted-' + new Date().toISOString().replace(/[:.]/g, '-') + (i ? '-' + i : '') + '.' + ext, { type: f.type }));
    });
    input.files = dt.files;
    toast(pasted.length === 1 ? 'Image attached.' : pasted.length + ' images attached.');
  });

  // Macros: fetch the rendered text for this ticket and insert it at the cursor.
  document.addEventListener('change', function (e) {
    var sel = e.target;
    if (!sel || sel.id !== 'macro-select' || !sel.value) return;
    var id = sel.value;
    sel.value = '';
    applyMacro(id, sel.dataset.ticket);
  });

  function applyMacro(id, ticket) {
    fetch('/tickets/' + ticket + '/macros/' + encodeURIComponent(id), { credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then(function (r) { if (!r.ok) throw new Error(String(r.status)); return r.json(); })
      .then(function (m) {
        var body = document.getElementById('body');
        if (!body) return;
        var start = body.selectionStart || 0, end = body.selectionEnd || 0;
        body.value = body.value.slice(0, start) + m.body + body.value.slice(end);
        var radio = document.getElementById(m.note ? 'kind-note' : 'kind-reply');
        if (radio) radio.checked = true;
        composerMode();
        var status = document.getElementById('composer-status');
        if (status && m.status) status.value = m.status;
        // Applied when the message is sent, alongside the status.
        var mt = document.getElementById('composer-macro-tags');
        if (mt && m.tags && m.tags.length) mt.value = (mt.value ? mt.value + ',' : '') + m.tags.join(',');
        var ma = document.getElementById('composer-macro-assign');
        if (ma && m.assign) ma.value = '1';
        body.focus();
        body.setSelectionRange(start + m.body.length, start + m.body.length);
      })
      .catch(function () { toast('Could not load that macro.', 'error'); });
  }

  // AI draft: fetched on demand, inserted for the agent to edit; never sent automatically.
  document.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest && e.target.closest('#ai-suggest');
    if (!btn) return;
    var body = document.getElementById('body');
    var csrf = JSON.parse(document.body.getAttribute('hx-headers') || '{}')['X-CSRF-Token'];
    btn.disabled = true;
    var label = btn.textContent;
    btn.textContent = 'Thinking…';
    fetch('/tickets/' + btn.dataset.ticket + '/suggest', { method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF-Token': csrf, Accept: 'application/json' } })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (j) {
          if (!r.ok || !j.body) throw new Error(j.error || 'No suggestion this time.');
          return j;
        });
      })
      .then(function (j) {
        if (!body) return;
        body.value = body.value ? body.value + '\n\n' + j.body : j.body;
        var reply = document.getElementById('kind-reply');
        if (reply) reply.checked = true;
        composerMode();
        body.focus();
        toast('Draft added. Review it before sending.');
      })
      .catch(function (err) { toast(err.message || 'No suggestion this time.', 'error'); })
      .then(function () { btn.disabled = false; btn.textContent = label; });
  });

  // Help-center article picker: inserts "Title: URL" at the cursor.
  document.addEventListener('change', function (e) {
    var sel = e.target;
    if (!sel || sel.id !== 'article-select' || !sel.value) return;
    var body = document.getElementById('body');
    var text = sel.options[sel.selectedIndex].text + ': ' + sel.value;
    sel.value = '';
    if (!body) return;
    var start = body.selectionStart || body.value.length, end = body.selectionEnd || body.value.length;
    body.value = body.value.slice(0, start) + text + body.value.slice(end);
    body.focus();
    body.setSelectionRange(start + text.length, start + text.length);
  });

  // Composer drafts survive reloads and navigation (per ticket, this browser only).
  function draftKey() {
    var t = document.body.dataset.ticket;
    return t ? 'fd-draft-' + (document.body.dataset.me || '') + '-' + t : null;
  }
  var draftTimer = null;
  document.addEventListener('input', function (e) {
    if (!e.target || e.target.id !== 'body') return;
    var key = draftKey();
    if (!key) return;
    clearTimeout(draftTimer);
    draftTimer = setTimeout(function () {
      try { if (e.target.value) localStorage.setItem(key, e.target.value); else localStorage.removeItem(key); } catch (x) {}
    }, 400);
  });
  document.addEventListener('DOMContentLoaded', function () {
    var key = draftKey();
    var body = document.getElementById('body');
    if (!key || !body) return;
    if (body.value) {
      // The server refused the message and handed the text back: the saved
      // copy was dropped on submit, so keep this one in case the tab closes.
      try { localStorage.setItem(key, body.value); } catch (x) {}
      return;
    }
    var saved = null;
    try { saved = localStorage.getItem(key); } catch (x) {}
    if (saved) { body.value = saved; toast('Draft restored.'); }
  });
  document.addEventListener('submit', function (e) {
    if (e.target && e.target.id === 'composer') {
      var key = draftKey();
      clearTimeout(draftTimer);
      try { if (key) localStorage.removeItem(key); } catch (x) {}
    }
  });
  // Ctrl/Cmd + Enter sends from the composer.
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || !e.target || e.target.id !== 'body') return;
    var form = document.getElementById('composer');
    if (form && e.target.value.trim()) { e.preventDefault(); form.requestSubmit(document.getElementById('send-btn')); }
  });

  // Wide tables and report cards scroll sideways on small screens. A scroll
  // area with nothing focusable inside can't be reached from the keyboard, so
  // it becomes a labelled, focusable region for as long as it overflows.
  function scrollRegions() {
    document.querySelectorAll('.report-grid .card, table.list').forEach(function (el) {
      var overflows = el.scrollWidth > el.clientWidth + 1;
      var marked = el.hasAttribute('data-scroll-region');
      if (overflows && !marked && !el.querySelector('a[href], button, input, select, textarea, [tabindex]')) {
        el.setAttribute('data-scroll-region', '');
        el.setAttribute('tabindex', '0');
        // A table keeps its own role (and rows/columns for screen readers);
        // a plain container is announced as a named region.
        if (el.tagName !== 'TABLE') {
          var heading = el.querySelector('h2, h3');
          el.setAttribute('role', 'region');
          el.setAttribute('aria-label', ((heading && heading.textContent.trim()) || 'Report') + ' (scrolls sideways)');
        }
      } else if (!overflows && marked) {
        ['data-scroll-region', 'tabindex'].concat(el.tagName !== 'TABLE' ? ['role', 'aria-label'] : []).forEach(function (a) { el.removeAttribute(a); });
      }
    });
  }
  var scrollTimer = null;
  document.addEventListener('DOMContentLoaded', scrollRegions);
  document.addEventListener('htmx:afterSettle', scrollRegions);
  window.addEventListener('resize', function () {
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(scrollRegions, 150);
  });

  // <select data-autosubmit> submits its form on change (CSP forbids inline handlers).
  document.addEventListener('change', function (e) {
    var el = e.target;
    if (el && el.dataset && el.dataset.autosubmit && el.form) el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit();
  });

  // Board: drag a card to another column to change its status. The card's
  // own "Move to" form is the keyboard / no-JS path; this is a shortcut.
  var board = document.querySelector('[data-board]');
  if (board) {
    var dragged = null;
    board.addEventListener('dragstart', function (e) {
      var card = e.target.closest && e.target.closest('.board-card');
      if (!card) return;
      dragged = card;
      card.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', card.dataset.number);
    });
    board.addEventListener('dragend', function () {
      if (dragged) dragged.classList.remove('dragging');
      dragged = null;
      board.querySelectorAll('.drop-target').forEach(function (c) { c.classList.remove('drop-target'); });
    });
    board.addEventListener('dragover', function (e) {
      var col = e.target.closest && e.target.closest('.board-col');
      if (!col || !dragged) return;
      e.preventDefault();
      board.querySelectorAll('.drop-target').forEach(function (c) { if (c !== col) c.classList.remove('drop-target'); });
      col.classList.add('drop-target');
    });
    board.addEventListener('drop', function (e) {
      var col = e.target.closest && e.target.closest('.board-col');
      if (!col || !dragged) return;
      e.preventDefault();
      var card = dragged;
      var from = card.closest('.board-col');
      if (from === col) return;
      var status = col.dataset.status;
      var list = col.querySelector('.board-cards');
      var empty = list.querySelector('.board-empty');
      if (empty) empty.remove();
      list.insertBefore(card, list.firstChild);
      var sel = card.querySelector('select[name=status]');
      if (sel) sel.value = status;
      var body = new FormData();
      body.set('status', status);
      var csrf = JSON.parse(document.body.getAttribute('hx-headers') || '{}')['X-CSRF-Token'];
      fetch('/tickets/' + card.dataset.number + '/update', { method: 'POST', credentials: 'same-origin', redirect: 'manual', headers: { 'X-CSRF-Token': csrf }, body: body })
        .then(function (res) {
          if (!(res.ok || res.type === 'opaqueredirect')) throw new Error('HTTP ' + res.status);
          [from, col].forEach(function (c) {
            var n = c.querySelectorAll('.board-card').length;
            var count = c.querySelector('.count');
            if (count) count.textContent = String(n);
          });
        })
        .catch(function () {
          // Put it back and say so; the server state is unchanged.
          from.querySelector('.board-cards').insertBefore(card, from.querySelector('.board-cards').firstChild);
          if (sel) sel.value = from.dataset.status;
          toast('Could not move #' + card.dataset.number + '. Please try again.', 'error');
        });
    });
  }

  // Bulk selection: show the bulk bar while any row is checked.
  function syncBulk() {
    var bar = document.getElementById('bulk');
    if (!bar) return;
    var checked = document.querySelectorAll('.row-check:checked').length;
    bar.hidden = checked === 0;
    var count = document.getElementById('bulk-count');
    if (count) count.textContent = String(checked);
    var all = document.getElementById('select-all');
    var boxes = document.querySelectorAll('.row-check');
    if (all) all.checked = checked > 0 && checked === boxes.length;
  }
  document.addEventListener('change', function (e) {
    if (e.target && e.target.id === 'select-all') {
      document.querySelectorAll('.row-check').forEach(function (b) { b.checked = e.target.checked; });
    }
    if (e.target && (e.target.id === 'select-all' || e.target.classList.contains('row-check'))) syncBulk();
  });
  document.addEventListener('htmx:afterSettle', syncBulk);
  // Don't let a live refresh wipe out a selection in progress.
  document.addEventListener('htmx:beforeRequest', function (e) {
    var el = e.detail && e.detail.elt;
    // Same while keyboard focus is inside the list, or the focused row would vanish.
    if (el && el.id === 'ticket-list' && (document.querySelector('.row-check:checked') || el.contains(document.activeElement))) e.preventDefault();
  });

  // Whole ticket row is clickable, but real links/inputs keep their behaviour.
  document.addEventListener('click', function (e) {
    var row = e.target.closest && e.target.closest('tr[data-href]');
    if (!row || e.target.closest('a, button, input, select, label')) return;
    window.location.href = row.dataset.href;
  });

  // Prevent double-submits on slow connections.
  document.addEventListener('submit', function (e) {
    var f = e.target;
    // A cancelled data-confirm already prevented the submit; leave the button usable.
    if (e.defaultPrevented) return;
    if (f.hasAttribute('hx-post') || f.method.toLowerCase() !== 'post') return;
    var b = f.querySelector('button[type=submit]');
    if (b) setTimeout(function () { b.disabled = true; }, 0);
  });

  // Confirm destructive actions: <form data-confirm="...">.
  document.addEventListener('submit', function (e) {
    var msg = e.target.dataset && e.target.dataset.confirm;
    if (msg && !window.confirm(msg)) e.preventDefault();
  }, true);

  // Command palette (Ctrl/Cmd+K): pages are matched locally, tickets come from
  // /tickets/quick. Results are built with textContent, never HTML strings.
  var palette = document.getElementById('palette');
  if (palette && palette.showModal) {
    var PAGES = [['Overview', '/overview'], ['Tickets', '/tickets'], ['Board', '/tickets/board'], ['New ticket', '/tickets/new'], ['My tickets', '/tickets?assignee=me'],
      ['Unassigned', '/tickets?assignee=none'], ['Contacts', '/contacts'], ['Organizations', '/contacts/orgs'], ['Help center', '/kb'], ['Reports', '/reports'],
      ['Notifications', '/notifications'], ['Account', '/account'], ['Settings', '/settings'], ['Macros', '/settings/macros'], ['Rules', '/settings/rules']];
    var input = document.getElementById('palette-input');
    var list = document.getElementById('palette-list');
    var items = [];
    var active = 0;
    var seq = 0;
    var timer = null;
    function render(entries) {
      items = entries;
      active = 0;
      list.textContent = '';
      entries.forEach(function (it, i) {
        var li = document.createElement('li');
        li.setAttribute('role', 'option');
        li.id = 'palette-opt-' + i;
        li.className = 'palette-item' + (i === 0 ? ' active' : '');
        var label = document.createElement('span');
        label.textContent = it.label;
        li.appendChild(label);
        if (it.hint) { var h = document.createElement('span'); h.className = 'muted small'; h.textContent = it.hint; li.appendChild(h); }
        li.addEventListener('click', function () { window.location.href = it.href; });
        list.appendChild(li);
      });
      input.setAttribute('aria-activedescendant', entries.length ? 'palette-opt-0' : '');
      // Tell screen readers whether there is a result list to move through.
      input.setAttribute('aria-expanded', entries.length ? 'true' : 'false');
    }
    function move(d) {
      if (!items.length) return;
      var els = list.querySelectorAll('.palette-item');
      els[active].classList.remove('active');
      active = (active + d + items.length) % items.length;
      els[active].classList.add('active');
      els[active].scrollIntoView({ block: 'nearest' });
      input.setAttribute('aria-activedescendant', els[active].id);
    }
    function search() {
      var q = input.value.trim();
      var lq = q.toLowerCase();
      var pages = PAGES.filter(function (p) { return !lq || p[0].toLowerCase().indexOf(lq) !== -1; }).map(function (p) { return { label: p[0], href: p[1], hint: 'Page' }; });
      var num = /^#?(\d{1,9})$/.exec(q);
      var head = num ? [{ label: 'Open ticket #' + num[1], href: '/tickets/' + num[1], hint: 'Ticket' }] : [];
      render(head.concat(pages.slice(0, 6)));
      if (!q) return;
      var mine = ++seq;
      clearTimeout(timer);
      timer = setTimeout(function () {
        fetch('/tickets/quick?q=' + encodeURIComponent(q), { credentials: 'same-origin', headers: { Accept: 'application/json' } })
          .then(function (r) { return r.ok ? r.json() : { tickets: [] }; })
          .then(function (d) {
            if (mine !== seq) return; // a newer keystroke won
            var found = d.tickets.filter(function (t) { return !num || String(t.number) !== num[1]; }).map(function (t) {
              return { label: '#' + t.number + ' ' + t.subject, href: '/tickets/' + t.number, hint: t.status.replace('_', ' ') };
            });
            render(head.concat(found, pages.slice(0, 4)));
          })
          .catch(function () {});
      }, 150);
    }
    input.addEventListener('input', search);
    input.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
      else if (e.key === 'Enter' && items[active]) { e.preventDefault(); window.location.href = items[active].href; }
    });
    var openPalette = function () {
      if (palette.open) { palette.close(); return; }
      input.value = '';
      search();
      palette.showModal();
      input.focus();
    };
    // The top bar's search box opens the same palette.
    window.fdOpenPalette = openPalette;
    document.addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault();
        openPalette();
      }
    });
    // A click on the backdrop closes it, like every other command palette.
    palette.addEventListener('click', function (e) { if (e.target === palette) palette.close(); });
  }

  // Keyboard shortcuts: j/k move in the list, Enter/o opens, r reply, n note,
  // / search, c create, g t tickets, ? help.
  var pendingG = false;
  document.addEventListener('keydown', function (e) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    var t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) {
      if (e.key === 'Escape') t.blur();
      return;
    }
    var rows = Array.prototype.slice.call(document.querySelectorAll('tr[data-href]'));
    var cur = rows.findIndex(function (r) { return r.classList.contains('selected'); });
    function select(i) {
      if (!rows.length) return;
      i = Math.max(0, Math.min(rows.length - 1, i));
      rows.forEach(function (r) { r.classList.remove('selected'); });
      rows[i].classList.add('selected');
      rows[i].scrollIntoView({ block: 'nearest' });
      // Move real focus too, so screen readers announce the row and Enter opens it.
      var link = rows[i].querySelector('td.subject a') || rows[i].querySelector('a');
      if (link) link.focus({ preventScroll: true });
    }
    var body = document.getElementById('body');
    if (pendingG) {
      pendingG = false;
      if (e.key === 't') { window.location.href = '/tickets'; e.preventDefault(); }
      return;
    }
    switch (e.key) {
      case '?': {
        var help = document.getElementById('shortcut-help');
        if (!help || !help.showModal) return;
        if (!help.open) help.showModal();
        break;
      }
      case 'g': pendingG = true; setTimeout(function () { pendingG = false; }, 1200); break;
      case 'a':
      case 's': {
        // Ticket page: a = assign to me, s = solve (through the sidebar form, so it saves like a click).
        var props = document.getElementById('ticket-props');
        if (!props) return;
        var field = props.querySelector(e.key === 'a' ? 'select[name=assignee]' : 'select[name=status]');
        var value = e.key === 'a' ? document.body.dataset.me : 'solved';
        if (!field || !value || field.value === value) return;
        field.value = value;
        field.dispatchEvent(new Event('change', { bubbles: true }));
        break;
      }
      case 'c':
        if (!document.getElementById('shortcut-help')) return;
        window.location.href = '/tickets/new';
        break;
      case 'j': select(cur + 1); break;
      case 'k': select(cur < 0 ? 0 : cur - 1); break;
      case 'x': {
        if (cur < 0) return;
        var box = rows[cur].querySelector('.row-check');
        if (!box) return;
        box.checked = !box.checked;
        syncBulk();
        break;
      }
      case 'o':
      case 'Enter':
        if (cur >= 0) window.location.href = rows[cur].dataset.href;
        else return;
        break;
      case '/': {
        var q = document.getElementById('q');
        if (!q) return;
        q.focus();
        break;
      }
      case 'r':
      case 'n': {
        if (!body) return;
        var radio = document.getElementById(e.key === 'r' ? 'kind-reply' : 'kind-note');
        if (radio) radio.checked = true;
        composerMode();
        body.focus();
        break;
      }
      default:
        return;
    }
    e.preventDefault();
  });

  // Collision detection: tell the hub which ticket we're on and whether we're
  // typing; show other agents on the same ticket. Names go in via textContent.
  var liveSocket = null;
  var typingTimer = null;
  var typingSent = false;
  function sendPresence(typing) {
    var ticket = document.body.dataset.ticket;
    if (!liveSocket || !ticket) return;
    try { liveSocket.send(JSON.stringify({ type: 'presence', ticket: Number(ticket), typing: !!typing })); } catch (x) {}
    typingSent = !!typing;
  }
  function renderPresence(ev) {
    var box = document.getElementById('presence');
    if (!box || String(ev.ticket) !== document.body.dataset.ticket) return;
    var me = document.body.dataset.me;
    var others = (ev.agents || []).filter(function (a) { return a.id !== me; });
    if (!others.length) { box.hidden = true; box.textContent = ''; return; }
    var typing = others.filter(function (a) { return a.typing; }).map(function (a) { return a.name; });
    var viewing = others.filter(function (a) { return !a.typing; }).map(function (a) { return a.name; });
    var parts = [];
    if (typing.length) parts.push(typing.join(', ') + (typing.length > 1 ? ' are' : ' is') + ' replying…');
    if (viewing.length) parts.push(viewing.join(', ') + (viewing.length > 1 ? ' are' : ' is') + ' viewing');
    box.textContent = parts.join(' · ');
    box.classList.toggle('typing', typing.length > 0);
    box.hidden = false;
  }
  document.addEventListener('input', function (e) {
    if (!e.target || e.target.id !== 'body') return;
    if (!typingSent) sendPresence(true);
    clearTimeout(typingTimer);
    typingTimer = setTimeout(function () { sendPresence(false); }, 5000);
  });

  // Desktop notifications for new tickets while the tab is in the background.
  // Opt-in per browser (Account page); the event carries only the number.
  function desktopNotify(ev) {
    if (!ev || ev.type !== 'ticket.created' || !document.hidden) return;
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    try { if (localStorage.getItem('fd-desktop-notify') !== '1') return; } catch (x) { return; }
    var n = new Notification('New ticket #' + ev.ticket, { body: 'Click to open it in flaredesk.', tag: 'fd-ticket-' + ev.ticket, icon: '/static/favicon.svg' });
    n.onclick = function () { window.focus(); window.location.href = '/tickets/' + ev.ticket; n.close(); };
  }
  var notifyBtn = document.querySelector('[data-desktop-notify]');
  if (notifyBtn) {
    var state = document.getElementById('desktop-notify-state');
    var syncNotify = function () {
      var on = false;
      try { on = localStorage.getItem('fd-desktop-notify') === '1' && Notification.permission === 'granted'; } catch (x) {}
      notifyBtn.textContent = on ? 'Turn off desktop notifications' : 'Turn on desktop notifications';
      if (state) state.textContent = !('Notification' in window) ? 'This browser does not support notifications.' : Notification.permission === 'denied' ? 'Notifications are blocked for this site in your browser settings.' : on ? 'On in this browser.' : 'Off in this browser.';
    };
    if (!('Notification' in window)) notifyBtn.disabled = true;
    syncNotify();
    notifyBtn.addEventListener('click', function () {
      var on = false;
      try { on = localStorage.getItem('fd-desktop-notify') === '1'; } catch (x) {}
      if (on) { try { localStorage.removeItem('fd-desktop-notify'); } catch (x) {} syncNotify(); return; }
      Notification.requestPermission().then(function (p) {
        if (p === 'granted') { try { localStorage.setItem('fd-desktop-notify', '1'); } catch (x) {} }
        syncNotify();
      });
    });
  }

  // Live updates: WebSocket to the workspace Durable Object; if that fails,
  // poll. Both end in a "live" event on <body> that htmx regions listen to.
  function connectLive() {
    if (!document.body.dataset.live) return;
    var dot = document.getElementById('live-status');
    var ticket = document.body.dataset.ticket;
    var timer = null;
    var failures = 0;
    function fire(ev) {
      if (ticket && ev && ev.ticket && String(ev.ticket) !== ticket) return;
      if (window.htmx) window.htmx.trigger(document.body, 'live');
    }
    function poll() {
      if (timer) return;
      if (dot) { dot.className = 'live-dot poll'; dot.title = 'Live updates: polling'; }
      timer = setInterval(function () { if (!document.hidden) fire(null); }, 20000);
    }
    function open() {
      var ws;
      try {
        ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/live');
      } catch (err) {
        return poll();
      }
      var ping = null;
      ws.onopen = function () {
        failures = 0;
        liveSocket = ws;
        sendPresence(false);
        if (timer) { clearInterval(timer); timer = null; }
        if (dot) { dot.className = 'live-dot on'; dot.title = 'Live updates: connected'; }
        ping = setInterval(function () { try { ws.send('ping'); } catch (x) {} }, 30000);
      };
      ws.onmessage = function (m) {
        if (m.data === 'pong') return;
        var ev;
        try { ev = JSON.parse(m.data); } catch (x) { return; }
        if (ev && ev.type === 'presence') renderPresence(ev);
        else { fire(ev); desktopNotify(ev); }
      };
      ws.onclose = function () {
        liveSocket = null;
        if (ping) clearInterval(ping);
        failures++;
        poll();
        // Back off to once a minute rather than giving up: after a laptop
        // wakes or the network returns, the tab gets its socket (and the
        // presence it carries) back instead of polling until reloaded.
        setTimeout(open, failures < 6 ? Math.min(30000, 1000 * Math.pow(2, failures)) : 60000);
      };
    }
    open();
  }
})();
