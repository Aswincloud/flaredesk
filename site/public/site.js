// Progressive enhancement only: a Copy button on each command block.
(function () {
  if (!navigator.clipboard) return;
  document.querySelectorAll('pre[data-copy]').forEach(function (pre) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'copy';
    btn.textContent = 'Copy';
    btn.setAttribute('aria-label', 'Copy command');
    btn.addEventListener('click', function () {
      navigator.clipboard.writeText(pre.querySelector('code').textContent.trim()).then(function () {
        btn.textContent = 'Copied';
        setTimeout(function () { btn.textContent = 'Copy'; }, 1600);
      });
    });
    pre.classList.add('has-copy');
    pre.appendChild(btn);
  });
})();
