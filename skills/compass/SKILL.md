---
name: compass
description: Look up real-estate listings, property details, photos, price history, and resolve addresses on Compass via MCP. Triggers on phrases like "find homes on compass in", "compass property details for", "compass photos for", "compass price history for", "resolve this address on compass", "compare these compass listings", "what does compass say about", or any request involving Compass properties, prices, or comparisons. Requires compass-mcp installed and the ContextMint Bridge extension active (see Setup below).
---

# compass-mcp

MCP server for Compass — natural-language access to listings, property records, photos, price history, and address resolution. Routes every request through your signed-in compass.com tab via the ContextMint Bridge browser extension, so AWS WAF sees a real browser session instead of a Node process.

- **npm:** [npmjs.com/package/compass-mcp](https://www.npmjs.com/package/compass-mcp)
- **Source:** [github.com/chrischall/compass-mcp](https://github.com/chrischall/compass-mcp)

> ⚠️ Compass does not publish a public consumer API. Unlike portals with a JSON API surface, **compass.com is a server-rendered React app** — there are no `/api/...` data endpoints to call. Every tool extracts state from the inline scripts each page server-renders (`global.uc.sharedReactAppProps.initialResults` for search, `window.__INITIAL_DATA__.props.listingRelation.listing` for homedetails). Requests are dispatched through your own signed-in browser tab via the ContextMint Bridge extension. Use at your own discretion.

<!-- fleet:setup -->
## Setup

### Hosted (claude.ai connector)

Add `https://mcp.nullnet.app/c/<account>/compass/mcp` as a custom connector in claude.ai (Settings → Connectors), with your mcp-host account name for `<account>`. Nothing runs on your machine, but your browser does: the hosted server reaches Compass through your signed-in tab, so the ContextMint Bridge steps below still apply.

### Local (Claude Code, Claude Desktop, any MCP client)

Claude Desktop: install the `.mcpb` from the [releases](https://github.com/chrischall/compass-mcp/releases).

Anywhere else, add it to `.mcp.json` in your project (or `~/.claude.json`):

```json
{
  "mcpServers": {
    "compass": {
      "command": "npx",
      "args": ["-y", "compass-mcp"]
    }
  }
}
```

| Variable | Required | What |
| --- | --- | --- |
| `COMPASS_WS_PORT` | no | Override the fetchproxy WebSocket port (default 37149). |
| `COMPASS_COMMUNITIES_FILE` | no | Path to a JSON string-array of community names for feature extraction; overrides the built-in Lake Lure / mountain-NC default vocabulary. |

### Browser bridge (ContextMint Bridge)

Compass is reached through your own signed-in browser tab, so it needs the **ContextMint Bridge** extension (the renamed fetchproxy extension, same maintainer):

- **Install:** the Chrome Web Store and App Store listings (both as ContextMint Bridge) are not public yet. Until they are, install a build from [nullnet-app/contextmint-bridge releases](https://github.com/nullnet-app/contextmint-bridge/releases): for Chrome, verify the zip with `shasum -a 256 -c contextmint-bridge-chrome-<version>.zip.sha256` and load it unpacked (`chrome://extensions` → Developer mode → Load unpacked); for Safari, follow the bridge repo's README.
- **Sign in** to Compass in that browser and leave a tab open.
- **Pair once:** the first call prints an 8-digit pair code (`NNNN-NNNN`); check it matches the extension popup and approve. The approval persists.
- **Two browsers with the extension?** The other one prints a fresh pair code on every call while the call still succeeds. Do not approve those codes.
<!-- /fleet:setup -->

No API keys and no credentials: sign into compass.com in the bridged browser and leave the tab open.

## Tools

### Listing data (public)

- **`compass_search_properties`** — Search by location + filters (price band, beds/baths min, home type). Slugifies free-text into Compass's `/homes-for-sale/<slug>/<filters>/` URL routing and extracts the SSR listings array. Returns matching listings with price, beds/baths, sqft, address, and the Compass home URL.
- **`compass_get_property`** — Full record by `url` (a Compass homedetails URL or path) or `listing_id_sha` alone. When only the sha is supplied, the tool resolves the canonical path internally via the WAF-immune omnisuggest typeahead, then fetches the `/homedetails/<slug>/<sha>_lid/` page. Returns address, neighborhood, beds/baths, sqft, lot size, price + $/sqft, monthly charges, MLS status, amenities, schools, parcel number, listing agent, and `extracted_features` parsed from the description.
- **`compass_get_property_photos`** — Full photo gallery from `listing.media[]` — original + thumbnail URLs and pixel dimensions. Floorplans/other media gated behind `include_all_categories`.
- **`compass_get_price_history`** — Listing-history events (Listed / Sold / Pending / Price Change / Delisted) with date, price, status, MLS attribution. Returns both this-listing and prior-listing aggregates.
- **`compass_get_comparable_rentals`** — Nearby rental listings for a property: lifts the target's city/state/zip, then searches rentals in the same locality. Returns `rentals: []` (with target context) when none come back.
- **`compass_get_agent_listings`** — Other listings by the same agent, from `/agents/<slug>/` (active by default; closed deals via `include_closed`).

### Resolution & batch

- **`compass_get_by_address`** — Resolve a free-text street address to the canonical Compass URL, `listing_id_sha`, and `pid`. Walks the structured typeahead first (WAF-immune), then SSR fallbacks; verifies each candidate against the query before accepting. Returns `{ resolved: false, error }` rather than leaking a wrong URL.
- **`compass_resolve_addresses`** — Bulk version of `get_by_address` — concurrent server-side resolution of many addresses in one round trip, sharing the same rung walker and per-row error contract.
- **`compass_bulk_get`** — Unbounded structured fetch (up to 200 targets) by `url` or `listing_id_sha`. One row per target; per-target errors captured per-row. No summary table.
- **`compass_compare_properties`** — Fetch and align up to 25 properties side-by-side. Per-target errors captured per-row; an opt-in pivoted summary table via `include_summary`.
- All three batch tools share an overall deadline (~45s). A row still unsettled when it fires comes back `status: "pending", retryable: true` with a top-level `pending` count — not a miss; re-run just those rows.

### Local math (no network)

- **`compass_calculate_mortgage`** — PITI calculator. Provide home price, interest rate, optional down payment / taxes / insurance / HOA / PMI; returns a full monthly breakdown + total interest over the term.
- **`compass_calculate_affordability`** — Max purchase price under the 28/36 DTI rule from income, debts, down payment, and rates.

### Diagnostics & session

- **`compass_healthcheck`** — Round-trips a no-op request (`/robots.txt`) through the full bridge to confirm the WebSocket bridge is up, the extension is connected, and the signed-in tab is responsive — in one call.
- **`compass_register_session`** — Registers (or refreshes) a logical session keyed by account identity, so several signed-in accounts can be switched between.
- **`compass_get_session_context`** — Lists every registered session and the active one.
- **`compass_set_active_session`** — Flips which registered session answers future requests.

### Not yet supported

- **`compass_get_saved_homes`** / **`compass_get_saved_searches`** — Compass renders `/overview/favorites` and saved searches via an auth-scoped GraphQL endpoint that isn't reachable from a one-shot fetch. Both throw a clear "not yet supported" error today.

## Trigger examples

- "Find me 2-bedroom condos under $1.5M in Brooklyn on Compass" → `compass_search_properties`
- "What does Compass say about 42 Monroe St in Brooklyn?" → `compass_get_by_address` → `compass_get_property`
- "Show me the photos for that Compass listing" → `compass_get_property_photos`
- "Price history for this Compass home" → `compass_get_price_history`
- "Compare these three Compass listings" → `compass_compare_properties`
- "Monthly payment on a $500k home, 20% down, 6.5% rate" → `compass_calculate_mortgage`

<!-- fleet:context-groups -->
## In context groups

Compass is a member of the **home** group (mcp-host context groups): 17 of 18 tools carry `_meta.mint`; `compass_healthcheck` carries none.

- Nothing here answers **what's new** or **what's due** or **what's on**.
- Every other hinted tool, by intent:
  - **lookup:** `compass_search_properties`, `compass_get_property`, `compass_get_saved_homes`, `compass_get_saved_searches`, `compass_calculate_mortgage`, `compass_get_price_history`, `compass_compare_properties`, `compass_calculate_affordability`, `compass_get_property_photos`, `compass_get_by_address`, `compass_bulk_get`, `compass_resolve_addresses`, `compass_get_comparable_rentals`, `compass_get_agent_listings`
  - **other:** `compass_register_session`, `compass_set_active_session`, `compass_get_session_context`
- **Browser-bridged:** every call rides your signed-in tab through the ContextMint Bridge, so when the browser is closed (or the extension is not connected) the group answers that Compass needs your browser open, rather than an empty list.
<!-- /fleet:context-groups -->

- **No canonical reads.** Compass is a listings search: every read needs a location, address or listing the person names, so it answers no "what's new / due / on at home?" question by itself, and it declares no `subject` (there is no listable set of the person's homes or accounts).
- **Compound asks** reach it by name, not by intent: "anything new at home, and what's 12 Elm St listed at on Compass?" — the group answers the first half from its canonical members and routes the second to `compass_get_by_address` → `compass_get_property`.
- The calculators (`compass_calculate_mortgage` / `compass_calculate_affordability`) are local and still answer when the browser is closed.

## Gotchas

- **Sign-in required.** If the user isn't signed into compass.com in the bridged Chrome tab, network tools fail with `SessionNotAuthenticatedError`. Local-math tools work either way.
- **AWS WAF challenge.** Compass serves a WAF challenge to fresh sessions and 403s some SSR free-text paths. The address resolver routes through the WAF-immune omnisuggest typeahead to avoid it, and sha-only lookups use the WAF-immune `/listing/<sha>/view` redirect; solving a challenge in the Chrome tab once unblocks the SSR pages.
- **No write surface.** All tools are read-only — no saving homes/searches or submitting contact forms.
- **No market-report / Zestimate-history tool.** Compass doesn't expose region-level market data or a historical estimate series in its SSR blob, so there's no equivalent to a market-report tool.
- **Saved homes/searches are stubs.** See "Not yet supported" above.
