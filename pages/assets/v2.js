// Exhumo site: copy buttons and the small-screen menu. No network requests, no storage.
(function () {
  document.querySelectorAll('button[data-copy]').forEach(function (b) {
    b.addEventListener('click', function () {
      var el = document.getElementById(b.getAttribute('data-copy'));
      var text = el ? (el.getAttribute('data-text') || el.textContent).trim() : '';
      var done = function () {
        b.textContent = 'Copied';
        b.setAttribute('data-done', '');
        setTimeout(function () { b.textContent = 'Copy'; b.removeAttribute('data-done'); }, 1800);
      };
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(text).then(done, function () { select(el); });
      } else { select(el); }
    });
  });
  function select(el) {
    if (!el) return;
    var r = document.createRange(); r.selectNodeContents(el);
    var s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
  }

  var mb = document.querySelector('.mbtn'), mp = document.getElementById('mpanel');
  if (mb && mp) {
    var path = mb.querySelector('path');
    var set = function (open) {
      mp.hidden = !open;
      mb.setAttribute('aria-expanded', String(open));
      if (path) path.setAttribute('d', open ? 'M4 4L14 14M14 4L4 14' : 'M2 4H16M2 9H16M2 14H16');
    };
    mb.addEventListener('click', function () { set(mp.hidden); });
    mp.addEventListener('click', function (e) { if (e.target.closest('a')) set(false); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !mp.hidden) { set(false); mb.focus(); } });
  }
})();
