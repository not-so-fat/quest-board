// Tack shell (contract tack.shell.v1): mobile navigation and
// one-shot answer forms. The menu button opens/closes the sky
// navigation on phone widths; Escape closes it and returns focus
// to the trigger. Resizing to desktop width clears the phone-open
// state so the nav shows in its desktop column again. Answer
// forms submit once: a successful write stays disabled (retry
// never replays it); a failed submit re-enables for an explicit
// retry by the owner.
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
  document.querySelectorAll('.tack-answer-form').forEach(function (form) {
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var input = form.querySelector('input[name="answer"]');
      var button = form.querySelector('button[type="submit"]');
      var status = form.querySelector('.tack-answer-status');
      var value = input && input.value.trim();
      if (!value) { if (status) status.textContent = 'Write an answer first'; return; }
      if (button) button.disabled = true;
      if (status) status.textContent = 'Sending…';
      fetch('/actions/answer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          goal_id: form.dataset.goal || '', quest_id: form.dataset.quest || '',
          objective_id: form.dataset.objective || '', answer: value,
        }),
      }).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (data) {
          if (r.ok && data.ok !== false) {
            // Sent once: the control stays disabled so a retry
            // can never replay this write.
            if (status) status.textContent = 'Sent';
            if (button) button.textContent = 'Sent';
          } else {
            if (status) status.textContent = 'Failed — retry when ready';
            if (button) { button.disabled = false; button.textContent = 'Retry answer'; }
          }
          return null;
        });
      }).catch(function () {
        if (status) status.textContent = 'Failed — retry when ready';
        if (button) { button.disabled = false; button.textContent = 'Retry answer'; }
      });
    });
  });
})();
