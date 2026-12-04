// findings/: filter the register by project and bug class. The URL hash keeps nothing; no storage, no requests.
(function () {
  var sel = document.getElementById('fp'), chips = document.querySelectorAll('.chipset button');
  var rows = document.querySelectorAll('.rg'), shown = document.getElementById('shown'), empty = document.getElementById('empty');
  var cls = '';
  function apply() {
    var p = sel.value, n = 0;
    rows.forEach(function (r) {
      var ok = (!p || r.getAttribute('data-p') === p) && (!cls || r.getAttribute('data-c') === cls);
      r.hidden = !ok; if (ok) n++;
    });
    shown.textContent = n + (n === 1 ? ' shown' : ' shown');
    empty.hidden = n !== 0;
  }
  sel.addEventListener('change', apply);
  chips.forEach(function (b) {
    b.addEventListener('click', function () {
      cls = b.getAttribute('data-c');
      chips.forEach(function (o) { o.setAttribute('aria-pressed', String(o === b)); });
      apply();
    });
  });
  document.getElementById('reset').addEventListener('click', function () {
    sel.value = ''; cls = ''; chips.forEach(function (o, i) { o.setAttribute('aria-pressed', String(i === 0)); }); apply();
  });
})();
