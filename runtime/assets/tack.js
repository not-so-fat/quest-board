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
      // tack.goal.v1: a scoped goal/quest selection belongs to its
      // own leader. Switching the filter to a different single
      // leader drops that selection (the goal page then shows the
      // chooser) instead of silently resolving another leader's
      // goal under the new filter.
      var goalParam = url.searchParams.get('goal') || '';
      var goalLeader = goalParam.indexOf('::') > 0 ? goalParam.slice(0, goalParam.indexOf('::')) : '';
      if (goalLeader && leaderSelect.value !== 'all' && leaderSelect.value !== goalLeader) {
        url.searchParams.delete('goal');
        url.searchParams.delete('quest');
      }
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
      // tack.board.v1: opening a quest focuses its parent goal —
      // the goal card holding the selected quest is marked
      // tack-goal-focused so the quest reads in goal context.
      var card = el.closest ? el.closest('[data-goal-key]') : null;
      if (card && card.classList.contains('tack-goal-card')) {
        document.querySelectorAll('.tack-goal-focused').forEach(function (c) { c.classList.remove('tack-goal-focused'); });
        card.classList.add('tack-goal-focused');
      }
    });
    syncScopeLinks();
  }
  // Returning from the Journal with ?goal=<leader>::<goalId> (the
  // Board back-link keeps the focused goal in step) focuses that
  // goal card even before any #quest selection applies.
  function applyGoalFocus() {
    var goal = null;
    try { goal = new URLSearchParams(location.search).get('goal'); } catch (e) { return; }
    if (!goal) return;
    var card = document.querySelector('[data-goal-key="' + goal.replace(/(["\\])/g, '\\$1') + '"]');
    if (!card) card = document.querySelector('[data-goal="' + goal.replace(/(["\\])/g, '\\$1') + '"]');
    if (!card) return;
    document.querySelectorAll('.tack-goal-focused').forEach(function (c) { c.classList.remove('tack-goal-focused'); });
    card.classList.add('tack-goal-focused');
  }
  if (document.querySelector('[data-quest-key]')) {
    window.addEventListener('hashchange', applyHashSelection);
    applyHashSelection();
    applyGoalFocus();
    document.querySelectorAll('[data-quest-key]').forEach(function (el) {
      el.addEventListener('click', function () {
        var key = el.getAttribute('data-quest-key');
        if (key) history.replaceState(null, '', '#quest=' + encodeURIComponent(key));
        applyHashSelection();
      });
    });
  }
  applyGoalFocus();
  // tack.goal.v1: opening a goal at a requested quest scrolls only
  // to that quest section (the server marks exactly one section
  // with data-focus-quest); with no requested quest nothing scrolls.
  var focusQuest = document.querySelector('[data-focus-quest]');
  if (focusQuest && typeof focusQuest.scrollIntoView === 'function') {
    focusQuest.scrollIntoView({ block: 'start' });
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
          ask: form.dataset.ask || '', ask_at: form.dataset.askAt || '', ask_version: form.dataset.askVersion || '',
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
  // tack.board.v1 new work is goal-first: the form cannot send
  // until a goal is chosen (Misc is an explicit choice, retained
  // as place:"misc" with quest:"misc"), then posts through the
  // same action proxy as answers with the same outcome rules —
  // a confirmed create stays disabled, a definitive refusal
  // retries explicitly under the same idempotency key, and an
  // ambiguous failure never replays the create.
  document.querySelectorAll('.tack-new-task-form').forEach(function (form) {
    var pending = null; // { intent, key } for the in-flight/retried create
    // Goal-first: a scoped goal value (<leader>::<goal>) already
    // identifies its leader, so keep the trailing Leader selector
    // (only needed to place an explicit Misc task) in step with
    // the chosen goal — it can never disagree with it.
    var goalSelect0 = form.querySelector('select[name="goal"]');
    var leaderField0 = form.querySelector('[name="leader"]');
    if (goalSelect0 && leaderField0) {
      goalSelect0.addEventListener('change', function () {
        var v = goalSelect0.value, sep = v.indexOf('::');
        if (sep > 0) leaderField0.value = v.slice(0, sep);
      });
    }
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (form.dataset.tackUnconfirmed === 'true') return;
      var goalSelect = form.querySelector('select[name="goal"]');
      var leaderField = form.querySelector('[name="leader"]');
      var titleInput = form.querySelector('input[name="title"]');
      var button = form.querySelector('button[type="submit"]');
      var status = form.querySelector('.tack-new-task-status');
      var goalValue = goalSelect ? goalSelect.value : '';
      var title = titleInput ? titleInput.value.trim() : '';
      if (!goalValue) {
        if (status) status.textContent = 'Choose a goal — or Misc — first';
        if (goalSelect) goalSelect.focus();
        return;
      }
      if (!title) { if (status) status.textContent = 'Write a task title first'; return; }
      var leader = leaderField ? leaderField.value : '';
      var goalId = '';
      var place = 'goal';
      var quest = '';
      if (goalValue === 'misc') {
        place = 'misc';
        quest = 'misc';
      } else {
        var sep = goalValue.indexOf('::');
        if (sep > 0) { leader = goalValue.slice(0, sep); goalId = goalValue.slice(sep + 2); }
        else goalId = goalValue;
      }
      var intent = leader + '|' + place + '|' + goalId + '|' + title;
      if (!pending || pending.intent !== intent) {
        pending = { intent: intent, key: newIdempotencyKey() };
      }
      if (button) button.disabled = true;
      if (status) status.textContent = 'Creating…';
      fetch('/actions/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': pending.key },
        body: JSON.stringify({
          leader: leader, goal_id: goalId, quest: quest, place: place,
          title: title, idempotency_key: pending.key,
        }),
      }).then(function (r) {
        return r.json().then(function (data) {
          if (r.ok && data && data.ok !== false) {
            if (status) status.textContent = 'Created';
            if (button) button.textContent = 'Created';
          } else if (!data || typeof data !== 'object' || data.definitive !== true) {
            unconfirmed();
          } else {
            if (status) status.textContent = 'Failed — not created. Retry when ready';
            if (button) { button.disabled = false; button.textContent = 'Retry task'; }
          }
          return null;
        }, function () { unconfirmed(); });
      }).catch(function () { unconfirmed(); });
      function unconfirmed() {
        form.dataset.tackUnconfirmed = 'true';
        if (status) {
          status.textContent = "Couldn't confirm whether that task was created — check status before creating it again";
        }
        if (titleInput) titleInput.disabled = true;
        if (goalSelect) goalSelect.disabled = true;
        if (button) {
          button.disabled = false;
          button.type = 'button';
          button.textContent = 'Check status';
          button.addEventListener('click', function () { location.reload(); });
        }
      }
    });
  });
  // tack.goal.v1: New objective in context. Each quest section on
  // the goal page carries a closed form scoped to that quest
  // (data-leader/goal/quest from the server render); submitting
  // posts through the same scoped Quest write as Board new work
  // (/actions/create, place "quest") under the same outcome rules:
  // a confirmed create reloads the goal page (focus preserved by
  // the URL, so the new row reads back in its quest), a definitive
  // refusal keeps the title for an explicit retry under the same
  // idempotency key, and an ambiguous failure locks the form into
  // a read-only Check status reload instead of replaying the write.
  document.querySelectorAll('.tack-new-objective-form').forEach(function (form) {
    var pending = null; // { intent, key } for the in-flight/retried create
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (form.dataset.tackUnconfirmed === 'true') return;
      var titleInput = form.querySelector('input[name="title"]');
      var button = form.querySelector('button[type="submit"]');
      var status = form.querySelector('.tack-new-objective-status');
      var title = titleInput ? titleInput.value.trim() : '';
      if (!title) { if (status) status.textContent = 'Write an objective title first'; return; }
      var intent = [form.dataset.leader || '', form.dataset.goal || '', form.dataset.quest || '', title].join('|');
      if (!pending || pending.intent !== intent) {
        pending = { intent: intent, key: newIdempotencyKey() };
      }
      if (button) button.disabled = true;
      if (status) status.textContent = 'Creating…';
      fetch('/actions/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': pending.key },
        body: JSON.stringify({
          leader: form.dataset.leader || '',
          goal_id: form.dataset.goal || '',
          quest: form.dataset.quest || '',
          place: 'quest',
          title: title, idempotency_key: pending.key,
        }),
      }).then(function (r) {
        return r.json().then(function (data) {
          if (r.ok && data && data.ok !== false) {
            if (status) status.textContent = 'Created';
            location.reload();
          } else if (!data || typeof data !== 'object' || data.definitive !== true) {
            unconfirmed();
          } else {
            if (status) status.textContent = 'Failed — not created: ' + (data.error || 'refused') + '. Retry when ready';
            if (button) { button.disabled = false; button.textContent = 'Retry objective'; }
          }
          return null;
        }, function () { unconfirmed(); });
      }).catch(function () { unconfirmed(); });
      function unconfirmed() {
        form.dataset.tackUnconfirmed = 'true';
        if (status) {
          status.textContent = "Couldn't confirm whether that objective was created — check status before creating it again";
        }
        if (titleInput) titleInput.disabled = true;
        if (button) {
          button.disabled = false;
          button.type = 'button';
          button.textContent = 'Check status';
          button.addEventListener('click', function () { location.reload(); });
        }
      }
    });
  });
  // tack.routine.v1: the Routines composer. Describe the work,
  // preview the interpreted trigger/steps/first firing (the
  // preview endpoint writes nothing), then save. Fields stay
  // editable after a preview: any edit marks the preview stale
  // and disables Save until the new wording is previewed. A
  // definitive refusal keeps the whole draft in the fields for
  // an explicit retry under the same idempotency key; an
  // ambiguous outcome locks the form into a read-only Check
  // status reload so a committed save is never replayed blind.
  var routineForm = document.getElementById('tack-routine-form');
  if (routineForm) {
    var previewBtn = document.getElementById('tack-routine-preview-btn');
    var saveBtn = document.getElementById('tack-routine-save');
    var routineStatus = document.getElementById('tack-routine-status');
    var previewPanel = document.getElementById('tack-routine-preview');
    var previewedHash = null;
    var pendingSave = null; // { hash, key }
    function field(name) { return routineForm.querySelector('[name="' + name + '"]'); }
    function slugify(text) {
      return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/g, '');
    }
    function collectDraft() {
      var kind = routineForm.querySelector('[name="trigger_kind"]:checked');
      var enabledEl = field('enabled');
      return {
        leader: field('leader') ? field('leader').value : '',
        title: field('title') ? field('title').value.trim() : '',
        id: field('id') ? field('id').value.trim() : '',
        trigger_kind: kind ? kind.value : 'schedule',
        frequency: field('frequency') ? field('frequency').value : 'daily',
        time: field('time') ? field('time').value : '',
        weekday: field('weekday') ? field('weekday').value : 'mon',
        cron: field('cron') ? field('cron').value.trim() : '',
        timezone: field('timezone') ? field('timezone').value : 'America/Los_Angeles',
        event_description: field('event_description') ? field('event_description').value.trim() : '',
        instructions: field('instructions') ? field('instructions').value.trim() : '',
        files_under: field('files_under') ? field('files_under').value.trim() : 'misc',
        enabled: enabledEl ? enabledEl.checked : true,
      };
    }
    function draftHash(draft) { return JSON.stringify(draft); }
    function setStatus(text) { if (routineStatus) routineStatus.textContent = text; }
    function syncTriggerFields() {
      var kind = routineForm.querySelector('[name="trigger_kind"]:checked');
      var kindValue = kind ? kind.value : 'schedule';
      routineForm.querySelectorAll('[data-trigger-field]').forEach(function (el) {
        el.hidden = el.getAttribute('data-trigger-field') !== kindValue;
      });
      var frequency = field('frequency') ? field('frequency').value : 'daily';
      routineForm.querySelectorAll('[data-freq-field]').forEach(function (el) {
        el.hidden = el.getAttribute('data-freq-field').split(' ').indexOf(frequency) < 0;
      });
      var enabledEl = field('enabled');
      if (enabledEl && enabledEl.parentElement) {
        enabledEl.parentElement.hidden = kindValue !== 'schedule';
      }
    }
    function markStale() {
      if (previewedHash && draftHash(collectDraft()) !== previewedHash) {
        if (saveBtn) saveBtn.disabled = true;
        if (previewPanel && !previewPanel.hidden) {
          previewPanel.classList.add('tack-routine-preview-stale');
          var note = previewPanel.querySelector('.tack-routine-preview-note');
          if (note) note.textContent = 'Edited since preview — preview again to save these exact words.';
        }
      }
    }
    routineForm.addEventListener('input', function () { markStale(); syncTriggerFields(); });
    routineForm.addEventListener('change', function () { markStale(); syncTriggerFields(); });
    var idInput = field('id');
    var titleInput = field('title');
    if (titleInput && idInput) {
      titleInput.addEventListener('input', function () {
        if (idInput.dataset.touched !== 'true') idInput.value = slugify(titleInput.value);
      });
      idInput.addEventListener('input', function () { idInput.dataset.touched = 'true'; });
    }
    function renderPreview(preview) {
      if (!previewPanel) return;
      previewPanel.hidden = false;
      previewPanel.classList.remove('tack-routine-preview-stale');
      while (previewPanel.firstChild) previewPanel.removeChild(previewPanel.firstChild);
      var heading = document.createElement('p');
      heading.className = 'tack-routine-preview-title';
      heading.textContent = 'Preview — nothing is saved yet';
      previewPanel.appendChild(heading);
      var trigger = document.createElement('p');
      trigger.innerHTML = '<strong>Trigger:</strong> ';
      trigger.appendChild(document.createTextNode(preview.triggerLabel || ''));
      previewPanel.appendChild(trigger);
      var stepsLabel = document.createElement('p');
      stepsLabel.innerHTML = '<strong>Steps:</strong>';
      previewPanel.appendChild(stepsLabel);
      var steps = document.createElement('ol');
      (preview.steps || []).forEach(function (step) {
        var li = document.createElement('li');
        li.textContent = step;
        steps.appendChild(li);
      });
      previewPanel.appendChild(steps);
      var firing = document.createElement('p');
      var firingInfo = preview.firstFiring || {};
      // A routine saved off has no automatic firing until resumed;
      // do not head that line "First firing:".
      firing.innerHTML = '<strong>' + (firingInfo.kind === 'paused' ? 'Firing: ' : 'First firing:') + '</strong> ';
      firing.appendChild(document.createTextNode(firingInfo.label || ''));
      previewPanel.appendChild(firing);
      var files = document.createElement('p');
      files.innerHTML = '<strong>Files under:</strong> ';
      files.appendChild(document.createTextNode(preview.filesUnder || 'misc'));
      previewPanel.appendChild(files);
      var note = document.createElement('p');
      note.className = 'tack-routine-preview-note';
      note.textContent = 'Check the wording — edit any field and preview again.';
      previewPanel.appendChild(note);
    }
    function runPreview() {
      var draft = collectDraft();
      if (previewBtn) previewBtn.disabled = true;
      setStatus('Previewing…');
      return fetch('/routines/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(draft),
      }).then(function (r) {
        return r.json().then(function (data) {
          if (previewBtn) previewBtn.disabled = false;
          if (r.ok && data && data.ok && data.preview) {
            renderPreview(data.preview);
            previewedHash = draftHash(draft);
            if (saveBtn) saveBtn.disabled = false;
            setStatus('');
          } else if (data && data.definitive === true && Array.isArray(data.errors)) {
            setStatus('Not ready: ' + data.errors.map(function (e) { return e.field + ' — ' + e.message; }).join('; '));
          } else {
            setStatus("Couldn't preview — fix the draft and preview again");
          }
          return null;
        }, function () {
          if (previewBtn) previewBtn.disabled = false;
          setStatus("Couldn't preview — fix the draft and preview again");
          return null;
        });
      }).catch(function () {
        if (previewBtn) previewBtn.disabled = false;
        setStatus("Couldn't preview — fix the draft and preview again");
        return null;
      });
    }
    if (previewBtn) previewBtn.addEventListener('click', runPreview);
    function unconfirmedSave() {
      routineForm.dataset.tackUnconfirmed = 'true';
      setStatus("Couldn't confirm whether that routine was saved — check status before saving again");
      routineForm.querySelectorAll('input,select,textarea').forEach(function (el) { el.disabled = true; });
      if (previewBtn) previewBtn.disabled = true;
      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.type = 'button';
        saveBtn.textContent = 'Check status';
        saveBtn.addEventListener('click', function () { location.reload(); });
      }
    }
    routineForm.addEventListener('submit', function (e) {
      e.preventDefault();
      if (routineForm.dataset.tackUnconfirmed === 'true') return;
      var draft = collectDraft();
      var hash = draftHash(draft);
      if (!previewedHash || previewedHash !== hash) {
        setStatus('Preview this draft first — then save the exact words you previewed');
        return;
      }
      if (!pendingSave || pendingSave.hash !== hash) {
        pendingSave = { hash: hash, key: newIdempotencyKey() };
      }
      if (saveBtn) saveBtn.disabled = true;
      setStatus('Saving…');
      fetch('/routines', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': pendingSave.key },
        body: JSON.stringify(Object.assign({}, draft, { idempotency_key: pendingSave.key })),
      }).then(function (r) {
        return r.json().then(function (data) {
          if (r.ok && data && data.ok) {
            setStatus('Saved');
            location.reload();
          } else if (data && typeof data === 'object' && data.definitive === true) {
            // Definitive refusal: nothing was saved, so the
            // draft (still in the fields, untouched) retries
            // explicitly under the same idempotency key.
            setStatus('Failed — not saved: ' + (data.error || 'refused') + '. Your draft is kept — fix it and save again.');
            if (saveBtn) saveBtn.disabled = false;
          } else {
            unconfirmedSave();
          }
          return null;
        }, function () { unconfirmedSave(); });
      }).catch(function () { unconfirmedSave(); });
    });
    // Opt-in procedures: loading one only fills the editable
    // draft (and opens the composer); nothing is saved or run
    // until the owner previews and saves it.
    var procedures = {
      dealer: {
        title: 'Dealer queue watch', trigger_kind: 'event',
        event_description: 'a Dealer pass lands',
        instructions: 'Work the Dealer queue in order. Record the result on its objective.',
        files_under: 'misc',
      },
      'morning-check': {
        title: 'Morning check', trigger_kind: 'schedule', frequency: 'daily',
        time: '06:00', timezone: 'America/Los_Angeles',
        instructions: 'Run the morning check. Report what changed.',
        files_under: 'misc',
      },
    };
    document.querySelectorAll('[data-procedure]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var spec = procedures[btn.getAttribute('data-procedure')];
        if (!spec) return;
        Object.keys(spec).forEach(function (name) {
          if (name === 'trigger_kind') {
            var radio = routineForm.querySelector('[name="trigger_kind"][value="' + spec[name] + '"]');
            if (radio) { radio.checked = true; radio.dispatchEvent(new Event('change', { bubbles: true })); }
            return;
          }
          var el = field(name);
          if (el) {
            el.value = spec[name];
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
        });
        if (idInput) { delete idInput.dataset.touched; idInput.value = slugify(spec.title || ''); }
        var composer = document.getElementById('tack-routine-composer');
        if (composer) composer.open = true;
        syncTriggerFields();
        markStale();
        setStatus('Procedure loaded — preview it, then save when it reads right. Nothing is saved yet.');
        if (titleInput) titleInput.focus();
      });
    });
    syncTriggerFields();
  }
  // tack.routine.v1 row actions: pause, resume, run once. One
  // idempotency key per button intent: a double-click or an
  // explicit retry after a definitive refusal reuses it (the
  // quest service replays the first firing instead of firing
  // again); an ambiguous outcome locks the button into a
  // read-only Check status reload instead of a blind replay.
  document.querySelectorAll('.tack-routine-action').forEach(function (btn) {
    btn.addEventListener('click', function () {
      if (btn.dataset.tackUnconfirmed === 'true') { location.reload(); return; }
      var status = null;
      var td = btn.closest('td');
      if (td) status = td.querySelector('.tack-routine-action-status');
      if (!btn.dataset.idemKey) btn.dataset.idemKey = newIdempotencyKey();
      var version = btn.getAttribute('data-version');
      btn.disabled = true;
      if (status) status.textContent = 'Working…';
      fetch('/routines/' + encodeURIComponent(btn.getAttribute('data-routine-id') || '') + '/' + btn.getAttribute('data-routine-action'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': btn.dataset.idemKey },
        body: JSON.stringify({
          leader: btn.getAttribute('data-leader') || '',
          version: version ? Number(version) : undefined,
          idempotency_key: btn.dataset.idemKey,
        }),
      }).then(function (r) {
        return r.json().then(function (data) {
          if (r.ok && data && data.ok) {
            if (status) status.textContent = 'Done';
            location.reload();
          } else if (data && typeof data === 'object' && data.definitive === true) {
            if (status) status.textContent = 'Failed — ' + (data.error || 'refused');
            btn.disabled = false;
          } else {
            unconfirmedAction(btn, status);
          }
          return null;
        }, function () { unconfirmedAction(btn, status); });
      }).catch(function () { unconfirmedAction(btn, status); });
    });
    function unconfirmedAction(button, status) {
      button.dataset.tackUnconfirmed = 'true';
      if (status) status.textContent = "Couldn't confirm — check status before trying again";
      button.disabled = false;
      button.textContent = 'Check status';
    }
  });
  // tack.review.v1: resolve an ask in place — answer, change or
  // defer — with the same answer protection as the Board form:
  // a confirmed decision shows its receipt and reloads (never
  // replays), a definitive refusal keeps the form actionable for
  // an explicit retry under the same idempotency key, and an
  // ambiguous outcome locks into a read-only Check status reload.
  // The form pins the ask it was rendered for (data-ask wording plus
  // data-ask-at, the recorded instant that ask instance was raised,
  // plus data-ask-version, the objective version at render time —
  // the value that changes for every ask instance, even when a
  // re-ask lands in the same wall-clock second as the old stamp);
  // the server refuses a stale decision without writing — including
  // a new ask that repeats the old wording.
  document.querySelectorAll('.tack-review-answer-form').forEach(function (form) {
    var pending = null; // { intent, key } for the in-flight/retried value
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (form.dataset.tackUnconfirmed === 'true') return;
      var input = form.querySelector('input[name="answer"]');
      var buttons = Array.prototype.slice.call(form.querySelectorAll('button[type="submit"]'));
      var status = form.querySelector('.tack-review-answer-status');
      var submitter = e.submitter;
      var mode = submitter && submitter.getAttribute('name') === 'mode'
        ? submitter.getAttribute('value') : 'answer';
      if (['answer', 'change', 'defer'].indexOf(mode) < 0) mode = 'answer';
      var value = input ? input.value.trim() : '';
      if (!value && mode !== 'defer') {
        if (status) status.textContent = mode === 'change' ? 'Write the changed ask first' : 'Write an answer first';
        return;
      }
      var intent = mode + '|' + value;
      if (!pending || pending.intent !== intent) {
        pending = { intent: intent, key: newIdempotencyKey() };
      }
      buttons.forEach(function (b) { b.disabled = true; });
      if (status) status.textContent = 'Sending…';
      fetch('/review/answer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': pending.key },
        body: JSON.stringify({
          leader: form.dataset.leader || '',
          objective_id: form.dataset.objective || '',
          mode: mode, answer: value,
          ask: form.dataset.ask || '', ask_at: form.dataset.askAt || '', ask_version: form.dataset.askVersion || '',
          idempotency_key: pending.key,
        }),
      }).then(function (r) {
        return r.json().then(function (data) {
          if (r.ok && data && data.ok !== false) {
            // Receipt only after confirmation; the reload is the
            // server readback (the ask leaves Needs you, counts
            // update). The form stays disabled meanwhile.
            if (status) {
              status.textContent = mode === 'defer' ? 'Deferred'
                : mode === 'change' ? 'Ask changed' : 'Sent — answer recorded';
            }
            setTimeout(function () { location.reload(); }, 700);
          } else if (!data || typeof data !== 'object' || data.definitive !== true) {
            unconfirmed(buttons, input, status);
          } else {
            // Definitive refusal (upstream refusal or stale ask):
            // nothing was written, so an explicit retry under the
            // same key is safe and the text stays in the field.
            if (status) status.textContent = 'Failed — not sent: ' + (data.error || 'refused') + '. Retry when ready';
            buttons.forEach(function (b) { b.disabled = false; });
          }
          return null;
        }, function () { unconfirmed(buttons, input, status); });
      }).catch(function () { unconfirmed(buttons, input, status); });
    });
    function unconfirmed(buttons, input, status) {
      form.dataset.tackUnconfirmed = 'true';
      if (status) {
        status.textContent = "Couldn't confirm whether that decision was sent — check status before deciding again";
      }
      if (input) input.disabled = true;
      buttons.forEach(function (b, i) {
        if (i === 0) {
          b.disabled = false;
          b.type = 'button';
          b.textContent = 'Check status';
          b.addEventListener('click', function () { location.reload(); });
        } else {
          b.disabled = true;
        }
      });
    }
  });
  // tack.tools.v1 row actions: disconnect and reconnect one tool.
  // One idempotency key per button intent: a double-click or an
  // explicit retry after a definitive refusal reuses it (the
  // quest service replays the first write instead of writing
  // again); an ambiguous outcome locks the button into a
  // read-only Check status reload instead of a blind replay. A
  // confirmed write reloads so the server's readback — the
  // refreshed readiness table — is the recovered state.
  document.querySelectorAll('.tack-tool-action').forEach(function (btn) {
    btn.addEventListener('click', function () {
      if (btn.dataset.tackUnconfirmed === 'true') { location.reload(); return; }
      var status = null;
      var td = btn.closest('td');
      if (td) status = td.querySelector('.tack-tool-action-status');
      if (!btn.dataset.idemKey) btn.dataset.idemKey = newIdempotencyKey();
      btn.disabled = true;
      if (status) status.textContent = 'Working…';
      fetch('/tools/' + encodeURIComponent(btn.getAttribute('data-tool-id') || '') + '/' + btn.getAttribute('data-tool-action'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': btn.dataset.idemKey },
        body: JSON.stringify({
          leader: btn.getAttribute('data-leader') || '',
          idempotency_key: btn.dataset.idemKey,
        }),
      }).then(function (r) {
        return r.json().then(function (data) {
          if (r.ok && data && data.ok) {
            if (status) status.textContent = 'Done';
            location.reload();
          } else if (data && typeof data === 'object' && data.definitive === true) {
            // Definitive refusal: nothing was written, so an
            // explicit retry under the same key is safe.
            if (status) status.textContent = 'Failed — ' + (data.error || 'refused');
            btn.disabled = false;
          } else {
            unconfirmedTool(btn, status);
          }
          return null;
        }, function () { unconfirmedTool(btn, status); });
      }).catch(function () { unconfirmedTool(btn, status); });
    });
    function unconfirmedTool(button, status) {
      button.dataset.tackUnconfirmed = 'true';
      if (status) status.textContent = "Couldn't confirm — check status before trying again";
      button.disabled = false;
      button.textContent = 'Check status';
    }
  });
  // tack.knowledge.v1: upload a local source. The picked file
  // never leaves this machine: only its name and size register
  // under the chosen objective through the board's audited ingest
  // route. One idempotency key per intent (leader | objective |
  // file name | size): a definitive refusal (the server answered
  // that nothing was written) keeps the intent for an explicit
  // retry under the same key; an ambiguous outcome locks the form
  // into a read-only Check status reload instead of replaying the
  // ingest; a confirmed upload reloads so the server's readback —
  // the refreshed Sources list — is the recovered state.
  document.querySelectorAll('.tack-knowledge-upload-form').forEach(function (form) {
    var pending = null; // { intent, key } for the in-flight/retried upload
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (form.dataset.tackUnconfirmed === 'true') return;
      var fileInput = form.querySelector('input[name="file"]');
      var objectiveSelect = form.querySelector('select[name="objective"]');
      var button = form.querySelector('button[type="submit"]');
      var status = form.querySelector('.tack-knowledge-upload-status');
      var file = fileInput && fileInput.files && fileInput.files[0] ? fileInput.files[0] : null;
      var objectiveId = objectiveSelect ? objectiveSelect.value : '';
      if (!file) {
        if (status) status.textContent = 'Choose a local file first';
        if (fileInput) fileInput.focus();
        return;
      }
      if (!objectiveId) {
        if (status) status.textContent = 'Choose the objective this source belongs to first';
        if (objectiveSelect) objectiveSelect.focus();
        return;
      }
      var intent = [form.dataset.leader || '', objectiveId, file.name, String(file.size)].join('|');
      if (!pending || pending.intent !== intent) {
        pending = { intent: intent, key: newIdempotencyKey() };
      }
      if (button) button.disabled = true;
      if (status) status.textContent = 'Uploading…';
      fetch('/knowledge/ingest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': pending.key },
        body: JSON.stringify({
          leader: form.dataset.leader || '',
          objective_id: objectiveId,
          filename: file.name,
          size: file.size,
          idempotency_key: pending.key,
        }),
      }).then(function (r) {
        return r.json().then(function (data) {
          if (r.ok && data && data.ok) {
            if (status) status.textContent = 'Added';
            location.reload();
          } else if (data && typeof data === 'object' && data.definitive === true) {
            // Definitive refusal: nothing was registered, so the
            // same intent retries explicitly under the same key.
            if (status) status.textContent = 'Failed — not uploaded: ' + (data.error || 'refused') + '. Retry when ready';
            if (button) { button.disabled = false; button.textContent = 'Retry upload'; }
          } else {
            unconfirmedUpload();
          }
          return null;
        }, function () { unconfirmedUpload(); });
      }).catch(function () { unconfirmedUpload(); });
      function unconfirmedUpload() {
        form.dataset.tackUnconfirmed = 'true';
        if (status) {
          status.textContent = "Couldn't confirm whether that source was registered — check status before uploading again";
        }
        if (fileInput) fileInput.disabled = true;
        if (objectiveSelect) objectiveSelect.disabled = true;
        if (button) {
          button.disabled = false;
          button.type = 'button';
          button.textContent = 'Check status';
          button.addEventListener('click', function () { location.reload(); });
        }
      }
    });
  });
  // tack.skills.v1: local skill import. Paste a skill from your
  // agent, preview it (the preview endpoint writes nothing), then
  // import the exact previewed words as a proposed version. Edits
  // after a preview mark it stale and disable Import until the new
  // wording is previewed. A definitive refusal keeps the draft in
  // the fields for an explicit retry under the same idempotency
  // key; an ambiguous outcome locks the form into a read-only
  // Check status reload so a committed import is never replayed.
  var skillForm = document.getElementById('tack-skill-import-form');
  if (skillForm) {
    var skillPreviewBtn = document.getElementById('tack-skill-preview-btn');
    var skillImportBtn = document.getElementById('tack-skill-import-btn');
    var skillStatus = document.getElementById('tack-skill-import-status');
    var skillPreviewPanel = document.getElementById('tack-skill-preview');
    var skillPreviewedHash = null;
    var pendingImport = null; // { hash, key }
    function skillField(name) { return skillForm.querySelector('[name="' + name + '"]'); }
    function collectSkillDraft() {
      return {
        leader: skillField('leader') ? skillField('leader').value : '',
        title: skillField('title') ? skillField('title').value.trim() : '',
        id: skillField('id') ? skillField('id').value.trim() : '',
        group: skillField('group') ? skillField('group').value.trim() : '',
        tools: skillField('tools') ? skillField('tools').value.trim() : '',
        body: skillField('body') ? skillField('body').value.trim() : '',
      };
    }
    function skillDraftHash(draft) { return JSON.stringify(draft); }
    function setSkillStatus(text) { if (skillStatus) skillStatus.textContent = text; }
    function markSkillStale() {
      if (skillPreviewedHash && skillDraftHash(collectSkillDraft()) !== skillPreviewedHash) {
        if (skillImportBtn) skillImportBtn.disabled = true;
        if (skillPreviewPanel && !skillPreviewPanel.hidden) {
          skillPreviewPanel.classList.add('tack-skill-preview-stale');
          var note = skillPreviewPanel.querySelector('.tack-skill-preview-note');
          if (note) note.textContent = 'Edited since preview — preview again to import these exact words.';
        }
      }
    }
    skillForm.addEventListener('input', markSkillStale);
    skillForm.addEventListener('change', markSkillStale);
    var skillIdInput = skillField('id');
    var skillTitleInput = skillField('title');
    if (skillTitleInput && skillIdInput) {
      skillTitleInput.addEventListener('input', function () {
        if (skillIdInput.dataset.touched !== 'true') {
          skillIdInput.value = String(skillTitleInput.value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/g, '');
        }
      });
      skillIdInput.addEventListener('input', function () { skillIdInput.dataset.touched = 'true'; });
    }
    function renderSkillPreview(preview) {
      if (!skillPreviewPanel) return;
      skillPreviewPanel.hidden = false;
      skillPreviewPanel.classList.remove('tack-skill-preview-stale');
      while (skillPreviewPanel.firstChild) skillPreviewPanel.removeChild(skillPreviewPanel.firstChild);
      var heading = document.createElement('p');
      heading.className = 'tack-skill-preview-title';
      heading.textContent = 'Preview — nothing is imported yet';
      skillPreviewPanel.appendChild(heading);
      var meta = document.createElement('p');
      meta.appendChild(document.createTextNode(
        (preview.title || '') + ' · ' + (preview.id || '') + ' · group ' + (preview.group || 'Ungrouped')
        + ((preview.tools && preview.tools.length) ? ' · tools ' + preview.tools.join(', ') : ''),
      ));
      skillPreviewPanel.appendChild(meta);
      var bodyPre = document.createElement('pre');
      bodyPre.textContent = preview.body || '';
      skillPreviewPanel.appendChild(bodyPre);
      var note = document.createElement('p');
      note.className = 'tack-skill-preview-note';
      note.textContent = 'Importing stages this as a proposed version. Compare it with the current version, then adopt it for future runs.';
      skillPreviewPanel.appendChild(note);
    }
    function runSkillPreview() {
      var draft = collectSkillDraft();
      if (skillPreviewBtn) skillPreviewBtn.disabled = true;
      setSkillStatus('Previewing…');
      return fetch('/skills/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(draft),
      }).then(function (r) {
        return r.json().then(function (data) {
          if (skillPreviewBtn) skillPreviewBtn.disabled = false;
          if (r.ok && data && data.ok && data.preview) {
            renderSkillPreview(data.preview);
            skillPreviewedHash = skillDraftHash(draft);
            if (skillImportBtn) skillImportBtn.disabled = false;
            setSkillStatus('');
          } else if (data && data.definitive === true && Array.isArray(data.errors)) {
            setSkillStatus('Not ready: ' + data.errors.map(function (e) { return e.field + ' — ' + e.message; }).join('; '));
          } else {
            setSkillStatus("Couldn't preview — fix the draft and preview again");
          }
          return null;
        }, function () {
          if (skillPreviewBtn) skillPreviewBtn.disabled = false;
          setSkillStatus("Couldn't preview — fix the draft and preview again");
          return null;
        });
      }).catch(function () {
        if (skillPreviewBtn) skillPreviewBtn.disabled = false;
        setSkillStatus("Couldn't preview — fix the draft and preview again");
        return null;
      });
    }
    if (skillPreviewBtn) skillPreviewBtn.addEventListener('click', runSkillPreview);
    function unconfirmedImport() {
      skillForm.dataset.tackUnconfirmed = 'true';
      setSkillStatus("Couldn't confirm whether that skill was imported — check status before importing again");
      skillForm.querySelectorAll('input,select,textarea').forEach(function (el) { el.disabled = true; });
      if (skillPreviewBtn) skillPreviewBtn.disabled = true;
      if (skillImportBtn) {
        skillImportBtn.disabled = false;
        skillImportBtn.type = 'button';
        skillImportBtn.textContent = 'Check status';
        skillImportBtn.addEventListener('click', function () { location.reload(); });
      }
    }
    skillForm.addEventListener('submit', function (e) {
      e.preventDefault();
      if (skillForm.dataset.tackUnconfirmed === 'true') return;
      var draft = collectSkillDraft();
      var hash = skillDraftHash(draft);
      if (!skillPreviewedHash || skillPreviewedHash !== hash) {
        setSkillStatus('Preview this import first — then import the exact words you previewed');
        return;
      }
      if (!pendingImport || pendingImport.hash !== hash) {
        pendingImport = { hash: hash, key: newIdempotencyKey() };
      }
      if (skillImportBtn) skillImportBtn.disabled = true;
      setSkillStatus('Importing…');
      fetch('/skills/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': pendingImport.key },
        body: JSON.stringify(Object.assign({}, draft, { idempotency_key: pendingImport.key })),
      }).then(function (r) {
        return r.json().then(function (data) {
          if (r.ok && data && data.ok) {
            setSkillStatus('Imported as a proposed version');
            location.reload();
          } else if (data && typeof data === 'object' && data.definitive === true) {
            setSkillStatus('Failed — not imported: ' + (data.error || 'refused') + '. Your draft is kept — fix it and import again.');
            if (skillImportBtn) skillImportBtn.disabled = false;
          } else {
            unconfirmedImport();
          }
          return null;
        }, function () { unconfirmedImport(); });
      }).catch(function () { unconfirmedImport(); });
    });
  }
  // tack.skills.v1 row actions: adopt a proposed version for
  // future runs, or undo an adoption. One idempotency key per
  // button intent: a double-click replays upstream instead of
  // adopting twice; a definitive refusal (e.g. the proposed
  // version changed under you) re-enables an explicit retry; an
  // ambiguous outcome locks the button into a read-only Check
  // status reload instead of a blind replay.
  document.querySelectorAll('.tack-skill-action').forEach(function (btn) {
    btn.addEventListener('click', function () {
      if (btn.dataset.tackUnconfirmed === 'true') { location.reload(); return; }
      var status = null;
      var card = btn.closest('.tack-skill-card');
      if (card) status = card.querySelector('.tack-skill-action-status');
      if (!btn.dataset.idemKey) btn.dataset.idemKey = newIdempotencyKey();
      var version = btn.getAttribute('data-version');
      btn.disabled = true;
      if (status) status.textContent = 'Working…';
      fetch('/skills/' + encodeURIComponent(btn.getAttribute('data-skill-id') || '') + '/' + btn.getAttribute('data-skill-action'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': btn.dataset.idemKey },
        body: JSON.stringify({
          leader: btn.getAttribute('data-leader') || '',
          version: version ? Number(version) : undefined,
          idempotency_key: btn.dataset.idemKey,
        }),
      }).then(function (r) {
        return r.json().then(function (data) {
          if (r.ok && data && data.ok) {
            if (status) status.textContent = 'Done';
            location.reload();
          } else if (data && typeof data === 'object' && data.definitive === true) {
            if (status) status.textContent = 'Failed — ' + (data.error || 'refused') + '. Reload to compare the current proposal again.';
            btn.disabled = false;
          } else {
            unconfirmedSkillAction(btn, status);
          }
          return null;
        }, function () { unconfirmedSkillAction(btn, status); });
      }).catch(function () { unconfirmedSkillAction(btn, status); });
    });
    function unconfirmedSkillAction(button, status) {
      button.dataset.tackUnconfirmed = 'true';
      if (status) status.textContent = "Couldn't confirm — check status before trying again";
      button.disabled = false;
      button.textContent = 'Check status';
    }
  });
})();
