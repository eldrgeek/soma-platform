/*! soma-link-preview — hover a link to another SOMA artifact and see what it is; click to go there.
 *
 * One dependency-free file. Works inline (claude.ai artifacts allow only inline scripts) or by script tag.
 *
 * Data, in the order it is read:
 *   1. A JSON script block with id "soma-link-index" holding {"entries": {"<url>": {...}}}.
 *      `provenance stamp-html … --kit link-preview` writes it with only the entries this page links to.
 *   2. A data-index="<url of link-index.json>" attribute on this file's script tag fetches the whole
 *      index (works where the page may fetch that host; not on claude.ai artifacts).
 * This file never contains a closing script tag, so it can be pasted inline as it is.
 *   3. A link's own data-soma-title / data-soma-desc attributes, for a page that writes them by hand.
 * An entry is {t: title, d: description, k: kind, p: project name or code, m: made (YYYY-MM-DD)}.
 *
 * Clicking is left to the browser: the link already goes where it points. The script only adds the card
 * (mouse hover, or keyboard focus), so a page that fails to load it loses nothing.
 *
 * Written 2026-12-17 by Claude Opus 5.5 for Mike Wolf (SS thread "Add hover previews to artifact links"):
 * "Anytime an artifact links to another artifact, we want to be able to hover over it and get a
 * description, and click on it and go to that other artifact."
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else if (typeof document !== 'undefined') api.boot(document, root);
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var VERSION = '1.0.0';
  var KIND = { site: 'Site', page: 'Page', video: 'Film', song: 'Song', image: 'Picture', doc: 'Document', deck: 'Deck', app: 'App' };

  // The key two links to the same artifact share: no scheme, no www, no hash, no tracking query,
  // no trailing slash or index.html. A claude.ai artifact is its id, whatever the host spelling.
  function normalize(href) {
    if (!href || typeof href !== 'string') return '';
    var s = href.trim();
    var art = s.match(/^https?:\/\/(?:www\.)?claude\.ai\/(?:public\/)?artifacts?\/([A-Za-z0-9-]+)/i);
    if (art) return 'claude.ai/artifact/' + art[1];
    var m = s.match(/^(?:https?:)?\/\/([^/?#]+)([^?#]*)(\?[^#]*)?/i);
    if (!m) return '';
    var host = m[1].toLowerCase().replace(/^www\./, '').replace(/:(80|443)$/, '');
    var path = m[2].replace(/\/index\.html?$/i, '/').replace(/\/+$/, '');
    var q = (m[3] || '').slice(1).split('&').filter(function (kv) {
      return kv && !/^(utm_[a-z]+|fbclid|gclid|si|ref)=/i.test(kv);
    }).join('&');
    return host + path + (q ? '?' + q : '');
  }

  // Index keys may be written any way, including already normalised ("somastudios.ai/story", which is how
  // provenance writes them); look-ups go through normalize on both sides.
  function buildIndex(entries) {
    var out = {};
    if (!entries) return out;
    Object.keys(entries).forEach(function (k) {
      var key = normalize(/^[a-z][a-z0-9+.-]*:|^\/\//i.test(k) ? k : 'https://' + k);
      if (key && entries[k] && typeof entries[k] === 'object') out[key] = entries[k];
    });
    return out;
  }

  function lookup(index, href, ownKey) {
    var key = normalize(href);
    if (!key || key === ownKey) return null;   // a link to this same page is not "another artifact"
    return index[key] || null;
  }

  function kindLabel(k) { return KIND[k] || (k ? k.charAt(0).toUpperCase() + k.slice(1) : 'Artifact'); }

  // Plain text only: the card is built with textContent, never innerHTML, since entries come from data.
  function cardText(e, href) {
    var host = '';
    var m = String(href || '').match(/^https?:\/\/([^/]+)/i);
    if (m) host = m[1].replace(/^www\./, '');
    var bits = [kindLabel(e.k)];
    if (e.p) bits.push(e.p);
    if (e.m) bits.push(e.m);
    return {
      kind: bits.join(' · '),
      title: e.t || host || 'Untitled',
      desc: e.d || '',
      go: host ? 'Click to open · ' + host : 'Click to open',
    };
  }

  var CSS = [
    '.slp-card{position:fixed;z-index:2147483600;max-width:min(340px,calc(100vw - 16px));padding:12px 14px;',
    'border-radius:10px;background:#16181d;color:#f3f1ec;font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;',
    'box-shadow:0 10px 30px rgba(0,0,0,.28),0 0 0 1px rgba(255,255,255,.08);pointer-events:none;opacity:0;',
    'transform:translateY(4px);transition:opacity .12s,transform .12s;text-align:left}',
    '.slp-card.slp-on{opacity:1;transform:none}',
    '.slp-k{font-size:12px;color:#b9b4aa;margin:0 0 2px}',
    '.slp-t{font-weight:650;font-size:15px;margin:0 0 4px;color:#fff}',
    '.slp-d{margin:0 0 8px;color:#e4e0d8;display:-webkit-box;-webkit-line-clamp:6;-webkit-box-orient:vertical;overflow:hidden}',
    '.slp-go{font-size:12px;color:#ffb38a;margin:0}',
    'a[data-slp]{text-decoration-style:dotted}',
    '@media (prefers-reduced-motion:reduce){.slp-card{transition:none;transform:none}}',
  ].join('');

  function boot(doc, win, opts) {
    opts = opts || {};
    if (!doc || doc.__somaLinkPreview) return doc && doc.__somaLinkPreview;
    var state = { index: {}, card: null, timer: 0, link: null, version: VERSION };
    doc.__somaLinkPreview = state;
    var own = normalize(String((win && win.location && win.location.href) || ''));

    function readInline() {
      var el = doc.getElementById('soma-link-index');
      if (!el) return;
      try {
        var data = JSON.parse(el.textContent || '{}');
        var idx = buildIndex(data.entries || data);
        Object.keys(idx).forEach(function (k) { state.index[k] = idx[k]; });
      } catch (e) { /* a broken block leaves the links as plain links */ }
    }

    function entryFor(a) {
      var href = a.getAttribute('href') || '';
      var abs = a.href || href;
      if (a.hasAttribute('data-soma-title') || a.hasAttribute('data-soma-desc')) {
        var base = lookup(state.index, abs, own) || {};
        return {
          t: a.getAttribute('data-soma-title') || base.t, d: a.getAttribute('data-soma-desc') || base.d,
          k: a.getAttribute('data-soma-kind') || base.k, p: base.p, m: base.m,
        };
      }
      return lookup(state.index, abs, own);
    }

    function mark() {
      var links = doc.querySelectorAll('a[href]');
      for (var i = 0; i < links.length; i++) {
        var a = links[i];
        if (a.closest && a.closest('[data-soma-no-preview]')) continue;
        if (entryFor(a)) a.setAttribute('data-slp', '');
      }
    }

    function ensureCard() {
      if (state.card) return state.card;
      var st = doc.createElement('style');
      st.textContent = CSS;
      (doc.head || doc.documentElement).appendChild(st);
      var c = doc.createElement('div');
      c.className = 'slp-card';
      c.setAttribute('role', 'tooltip');
      c.id = 'slp-card';
      ['slp-k', 'slp-t', 'slp-d', 'slp-go'].forEach(function (cls) {
        var p = doc.createElement('p'); p.className = cls; c.appendChild(p);
      });
      doc.body.appendChild(c);
      state.card = c;
      return c;
    }

    function place(c, a) {
      var r = a.getBoundingClientRect();
      var vw = win.innerWidth || doc.documentElement.clientWidth;
      var vh = win.innerHeight || doc.documentElement.clientHeight;
      var w = c.offsetWidth, h = c.offsetHeight;
      var left = Math.max(8, Math.min(r.left, vw - w - 8));
      var top = r.bottom + 8;
      if (top + h > vh - 8 && r.top - h - 8 > 8) top = r.top - h - 8;   // no room below: show above
      c.style.left = Math.round(left) + 'px';
      c.style.top = Math.round(Math.max(8, top)) + 'px';
    }

    function show(a) {
      var e = entryFor(a);
      if (!e) return;
      var c = ensureCard();
      var t = cardText(e, a.href);
      var ps = c.children;
      ps[0].textContent = t.kind; ps[1].textContent = t.title; ps[2].textContent = t.desc; ps[3].textContent = t.go;
      ps[2].style.display = t.desc ? '' : 'none';
      state.link = a;
      a.setAttribute('aria-describedby', 'slp-card');
      place(c, a);
      c.classList.add('slp-on');
    }

    function hide() {
      clearTimeout(state.timer);
      if (state.link) state.link.removeAttribute('aria-describedby');
      state.link = null;
      if (state.card) state.card.classList.remove('slp-on');
    }

    function linkFrom(ev) {
      var a = ev.target && ev.target.closest ? ev.target.closest('a[data-slp]') : null;
      return a;
    }

    doc.addEventListener('mouseover', function (ev) {
      var a = linkFrom(ev);
      if (!a || a === state.link) return;
      clearTimeout(state.timer);
      state.timer = setTimeout(function () { show(a); }, opts.delay == null ? 220 : opts.delay);
    });
    doc.addEventListener('mouseout', function (ev) {
      var a = linkFrom(ev);
      if (a && !(ev.relatedTarget && a.contains(ev.relatedTarget))) hide();
    });
    doc.addEventListener('focusin', function (ev) { var a = linkFrom(ev); if (a) show(a); });
    doc.addEventListener('focusout', function (ev) { if (linkFrom(ev)) hide(); });
    doc.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') hide(); });
    win.addEventListener('scroll', hide, true);

    function start() {
      readInline();
      mark();
      // Pages that draw their links later (a list from data) get marked as they appear.
      if (win.MutationObserver) {
        var pending = 0;
        var mo = new win.MutationObserver(function () {
          if (pending) return;
          pending = setTimeout(function () { pending = 0; mark(); }, 60);
        });
        mo.observe(doc.body, { childList: true, subtree: true });
      }
      var tag = doc.querySelector('script[data-index][src*="soma-link-preview"]');
      var url = opts.index || (tag && tag.getAttribute('data-index'));
      if (url && win.fetch) {
        win.fetch(url).then(function (r) { return r.ok ? r.json() : null; }).then(function (data) {
          if (!data) return;
          var idx = buildIndex(data.entries || data);
          Object.keys(idx).forEach(function (k) { if (!state.index[k]) state.index[k] = idx[k]; });
          mark();
        }).catch(function () {});
      }
    }
    if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', start);
    else start();
    state.mark = mark;
    state.show = show;
    state.hide = hide;
    return state;
  }

  return { VERSION: VERSION, normalize: normalize, buildIndex: buildIndex, lookup: lookup, cardText: cardText, kindLabel: kindLabel, boot: boot };
});
