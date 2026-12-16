# ARCHITECTURE.md

---

## The shape of the problem

Stackshot is a pipeline with one network phase at the front and a pure function at the
back. Everything interesting about the design follows from keeping that boundary sharp:

```
  network  ──▶  data  ──▶  pure render  ──▶  bytes  ──▶  CDN  ──▶  Camo  ──▶  reader
           (unreliable)  (deterministic)              (cached)   (opaque)
```

The last hop is the one that makes this project non-trivial. GitHub proxies every README
image through **Camo** (`camo.githubusercontent.com`), which fetches your image once,
caches it, sanitizes it, and serves it from its own infrastructure. The reader never
touches your server. That single fact drives four decisions: PNG not SVG, two images not
one, no runtime theme detection, and no per-view telemetry.

---

## System

```
                        ┌──────────────────────────────┐
   browser ────────────▶│  GET /                       │
                        │  one page, RSC + client form │
                        └───────────┬──────────────────┘
                                    │ POST /api/resolve { url }
                                    ▼
            ┌───────────────────────────────────────────────────┐
            │  RESOLVER                                         │
            │                                                   │
            │   1  parse owner/repo, reject non-github hosts    │
            │   2  KV get repo:{owner}/{repo}        ───────┐   │
            │   3  GraphQL repo head: commit, root [api 1]  │   │
            │   4  GET /git/trees/{tree}?recursive=1 [api 2]│   │
            │   5  select <=6 manifest paths from tree      │   │
            │   6  fetch manifests from raw.github  [raw]   │   │
            │  ─────────────── no network below ─────────   │   │
            │   7  detect:   contents -> RawSignal[]        │   │
            │   8  normalize: map, suppress, deny, rank     │   │
            │   9  emit StackDoc                            │   │
            └───────────────────────┬───────────────────────┼───┘
                                    │                       │
                     stackHash = sha256(stable(StackDoc))   │
                                    │                       │
                ┌───────────────────┴───────────┐           │
                ▼                               ▼           │
     ┌─────────────────────┐        ┌───────────────────────┴──┐
     │ KV  repo:{o}/{r}    │        │ KV  stack:{stackHash}    │
     │ lowercased request  │        │ StackDoc                 │
     │ { canonical, sha,   │        │ ttl 30d                  │
     │   stackHash } ttl 1h│        │                          │
     └─────────────────────┘        └──────────────────────────┘


   GET /{owner}/{repo}/tiles-dark.png
                │
                ▼
     ┌──────────────────────────────────────────────┐
     │  CARD ROUTE                                  │
     │   a  resolve (as above, cache-first)         │
     │   b  KV get png:v{V}:{style}:{stackHash}:{theme}│
     │   c  miss -> render, then KV set             │
     │   d  always 200, always image/png            │
     └──────────────────┬───────────────────────────┘
                        │  Cache-Control: public,
                        │  s-maxage=86400,
                        │  stale-while-revalidate=604800
                        ▼
                  Vercel CDN ──▶ Camo ──▶ reader
```

### Render stage, isolated

```
   StackDoc + style + theme
          │
          ▼
   ┌──────────────────────────────────┐
   │ satori(styleElement, {           │   style picks the tree and the
   │   width: 1200, height?: 800,     │   height; omitted = content-height
   │   fonts: [Archivo, CommitMono]   │   fonts read at module scope
   │ })                  -> SVG       │
   ├──────────────────────────────────┤
   │ resvg(svg, { zoom: 2 })          │   2x for small-type crispness
   │                     -> PNG bytes │
   └──────────────────────────────────┘
          │
          ▼
   deterministic bytes  (invariant I2)
```

---

## Boundaries

