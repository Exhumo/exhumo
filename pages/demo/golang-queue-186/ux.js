// Small ergonomics for the hosted demo page (not part of the share bundle's logic):
// a note in the console when the timeline is scrubbed to an instant where little has been printed yet,
// and no page scroll when "Re-run up to here" updates the verdict card that is already in view.
(function () {
  var term = document.getElementById('term');
  if (term) {
    var check = function () {
      var st = (window.EXHUMO || {}).state;
      if (st === 'loading') { term.classList.remove('few'); return; } // still downloading or running: no hint yet
      var idle = document.getElementById('idle');
      var lines = term.textContent.split('\n').filter(function (l) { return l.trim(); }).length;
      term.classList.toggle('few', !idle && lines > 0 && lines < 8);
    };
    new MutationObserver(check).observe(term, { childList: true, subtree: true, characterData: true });
  }
  var rerun = document.getElementById('rerun');
  if (rerun) {
    rerun.addEventListener('click', function () {
      var x = window.scrollX, y = window.scrollY, until = Date.now() + 4000;
      var stop = function () { until = 0; };
      ['wheel', 'touchstart', 'keydown', 'mousedown'].forEach(function (e) { window.addEventListener(e, stop, { once: true, passive: true }); });
      var hold = function () { if (!until) return; if (Math.abs(window.scrollY - y) > 2) window.scrollTo(x, y); if (Date.now() < until) requestAnimationFrame(hold); };
      if (window.matchMedia('(min-width: 901px)').matches) requestAnimationFrame(hold);
    }, true);
  }
})();
