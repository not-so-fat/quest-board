// Tack shell (contract tack.shell.v1, scope tack.scope.v1):
// mobile navigation, leader-scope filter navigation, and
// one-shot answer forms. The menu button opens/closes the sky
// navigation on phone widths; Escape closes it and returns focus
// to the trigger. Resizing to desktop width clears the phone-open
// state so the nav shows in its desktop column again. Answer
// forms submit once per answer value, under a stable idempotency
// key: a confirmed write stays disabled (retry never replays
// it); a definitive refusal (the server answered with a
// structured {ok:false, definitive:true} that the write did not
// happen) re-enables an explicit retry reusing the same key; an
// ambiguous failure (no response, an unparsable body, a
// structured {ok:false, definitive:false}, or any error body
// without an explicit definitive:true verdict — the write may
// already have committed) never replays the answer: the control
// becomes a read-only "Check status" reload so the owner sees
// the server's readback first.
(function () {
  var shell = document.querySelector('.tack-shell');
  if (!shell) return;
  var menuBtn = document.getElementById('tack-menu');
  var nav = document.getElementById('tack-nav');
  function setNavOpen(open, returnFocus) {
    shell.classList.toggle('nav-open', open);
    if (menuBtn) menuBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (!open && returnFocus && menuBtn) menuBtn.focus({ preventScroll: true });
  }
  if (menuBtn && nav) {
    menuBtn.addEventListener('click', function () {
      setNavOpen(menuBtn.getAttribute('aria-expanded') !== 'true', false);
    });
    nav.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') setNavOpen(false, true);
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && shell.classList.contains('nav-open')
        && !e.target.closest('input,select,textarea')) {
        setNavOpen(false, true);
      }
    });
    var desktop = matchMedia('(min-width: 761px)');
    var onDesktop = function (e) { if (e.matches) setNavOpen(false, false); };
    if (typeof desktop.addEventListener === 'function') desktop.addEventListener('change', onDesktop);
    else if (typeof desktop.addListener === 'function') desktop.addListener(onDesktop);
  }
  // tack.scope.v1: the leader filter (Board -> All leaders ->
  // select one -> return to All) navigates server-side, preserving
  // every other query filter and the hash selection, so returning
  // to a project keeps its context. Selections key by
  // leader+object (data-quest-key="leader::questId") so two
  // leaders sharing a bare quest ID never collide.
  var leaderSelect = document.getElementById('tack-leader');
  if (leaderSelect) {
    leaderSelect.addEventListener('change', function () {
      var url = new URL(location.href);
      url.searchParams.set('leader', leaderSelect.value);
      location.assign(url.toString());
    });
  }
  // tack.scope.v1: scope/nav links are server-rendered with every
  // query filter preserved, but the #quest= selection is a
  // fragment the server never sees. Re-apply the live hash (and
  // any filter added to this URL since render) to every
  // .tack-scope-link on load and on every hashchange, so leader
  // links, the Board link, the Journal link and the retry link
  // all carry the current selection back across navigation.
  var scopeLinkBases = new Map();
  document.querySelectorAll('a.tack-scope-link').forEach(function (a) {
    scopeLinkBases.set(a, a.getAttribute('href') || '');
  });
  function syncScopeLinks() {
    scopeLinkBases.forEach(function (base, a) {
      try {
        var url = new URL(base, location.href);
        new URLSearchParams(location.search).forEach(function (v, k) {
          if (k === 'leader' || k === 'scope') return;
          if (!url.searchParams.has(k)) url.searchParams.set(k, v);
        });
        // The Journal serves ONE leader, but from All leaders its
        // link carries leader=all and the selected project only
        // in the #quest=<leader>::<id> fragment, which never
        // reaches the server. Transfer a scoped selection into
        // the Journal link's query (?quest=...) so the server
        // routes the selected leader's journal instead of the
        // primary leader's.
        if (url.pathname === '/journal' && location.hash) {
          try {
            var questKey = new URLSearchParams(decodeURIComponent(location.hash.replace(/^#/, ''))).get('quest');
            if (questKey && questKey.includes('::')) url.searchParams.set('quest', questKey);
          } catch (e) { /* keep the server-rendered href */ }
        }
        if (location.hash) url.hash = location.hash;
        a.href = url.toString();
      } catch (e) { /* keep the server-rendered href */ }
    });
  }
  if (scopeLinkBases.size) {
    syncScopeLinks();
    window.addEventListener('hashchange', syncScopeLinks);
  }
  function applyHashSelection() {
    var raw = location.hash.replace(/^#/, '');
    if (!raw) return;
    var key = null;
    try { key = new URLSearchParams(decodeURIComponent(raw)).get('quest'); } catch (e) { return; }
    if (!key) return;
    var selector = '[data-quest-key="' + key.replace(/(["\\])/g, '\\$1') + '"]';
    document.querySelectorAll('.tack-selected').forEach(function (el) {
      el.classList.remove('tack-selected');
      el.removeAttribute('aria-current');
    });
    document.querySelectorAll(selector).forEach(function (el) {
      el.classList.add('tack-selected');
      el.setAttribute('aria-current', 'true');
    });
    syncScopeLinks();
  }
  if (document.querySelector('[data-quest-key]')) {
    window.addEventListener('hashchange', applyHashSelection);
    applyHashSelection();
    document.querySelectorAll('[data-quest-key]').forEach(function (el) {
      el.addEventListener('click', function () {
        var key = el.getAttribute('data-quest-key');
        if (key) history.replaceState(null, '', '#quest=' + encodeURIComponent(key));
        applyHashSelection();
      });
    });
  }
  function newIdempotencyKey() {
    if (window.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    return 'answer-' + Date.now() + '-' + Math.random().toString(16).slice(2);
  }
  document.querySelectorAll('.tack-answer-form').forEach(function (form) {
    var pending = null; // { value, key } for the in-flight/retried value
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      // Unconfirmed: never replay. Recovery is the read-only
      // reload readback ("Check status"), not another POST.
      if (form.dataset.tackUnconfirmed === 'true') return;
      var input = form.querySelector('input[name="answer"]');
      var button = form.querySelector('button[type="submit"]');
      var status = form.querySelector('.tack-answer-status');
      var value = input && input.value.trim();
      if (!value) { if (status) status.textContent = 'Write an answer first'; return; }
      // One key per distinct answer value: an explicit retry of
      // the same text reuses it (the board server forwards it to
      // the action command in the envelope, header or payload;
      // dedupe on it is the downstream service's contract), and
      // editing the text is a new intent, new key.
      if (!pending || pending.value !== value) {
        pending = { value: value, key: newIdempotencyKey() };
      }
      if (button) button.disabled = true;
      if (status) status.textContent = 'Sending…';
      fetch('/actions/answer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': pending.key },
        body: JSON.stringify({
          leader: form.dataset.leader || '',
          goal_id: form.dataset.goal || '', quest_id: form.dataset.quest || '',
          objective_id: form.dataset.objective || '', answer: value,
          idempotency_key: pending.key,
        }),
      }).then(function (r) {
        return r.json().then(function (data) {
          if (r.ok && data && data.ok !== false) {
            // Confirmed sent once: the control stays disabled so
            // a retry can never replay this write.
            if (status) status.textContent = 'Sent';
            if (button) button.textContent = 'Sent';
          } else if (!data || typeof data !== 'object' || data.definitive !== true) {
            // Not an explicit definitive verdict: either the
            // server says the outcome is unknown
            // (definitive:false), or the error body carries no
            // verdict at all (a 502 JSON error, a 200 {ok:false},
            // ...). An absent verdict does not establish that no
            // write occurred — the write may have committed.
            // Same no-replay handling as a lost response.
            unconfirmed();
          } else {
            // Definitive refusal: the server answered in structured
            // JSON that the write did not happen, so an explicit
            // retry is safe — same key.
            if (status) status.textContent = 'Failed — not sent. Retry when ready';
            if (button) { button.disabled = false; button.textContent = 'Retry answer'; }
          }
          return null;
        }, function () {
          // Unparsable body: the outcome is unknown — the write
          // may have committed. Treat it as ambiguous below.
          unconfirmed();
        });
      }).catch(function () {
        // No response at all: ambiguous for the same reason.
        unconfirmed();
      });
      function unconfirmed() {
        form.dataset.tackUnconfirmed = 'true';
        if (status) {
          status.textContent = "Couldn't confirm whether that answer was sent — check status before answering again";
        }
        if (input) input.disabled = true;
        if (button) {
          button.disabled = false;
          button.type = 'button';
          button.textContent = 'Check status';
          button.addEventListener('click', function () { location.reload(); });
        }
      }
    });
  });
})();