| Module | May import | Must never import |
|---|---|---|
| `lib/github/*` | `lib/manifest-paths`, otherwise nothing in `lib/` except types | detectors, normalizer, render |
| `lib/detect/*` | `lib/stack-map/types`, `lib/manifest-paths` | anything that does I/O |
| `lib/manifest-paths` | nothing | anything |
| `lib/normalize` | `lib/stack-map`, `lib/version`, detect types | `lib/github`, `lib/render` |
| `lib/version` | nothing | anything |
| `lib/resolve` | `lib/github`, `lib/detect`, `lib/normalize` | `lib/render`, `lib/cache` |
| `lib/failure` | `ResolveError` **as a type only** | anything at run time |
| `lib/repo-ref`, `lib/hash`, `lib/card-style` | nothing (card-style: `lib/tokens` types) | anything |
| `lib/card-text` | `Category` as a type only | anything |
| `lib/render/*` | `lib/tokens`, `lib/card-text`, `lib/card-style`, `FailureReason`, StackDoc type | `lib/github`, `lib/cache` |
| `app/preview/*` (client) | `lib/tokens`, `lib/card-text`, `lib/card-style`, `lib/render/tiles-layout`, `app/site/marks` | everything else in `lib/render/` |
| `lib/serve-card` | everything, **client injected** | — |
| `app/**/route.ts` | everything | — |

The rule in one sentence: **only route handlers construct a network client.**

`lib/manifest-paths` is the one module both `lib/github/` and `lib/detect/` may import. It
holds the denied-segment and dot-directory filters, which selection and detection have to
agree on: a repo is a monorepo if selection would consider two of its `package.json` files,
and a second copy of that list would drift. It is pure, imports nothing, and does no I/O,
so neither boundary weakens.

`lib/card-text` holds the strings every style says — the domain line, the star-count
rounding, the layer names. It is render-free so the site's HTML preview says them
identically, which is the point: a second copy drifts while the preview goes on looking
correct. `lib/render/tiles-layout` is importable by the client island for the same reason —
it is pure arithmetic with no I/O, like `lib/manifest-paths`, and the preview showing a
different fifteen cells than the PNG is exactly the drift the preview exists to catch.
ADR-0032.

`lib/serve-card` composes cache, resolve and render for one request, and takes its
`GitHubClient` injected exactly as `lib/resolve` does. That keeps the whole card path —
every row of the failure table included — testable from committed fixtures with no network
in the test run, while the route stays the only code that builds a real client or reads an
environment variable.

`lib/failure` sits above the render boundary on purpose. It turns a `ResolveError` into the
`FailureReason` both the card route and `/api/resolve` show, and it imports the error types
only as types, so no import path from `lib/render/` reaches a network call and I8 still
holds. Reasons are deliberately coarser than error kinds — see ADR-0024.

This is what makes the whole parsing and rendering surface testable from committed
fixtures with no network in the test run, and it is what makes the render cacheable by
content hash.

---

## Data model

```ts
type Category = "frontend" | "backend" | "infra" | "tooling";

type RawSignal = {
  id: string;           // "npm:next", "docker:postgres", "action:actions/setup-go" (ADR-0015)
  rawVersion?: string;  // "^15.1.0", "22-alpine", undefined
  source: string;       // "package.json", "Dockerfile", ".github/workflows/ci.yml"
  confidence: 1 | 2;    // 2 = declared dependency, 1 = inferred from CI/Docker
  scope: "runtime" | "dev"; // ships or runs, vs development/test/CI only (below)
};

type StackItem = {
  id: string;
  display: string;      // "Next.js"
  version?: string;     // "15"; "1.22" for Go, Python, Rust (ADR-0017)
  description: string;  // shown on the site, never on the card
};

type StackLayer = {
  category: Category;
  items: StackItem[];   // <= 6
  overflow: number;     // count hidden behind "+N more"
};

type StackDoc = {
  owner: string;
  repo: string;
  language: string | null;
  stars: number;
  layers: StackLayer[]; // <= 4, empty layers omitted
  unmapped: string[];   // logged, never rendered
};
```

### `scope`, and why confidence isn't enough

