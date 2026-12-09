import { textOn, validColor } from './brand';

// The embeddable "Help" button: one <script> tag on a customer's site adds a
// floating button that opens the web form in a popup (a new tab if popups
// are blocked). A popup rather than an iframe keeps the form first-party, so
// its CSRF cookie works and our frame-ancestors 'none' stays in place.

export function widgetScript(formUrl: string, brandColor: string | null = null): string {
  const brand = brandColor && validColor(brandColor) ? brandColor : '#2563eb';
  return `(function () {
  if (window.__flaredeskWidget) return;
  window.__flaredeskWidget = true;
  var s = document.currentScript || {};
  var d = s.dataset || {};
  var custom = /^#[0-9a-fA-F]{3,8}$/.test(d.color || '');
  var color = custom ? d.color : ${JSON.stringify(brand)};
  var ink = custom ? '#fff' : ${JSON.stringify(textOn(brand))};
  var side = d.position === 'left' ? 'left' : 'right';
  var url = ${JSON.stringify(formUrl)};
  function mount() {
    var a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = (d.label || 'Help').slice(0, 40);
    a.setAttribute('aria-label', a.textContent + ' (opens a support form)');
    var st = a.style;
    st.position = 'fixed'; st.bottom = '20px'; st[side] = '20px'; st.zIndex = '2147483000';
    st.background = color; st.color = ink; st.padding = '13px 20px'; st.borderRadius = '999px';
    st.font = '600 15px/1 system-ui, -apple-system, "Segoe UI", sans-serif'; st.textDecoration = 'none';
    st.letterSpacing = '-0.01em';
    st.boxShadow = '0 1px 2px rgba(0,0,0,.12), 0 8px 24px -6px rgba(0,0,0,.3)';
    st.transition = 'transform .12s ease, box-shadow .12s ease';
    a.addEventListener('mouseenter', function () { st.transform = 'translateY(-1px)'; });
    a.addEventListener('mouseleave', function () { st.transform = ''; });
    a.addEventListener('click', function (e) {
      var w = window.open(url, 'flaredesk', 'width=520,height=760');
      if (w) { e.preventDefault(); w.focus(); }
    });
    document.body.appendChild(a);
  }
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
})();
`;
}

export function widgetSnippet(origin: string, slug: string): string {
  return `<script src="${origin}/w/${slug}/widget.js" data-label="Help" async></script>`;
}
