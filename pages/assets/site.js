// Exhumo site: copy buttons and the click-to-load demo. No network requests besides the demo the visitor asks for.
(function () {
  document.querySelectorAll('button[data-copy]').forEach(function (b) {
    b.addEventListener('click', function () {
      var el = document.getElementById(b.getAttribute('data-copy'));
      var text = el ? el.textContent.trim() : '';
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
    var r = document.createRange(); r.selectNodeContents(el);
    var s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
  }

  document.querySelectorAll('button[data-stage]').forEach(function (b) {
    b.addEventListener('click', function () {
      var st = document.getElementById(b.getAttribute('data-stage'));
      if (!st) return;
      var open = st.hidden;
      if (open && !st.firstChild) {
        var f = document.createElement('iframe');
        f.src = st.getAttribute('data-src');
        f.title = 'grpc-go #6854 replaying in your browser';
        f.loading = 'lazy';
        st.appendChild(f);
      }
      st.hidden = !open;
      b.setAttribute('aria-expanded', String(open));
      b.textContent = open ? 'Hide the replay' : 'Replay it here';
      if (open) st.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'nearest' });
    });
  });
})();