Every `package.json` signal is confidence 2, and weight is global, so without scope nothing
separates a shipped dependency from a root devDependency. next.js's root has Firebase,
Datadog and Emotion as devDependencies (it tests integrations against them), and they'd
rank like the stack. Detectors set scope where the manifest says it: npm `devDependencies`,
Python dev extras and PEP 735 and Poetry groups, Cargo `dev-`/`build-dependencies`, composer
`require-dev`. Workflows are CI, so dev. Dockerfile and compose are runtime. go.mod has no
split, and Gemfile groups aren't tracked, so both default to runtime.

Normalization uses it twice:
- A frontend, backend or infra entry backed **only** by dev signals ranks below every
  entry with a runtime signal. Tooling is exempt, because dev scope is normal there.
- Entries marked `runtimeOnly` (databases and brokers, which their drivers imply) ignore
  dev signals entirely. A library testing against `pg` doesn't run PostgreSQL.

### There is no date on the card

The footer used to read *"stack as of 2026-03-14"*, from an `asOf` field assigned on first
write to KV. It was removed in ADR-0025: it recorded when **Stackshot** first saw a stack,
not when the repo changed one, so it was wrong on the day a card was first generated and
reset silently whenever the 30-day `stack:` entry expired.

The consequence worth carrying is that **the whole pipeline is now stateless**. Nothing in
the cache is assigned rather than stored, so there is no first-write path, no `SET NX`, and
no question about what a TTL expiry means for a value meant to be permanent. Every key is
either content-addressed or a short-lived pointer.

---

## Detection strategy

Scope is "(b-minus)" — see ADR-0001. The substrate is one recursive Trees API call, which
returns every path in the repo in a single response, preceded by one GraphQL query for the
commit to pin to (ADR-0014).

**Manifest selection, priority-ordered, budget of 6 fetches:**

1. `package.json` at root
2. `pyproject.toml` · `requirements.txt` · `go.mod` · `Cargo.toml` · `Gemfile` ·
   `composer.json` at root
