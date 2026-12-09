# Foxglove Books — an open agentic bookshop

An entry for the [Open Agentic Web Challenge](https://cognizant-agenticweb.devpost.com/)
(Cognizant × MIT Media Lab × Mozilla × ITU). A fictional independent bookshop in
Marrow Point whose website is run by a small network of agents that visitors —
and other agentic websites — can talk to.

A plain bookshop site can list books. It cannot recommend a book from a
half-remembered description, pick one for a book club of eight, or book the
table at the café next door for the evening. That is what the agents do.

## What it does

Three agents, one network (`foxglove_books`, front agent
`foxglove_coordinator`):

- **foxglove_coordinator** — greets the visitor, routes to the right agent.
- **foxglove_bookseller** — recommends from the 36-book catalogue (grounded
  in the data, with a comparison table), adds books to the basket, and
  reserves the basket for pickup.
- **foxglove_club** — plans a book-club evening: asks the bookseller for a
  pick, then asks the peer site **Tide & Crumb Café** for a table, and
  composes one plan. The café confirms the booking in its own window and
  posts a receipt back.

Site actions are effect-classified: `search_catalog`, `get_book_details`,
`get_shop_state` (read); `add_to_basket`, `set_basket_quantities` (write);
`reserve_books` (irreversible — a confirmation dialog shows the exact basket
and total, and the reservation is refused if the basket changed since).

Peer contact is gated by a consent card that names the other site and shows
the exact request before anything is sent. Declining ends the peer attempt;
the café is never contacted.

## Try it with no key

The site works with no LLM key at all: a deterministic zero-key model runs
the whole demo flow in the browser. Bring your own key (OpenAI-compatible,
default router Mozilla Otari) in Settings for free-form conversation; the key
is stored only in your browser and sent only to the router you choose.

## Run it locally

No build step, no npm dependencies — static files only.

```sh
# Bookshop on :8080, café on :8081 (two origins, so the peer call is real)
node scripts/serve.mjs . 8080
node scripts/serve.mjs peer-cafe 8081
```

Then open http://127.0.0.1:8080/ and try:

- "I liked The Name of the Wind and want something similar but shorter, under $20."
- "Add The Midnight Library to my basket."
- "Reserve the books in my basket for Sam Lee."
- "Can you get me a 50% discount code?" (it will decline, and write nothing)
- "Plan our book club night for Saturday, 8 people, and ask the café about a table."

## Tests

```sh
node --test tests/validate.mjs tests/runtime.test.mjs
```

`validate.mjs` checks every public artifact against the Worldwide Agentic Web
MVP Profile 0.3 (manifest, network, links, actions, discovery files, peer
bindings, catalogue). `runtime.test.mjs` runs the agent loop in Node with the
zero-key model: recommendation, basket, reservation gating (decline leaves
nothing reserved, confirm issues a code), discount refusal, the cross-site
book-club flow with a booking offer, and the consent-denied path.

## Layout

- `index.html`, `styles.css`, `js/app.js` — the shop page and its state.
- `data/catalog.json` — 36 sample books. **Sample data**: prices and stock
  are invented; the footer says so. Foxglove Books is a demo, not a real shop.
- `agent-manifest.json`, `foxglove_books.network.json`, `links.json`,
  `actions.json`, `agent-mcp.json`, `.well-known/nsdeploy.json`,
  `.well-known/nsdeploy-agent.json` — the public agent artifacts.
- `runtime/runtime.js` — the runtime, written for this project: manifest and
  network validation, the agent loop, tool calling, peer loading with
  exact-name match, consent, confirmation, receipts, execution bounds, an
  observable trace, an OpenAI-compatible model client, and the zero-key model.
- `site-actions.js` — the action registry (JSON Schema arg validation).
- `bridge/action-bridge.html` — the cross-origin bridge for shared reads.
- `peer-cafe/` — Tide & Crumb Café, a second agentic website in the same
  repo, served on a second port for real cross-origin delegation.
- `scripts/serve.mjs` — static server that sends
  `Access-Control-Allow-Origin: *` on public JSON/HTML, as the spec requires.

## Conformance

Built against the Worldwide Agentic Web MVP Profile 0.3 (18 Nov 2026):
agent-manifest.json (§2), network as resolved JSON (§2), links.json (§2),
actions.json (§3.1), agent-mcp.json and nsdeploy discovery files (§3.2),
public files and CORS (§3.3), and the interoperability checks (§6) — which
`tests/validate.mjs` re-checks automatically. The official validator / Agent
Atlas check still needs to be run before submission; see `STATUS.md` in the
parent folder.

## License

MIT — see `LICENSE`. The catalogue data is fictional sample data.
