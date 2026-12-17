# @soma/link-preview

Hover a link to another SOMA artifact and a card says what it is: its kind, project, date, title and a
one- or two-sentence description. Click and the link goes there, as any link does. Keyboard focus shows
the same card; Esc hides it. If the script fails to load, the links are plain links.

_Written 2026-12-17 by Claude Opus 5.5 for Mike Wolf (SOMA Studios thread "Add hover previews to artifact
links"). Mike: "Anytime an artifact links to another artifact, we want to be able to hover over it and get a
description, and click on it and go to that other artifact."_

## Putting it on a page

The usual way, which also works on claude.ai artifacts (they run inline scripts only and cannot fetch):

```
_estate/bin/provenance link-previews page.html          # in projects-meta, before publishing
```

It finds every link on the page to a known artifact, writes only those entries into a
`<script type="application/json" id="soma-link-index">` block, and inlines this script, between
`<!-- soma:kit link-preview -->` markers before `</body>`. Re-running replaces them; `--remove` takes them
out. The shared kit injector (`provenance stamp-html … --kit link-preview`) does the same step.

A page that may fetch can instead load the CDN copy and the whole index:

```html
<script src="https://soma-guide.netlify.app/soma-link-preview.js" data-index="/link-index.json" defer></script>
```

A hand-made page can describe a link itself: `data-soma-title`, `data-soma-desc`, `data-soma-kind` on the
`<a>`. Put `data-soma-no-preview` on any element to leave the links inside it alone.

## Where the descriptions come from

`projects-meta/_estate/artifacts/registry.jsonl` (the provenance registry: title, kind, project, every URL the
artifact has had) and the public Works ledger (`mike-wolf-com/works.json`, whose `story` is the description
when the registry has none). Set one by hand with `provenance describe <id> "<text>"`; `stamp-html` takes
`--description`, or the page's own `<meta name="description">` or `claude:search` tag.

Links match on a normalised key (no scheme, `www`, hash, trailing slash, `index.html` or tracking query; a
claude.ai artifact is its id). `normalize()` here and `norm_url()` in `provenance` must agree; the tests of
both pin the same cases.

## Tests

```
npm test               # matching and card text (node, no DOM)
npm run test:browser   # the card in Chromium: hover, focus, Esc, late links, click still navigates
```