3. `Dockerfile`, plus the first of `compose.yaml` · `compose.yml` · `docker-compose.yaml` ·
   `docker-compose.yml` at root (Compose's own lookup order)
4. The first file matching `.github/workflows/*.y?ml`
5. Remaining `package.json` files **and nested language manifests** (`pyproject.toml`,
   `requirements.txt`, `go.mod`, `Cargo.toml`, `Gemfile`, `composer.json` below the root)
   in one pool, shallowest path first, ties by code-unit path order. Without nested language
   manifests, a Python backend beside a JS frontend never gets read.

Paths are skipped if any directory segment is `node_modules`, `examples`, `example`,
`fixtures`, `test`, `tests`, `__tests__`, `e2e`, `samples`, `demo`, `templates`, `bench` or
`vendor` (case-insensitive), and blobs over 1 MB are skipped. Without the segment list,
vercel/next.js gives every remaining slot to `examples/`, which sorts before `packages/`.
`docs/` is deliberately allowed. Dot-prefixed directories (`.github`, `.devcontainer`,
`.changeset`) are also out of the nested pool; otherwise `.github/package.json` wins on sort
order alone. Workflows keep their own rule. Whether depth should lead the ordering at all is
open until step 5.

**Timeouts.** Every GitHub and raw fetch has a 2.5s timeout inside a 4s resolve deadline,
so the ~2.4s cold render measured in M0 still fits under 8s. That 8s is our working
estimate from the M0 plan, **not a measured Camo fetch timeout**. A hang becomes a
`timeout` result and an error card; without the deadline, it would hold the route until
Vercel's limit and Camo would show a broken image, breaking I5 in practice while every code
path returns 200. ADR-0014.

**Union every `package.json` found.** No workspace glob resolution, no `pnpm-workspace.yaml`
parsing, no `turbo.json` parsing. The tree already tells us where the package.json files
are; resolving globs would give us the same set with more code. `pnpm-workspace.yaml` and
`turbo.json` are used only as *signals* that the repo is a monorepo, which gets rendered
as a tooling item.

**Dockerfile, compose and workflows are line-matched, never parsed, and extracted
generically.** Every image and action is emitted, and the map decides what renders
(ADR-0015). `FROM node:22` → `docker:node@22`. `image: docker.io/library/postgres:16` →
`docker:postgres@16`. `uses: actions/setup-go@v5` → `action:actions/setup-go`, with no
version, because the ref is the action's. Dockerfile ARG defaults are substituted
before matching. Each Dockerfile, compose file and workflow also emits one `tool:docker` or
`tool:github-actions`, which is the "uses Docker" or "uses Actions" fact the card shows
(ADR-0016).

**Tooling from paths.** `lib/detect/paths.ts` turns *root* monorepo configs and lockfiles
into `tool:` signals by presence alone, without opening them. Root only: nested lockfiles
under `examples/` say nothing about the project.

**Never parse a lockfile.** A dependency that appears only in a lockfile is transitive, and
transitive dependencies are noise. This is a hard rule, not a v1 shortcut.

---

## Normalization

```
RawSignal[]
   │
   ├─ drop: anything matching the deny list (namespaced, ADR-0015)
   │        (npm: @types/*, eslint-config-*, eslint-plugin-*, prettier-plugin-*,
   │         @babel/*, tslib, typescript-eslint, husky, lint-staged)
   │
   ├─ drop: anything with no entry in STACK_MAP  ──▶ push to unmapped[], log
   │        (signal ids resolve through map aliases: npm:next → next)
   │
   ├─ drop: dev-scope signals for runtimeOnly entries (databases: a dev pg ≠ PostgreSQL)
   │
   ├─ drop: dev-only entries the map flags as dropWhenDevOnly, outside tooling
   │         (hosted services, HTTP servers, CSS-in-JS, state libraries…) — an
   │         unflagged technology always keeps its place (ADR-0023)
   │
   ├─ suppress: from the set as it stood, remove every id in entry.suppresses
   │            next        suppresses  react
   │            nuxt        suppresses  vue
   │            nestjs      suppresses  express, fastify
   │            vite        suppresses  esbuild, rollup
   │            tailwindcss suppresses  postcss, autoprefixer
   │
   ├─ version: merge the entry's own signals (versionFrom), concrete beats floor,
   │           higher wins, major or minor per entry, 0.x keeps its minor; an
   │           unbounded floor shows nothing, a bounded one shows what its bound
   │           pins (ADR-0017/18/19/20)
   │
   ├─ rank within category: runtime-backed first (tooling exempt), then weight desc,
   │                        then confidence desc, then id asc
   │
   └─ slice to 6, record overflow count

`lib/normalize.ts` returns a `StackDoc`. `lib/resolve.ts` runs the whole chain for one repo with an injected
client: two API calls, manifests in parallel, then detect and normalize. Any manifest
failure other than a 404 fails the resolve rather than yielding a partial stack, because a
partial doc cached under its content hash would be served for 30 days.
```

Suppression is the highest-leverage piece of the whole product and it is pure data. It is
the difference between a card that says "Next.js, React, React DOM, Webpack, PostCSS" and
one that says "Next.js". See ADR-0006.

---

## Caching

Three layers, each with a different job.

| Layer | Key | TTL | Purpose | Adds staleness? |
|---|---|---|---|---|
| KV repo pointer | `repo:{owner}/{repo}`, **the request lowercased** | 1h | Skip the two API calls | **yes, 1h** |
| KV stack doc | `stack:{stackHash}` | 30d | Skip detection | no — content-keyed |
| KV rendered png | `png:v{RENDER_VERSION}:{style}:{stackHash}:{theme}` | **7d** | Skip the render | no — content-keyed |
| CDN (Vercel edge) | the URL | `s-maxage=86400`, `swr=7d` | Skip the function entirely | **yes, and it dominates** |
| Fastly + Camo | the URL | **our `max-age=3600`** | Honours the header we send · ADR-0013 | yes, our value |
| Browser | the URL | our `max-age` | — | yes, our value |

**End-to-end staleness is the sum along this chain, not the maximum** — each cache can
have fetched just before the one above it expired — **and the dominant term is ours, not
Camo's.** Worst case is **25 hours** for a success (24h edge + 1h downstream) and **15
minutes** for an error (10m + 5m). The content-hash keys (ADR-0005) mean the KV render
caches never serve stale content: a changed stack produces a different key. The edge does,
because it is keyed by URL and a repo's stack changing involves no deploy of ours to
invalidate it. Tuning the downstream value while leaving `s-maxage=86400` in place buys
refetch traffic and nothing else.

**Every response carries an explicit `max-age`.** Vercel consumes `s-maxage` and forwards
the rest, so a bare `public` reaches Fastly and Camo with no freshness directive and both
fall back to heuristic freshness — a value we neither set nor control, failing quietly.
The full chain and its numbers are ADR-0026.

### Storage, and what M4 watches

PNGs are ~99% of what we store, and Upstash holds text, so they ride as base64 at 4/3 their
bytes. Styles multiply that: one `StackDoc` now renders several ways, and the Tiles card is
the expensive one.

| Style | Per stack (2 themes) | Stacks in 256 MB |
|---|---|---|
| Datasheet, average | ~275 KB base64 | ~950 |
| Tiles, average (capped at three rows) | ~332 KB base64 | ~790 |
| Both cached for the same repo | ~607 KB base64 | ~430 |

Tiles was ~452 KB per stack before the three-row cap; capping it bought back about a
quarter of the space and turned a 1200×1289 portrait card into 1200×869. ADR-0029.

**Two things keep this from binding.**

The `png:` TTL is **7 days**, against 30 for `stack:` and `repo:`. The asymmetry is the
point: a PNG costs ~1.2s of function time and **zero GitHub budget** to redraw, while a
`StackDoc` costs the budget, which is the scarce thing. The CDN holds popular cards for a
day on its own, so a 7-day PNG is re-rendered only for something nobody has asked for in a
week. In steady state the resident PNG set is roughly one week of distinct cards rather
than one month.

**Upstash eviction is ON** (enabled by the author, 2026-09-29), so a full database drops
old keys rather than failing writes. That is the behaviour we want and the code was
already built for it: `lib/resolve-cached` treats a pointer whose doc has gone as a miss
and re-resolves, rather than as a failure, so an evicted `stack:` under a live `repo:`
costs one cold resolve and nothing else. Without eviction, a full database returns an
error on write and `lib/cache`'s guard would swallow it — cards would still render, but
nothing would ever be cached again and only the logs would say so. The failure mode we
have degrades; the one we avoided is silent.

Command count is the looser constraint: a warm request is 3 commands and a cold resolve
about 7, against 500K/month, and the CDN absorbs most requests before they reach the
function at all.

**M4 monitors bytes, not keys, and the mitigation is ordered:** if storage runs out, drop
the `png:` space before anything else, and non-default styles before the default. Shortening
the PNG TTL again is the same lever with a smaller blast radius.

The render key is the **content hash, not the commit SHA**. A README typo produces a new
SHA but an identical `stackHash`, so it costs one cheap API call and zero renders. See
ADR-0005.

**Negative caching splits on whether the failure fixes itself** (ADR-0027). A 404 repo, a
repo with no manifests and a repo with nothing mapped are facts about the repo, cached 10
minutes in the pointer and at the edge. A timeout or a rate limit is a fact about a moment,
cached **60 seconds in both** — pointer and `s-maxage` have to move together, or the edge
serves the error card for ten minutes whatever the pointer says. Without any negative
caching, a badge pointing at a deleted repo would re-run full detection on every cold CDN
request; with one flat value, one slow request would take a healthy repo off the air for
ten minutes.

**Camo's TTL was measured in Milestone 0 and there isn't one.** Camo honours the origin's
`cache-control` and passes it through to the reader, so propagation delay is the remaining
TTL of whatever it already holds — a number we set. `PURGE` against a Camo URL also works.
Embedded cards are **not** immutable, and the planned README limitation is not needed. The
downstream value is a product parameter, deferred to Milestone 2. See ADR-0013.

There is also a **Fastly layer in front of Camo**, so the real chain is origin → Vercel edge
→ Fastly → Camo → browser. Four caches, not two.

---

## Invariants

These hold at all times. A change that breaks one requires an ADR.

- **I1** — A badge URL never contains a commit SHA. Badges are branch-pinned and resolved
  server-side, so an embedded card follows the repo instead of freezing.
- **I2** — The renderer is pure. The same `(StackDoc, theme)` produces byte-identical PNG
  output. Verified by a test that renders twice and compares hashes.
- **I3** — A `StackDoc` contains zero unmapped entries. Unknown ids are dropped into
  `unmapped[]` and logged; they are never rendered.
- **I4** — At most 4 layers, at most 6 items per layer. Overflow is a count, never a
  smaller font or a scroll.
- **I5** — The card route always returns HTTP 200 with `content-type: image/png`. Every
  failure path renders an error card. A broken-image icon in a stranger's README is the
  worst outcome this project can produce. **This governs a card request that fails, not a
  request that was never a card request**: an unparseable filename, a reserved owner, or a
  style with no renderer is a plain 404, refused before any resolve or render (ADR-0034).
- **I6** — No request path makes more than **2 authenticated GitHub API calls**: one
  GraphQL query and one REST tree call, and the counter counts both. Manifest contents come
  from `raw.githubusercontent.com` pinned to the resolved commit, which consumes neither
  bucket. The only exception is the `/git/blobs` fallback, which raises that request's
  ceiling to 8. Enforced by a per-request counter in `lib/github/client.ts` that throws
  `BudgetExceededError` past the budget (programmer error; see the failure table), and
  asserted in tests. ADR-0014.
- **I7** — Fonts are read from disk at module scope and embedded in the deployment. Never
  fetched at request time.
- **I8** — `lib/render/` has no import path that reaches a network call.

---

## Failure modes

| Failure | Detection | Response |
|---|---|---|
| Owner or repo is not a legal GitHub name | `lib/repo-ref` at the route, before any call | `not_found` card, **zero API calls**. Also keeps a glyph no shipped font covers out of the header, and `.`/`..` out of a raw path. It accepts any **case**, because GitHub does: the pointer is keyed on the request lowercased — the lookup precedes call 1, so a canonical key would miss and spend budget — while the card displays the canonical owner/name from the response. |
| Repo not found / private | GraphQL **200** with `repository: null` + `NOT_FOUND` — read the body, not the status | Error card: "Repo not found or private" · negative cache 10m |
| Empty repo | `defaultBranchRef: null` | `empty_repo` → the no-manifests error card |
| Trees response `truncated: true` | Flag in response | Top up with the root entries from call 1 (no extra call); mark doc `partial` |
| No recognizable manifest | Empty signal set | Error card naming the manifests Stackshot reads |
| Every signal unmapped | Empty `StackDoc.layers` | Error card; log all ids — this is the backlog |
| GitHub rate limit exhausted | 403/429 + `x-ratelimit-remaining: 0`, or GraphQL `RATE_LIMITED` | Serve last-known card from KV if present, else error card · alert |
| Secondary rate limit | 403/429 + `retry-after` | Same as above; `resetAt` from `retry-after` |
| GitHub or raw hangs | Per-fetch 2.5s / resolve 4s deadline | `timeout` → error card, well inside the 8s estimate · **transient**: 60s negative cache, not 10m (ADR-0027) · phase timings are logged so the failing limit is identifiable |
| A code path exceeds the call budget | `BudgetExceededError` **thrown** — a bug, not a GitHub failure | Passes through `lib/` untouched; the route's top-level catch logs it on a separate bug counter (not the failure-by-reason counts) and renders an error card, so I5 holds |
| Satori throws on a glyph | Exception in render | Error card; log the package name and the glyph |
| `raw.githubusercontent.com` throttles | Non-200 (not 404) or timeout on raw fetch | Fall back to `/git/blobs` (costs API budget, raises that request's ceiling to 8); skipped once the deadline has passed |
| Card route used as a free proxy | Per-IP counter | 429 on the JSON API; the PNG route serves a rate-limit card |

---

## Rate limiting and abuse

The badge route is a public endpoint that triggers work against a shared quota. Treat it
as an open proxy until proven otherwise.

- A classic PAT gives 5,000 REST requests/hour and, separately, 5,000 GraphQL points/hour.
  A cold resolve costs 1 of each, so that is ~5,000 cold resolves/hour, before any
  caching. Read the budget from response headers, not `/rate_limit`. Caching should make the real number an order of
  magnitude lower.
- Per-IP limit on `POST /api/resolve`: 20/hour. The site is the only legitimate caller.
- The PNG route is not IP-limited in the normal case (Camo is a small set of IPs and
  limiting it would break the product) but it **hard-refuses to resolve a repo it has never
  seen if the global budget is below 10%**, serving a "try again shortly" card instead.
  Built in M4 (ADR-0040): every resolve on either route records each bucket's
  `x-ratelimit-*` reading in Redis until that bucket resets, and the card route reads it
  before a cold resolve. The site is exempt, so the last 10% is a reserve for people. The
  guard fails open when there is no reading.
- Unmapped package names are logged with a counter. This log is both the abuse signal and
  the product backlog.

---

## Routing note

The card lives at `/{owner}/{repo}/{file}` where `file` is `{style}-{theme}.png` — for
example `tiles-dark.png` — plus the legacy `card-{theme}.png`, which is pinned to one
named style forever so an embedded badge can never restyle itself (ADR-0029). Owner is a
root-level dynamic segment, which collides with any future site route.

**Only a style with a renderer has a URL.** `{style}` must be in `SERVED_STYLES`, not
merely in `CARD_STYLES`: `tags-dark.png` 404s until Tags is drawn, rather than serving
another style's pixels under a name that lies. This does not weaken I5 — a filename the
route does not recognise is not a card request, which is the same answer `tiles-light.jpg`
gets, and it is refused before any resolve, render or budget. ADR-0034.

Mitigations, both required:
1. A reserved-word deny list for `owner`: `api`, `_next`, `favicon.ico`, `robots.txt`,
   `sitemap.xml`, `about`, `docs`.
2. The site stays at exactly `/` and `/api/*`. Adding a second page means moving the card
   route under a prefix first.

---

## What this architecture deliberately does not do

- **No git clone.** Everything comes from the API and raw file fetches.
- **No AST parsing.** Regex and JSON/TOML parsing only.
- **No database.** KV is a cache; losing all of it costs latency, not data.
- **No queue.** Renders are fast enough to do inline. If they aren't, that is a Milestone 0
  failure and the fix is a pre-warm, not a queue.
- **No edge runtime.** `@resvg/resvg-js` is a native binary. Everything is CDN-cached
  anyway, so edge buys nothing. See ADR-0004.

## Scope and rules

The rules the ADRs cite, kept here so they hold for anyone working on the code.

**Out of scope**, not built, prototyped or accommodated for later: user accounts, saved
cards, private repos, comparison mode, an iframe embed, a public API, and any CMS for the
stack map. Styles are a fixed, curated set chosen in the URL (ADR-0029); there is no theme
editor and no user-supplied value. Analytics is bounded by ADR-0012: counters, a weekly
embed count and page views behind a secret, with no dashboard, funnels or third-party
product analytics.

**Rules for the code:**

- Never parse a lockfile. A dependency that only appears there is transitive, and noise.
- A detector is a pure function, `(fileContents, path) => RawSignal[]`, with no I/O.
  `paths.ts` takes `(paths)` because it reads presence, not contents.
- Every external boundary (URL input, GitHub responses, cache reads) is validated with Zod.
- Errors inside `lib/` are typed results, never thrown. Throwing is for programmer error.
- The card is inline styles inside Satori, which does not run Tailwind. The site uses
  Tailwind with the project's tokens only: no default colour, radius or shadow.
- Each contestable classification in `lib/stack-map/` carries a one-line note saying why.
- No new dependency without a stated reason. The surface is small on purpose; state
  libraries, query caches and animation libraries are not used.
- Tests run on committed fixtures, never the network.
