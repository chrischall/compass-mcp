import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import {
  FetchproxyBridgeDownError,
  FetchproxyTimeoutError,
} from '@chrischall/mcp-utils/fetchproxy';
import {
  addressMatch,
  FIRST_DIGIT_TO_STATES,
  normalizeAddressForCompare,
  SUFFIX_PAIRS,
} from '@chrischall/realty-core';
import { SessionNotAuthenticatedError, type CompassClient } from '../client.js';
import { viewArg, viewResponse } from '../view.js';
import { extractUc } from '../page-state.js';
import { extractPidFromUrl, locationToSlug } from '../url.js';
import { findLolResults } from './search.js';
import {
  OMNISUGGEST_AUTOCOMPLETE_PATH,
  buildAutocompleteBody,
  extractAddressCandidates,
  type OmnisuggestResponse,
} from './typeahead.js';
import { homeMeta } from './hints.js';

/**
 * `compass_get_by_address` — resolve a free-text street address to the
 * canonical Compass listing identifiers (URL, listing_id_sha, pid).
 *
 * Three-rung walker (issues #71, #78/#79). The shared
 * `resolveOneAddress` helper — also used by `compass_resolve_addresses`
 * per #68 parity — fires rungs in order:
 *
 *   0. typeahead — POST `/api/v3/omnisuggest/autocomplete` with the
 *      address as structured/joined `q` (issue #78/#79). This is the
 *      PRIMARY rung: compass.com runs AWS WAF and the SSR free-text
 *      paths the legacy rungs depend on return 403 to the bridge, so
 *      they surface zero candidates and the resolver used to report a
 *      false "no listing matched" for listings Compass actually has.
 *      The structured endpoint is not WAF-walled. Candidates carry an
 *      `id` (the `listingIdSHA`) plus a `text`/`subText` address that
 *      the #45 whole-token verifier checks. Tag `matched_via:
 *      "typeahead"`. Throws/empties fall through to the SSR rungs.
 *   1. freetext — `/homes-for-sale/?q=<query>` SSR. If the top
 *      candidate's subtitle-encoded address verifies against the query,
 *      lift its `listingIdSHA` + `pageLink` + `navigationPageLink`
 *      and tag `matched_via: "freetext"`. WAF-blocked today; kept as
 *      fallback in case it recovers.
 *   2. search_fallback — `/homes-for-sale/<locality-slug>/` SSR (first
 *      page only — `/page-N/` is dead, issue #87). Same address
 *      verifier. Fires only when the caller supplied enough locality
 *      (city/state, ZIP, etc.) to anchor on. Tag `matched_via:
 *      "search_fallback"`. Round-3 zillow corpus showed this rung
 *      carries rural/locality-mismatched addresses that the freetext
 *      rung silently misses.
 *
 * Match verification (issue #45). Compass's search degrades into a
 * far-away top hit when the local market has no match — pre-fix the
 * tool was happily returning resolved:true for those hits (e.g.
 * "126 Sleeping Bear Ln, Lake Lure, NC 28746" silently resolving to a
 * Charlotte condo). Every candidate on BOTH rungs is validated against
 * the query (case + abbreviation normalization, then whole-token
 * equality); if none match the tool returns resolved:false rather than
 * leak the wrong URL.
 *
 * Graceful degradation: when neither rung matches, the tool returns
 * `{ resolved: false, error: "no listing matched" }` rather than
 * throwing. The unified `get_property_canonical_links` umbrella tool
 * fans out across multiple per-site MCPs and needs each per-site
 * primitive to degrade quietly when its site has no match.
 *
 * URL stability: the `_pid/` URL (from `navigationPageLink`) is
 * preferred for stable references — sha URLs go stale on relisting
 * (see issue #27).
 */

export interface ByAddressInput {
  address: string;
  city?: string;
  state?: string;
  zip?: string;
}

/**
 * Compose the free-text query Compass's site search expects.
 * Whitespace is collapsed; missing optional fields are skipped.
 */
export function buildAddressQuery(input: ByAddressInput): string {
  const parts = [input.address, input.city, input.state, input.zip]
    .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    .map((p) => p.trim().replace(/\s+/g, ' '));
  return parts.join(' ').trim();
}

/**
 * Format the input address as a human-readable single line.
 * Mirrors Compass's `location.prettyAddress` shape (`Street, City,
 * State Zip`) so callers can store or display a canonical form.
 */
function formatAddressLine(input: ByAddressInput): string {
  const head = input.address.trim().replace(/\s+/g, ' ');
  const tail = [input.city, input.state, input.zip]
    .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    .map((p) => p.trim().replace(/\s+/g, ' '));
  if (tail.length === 0) return head;
  // "City, State Zip" — state+zip share a space; city separates with a comma.
  const cityPart = input.city ? input.city.trim() : '';
  const stateZip = [input.state, input.zip]
    .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    .join(' ');
  const tailJoined = [cityPart, stateZip].filter((p) => p.length > 0).join(', ');
  return tailJoined ? `${head}, ${tailJoined}` : head;
}

/**
 * Per-token street-suffix fold, derived from realty-core's canonical
 * `SUFFIX_PAIRS` (the source of `expandSuffix`). Maps every recognised
 * full-form suffix to its abbreviation so "Lane"/"Ln", "Street"/"St"
 * etc. canonicalize to a single token. Both directions are keyed under
 * their lowercase form so a token already in either form resolves.
 *
 * We can't use `expandSuffix` directly here: it only swaps the TRAILING
 * suffix of a street line, but the verifier compares whole tokens of a
 * candidate address whose suffix sits MID-string (before the city), so
 * the fold has to apply per-token regardless of position.
 */
const SUFFIX_FOLD: ReadonlyMap<string, string> = new Map(
  SUFFIX_PAIRS.flatMap(([abbr, full]) => [
    [abbr.toLowerCase(), abbr.toLowerCase()] as [string, string],
    [full.toLowerCase(), abbr.toLowerCase()] as [string, string],
  ])
);

/**
 * Normalize an address for whole-token comparison: lowercase, strip
 * punctuation, collapse whitespace (delegated to realty-core's
 * `normalizeAddressForCompare`), then fold each street-type token to its
 * canonical abbreviation via the cohort `SUFFIX_PAIRS`. Exported for
 * direct unit-testing.
 */
export function normalizeAddressForMatch(s: string | undefined): string {
  const base = normalizeAddressForCompare(s);
  if (!base) return '';
  return base
    .split(' ')
    .map((tok) => SUFFIX_FOLD.get(tok) ?? tok)
    .join(' ');
}

/**
 * Decide whether the candidate's address string actually matches the
 * caller's query.
 *
 * The street line goes through realty-core's cohort `addressMatch`
 * (fleet-audit#994) — the same policy zillow / redfin / homes / onehome
 * use: anchored house number, unit stripped from the query (a portal's
 * street line drops it) but a conflicting unit on both sides rejects,
 * directional / name-word gates, strict-majority token overlap. compass
 * additionally requires a house number at all (a bare street name
 * matches too aggressively).
 *
 * What stays compass-specific are the LOCALITY gates: a supplied `city`
 * must appear in full; a supplied `state`/`zip` need not appear —
 * Compass's card subtitles often drop the ZIP, and some listings drop the
 * state — but a candidate that carries a DIFFERENT state or ZIP is
 * rejected (fleet-audit#65: a `{address, state, zip}` row with no city
 * used to accept the same street in another state).
 *
 * Exported for direct unit-testing of the match policy.
 */
export function addressMatchesQuery(
  candidate: string | undefined,
  query: ByAddressInput
): boolean {
  const cand = normalizeAddressForMatch(candidate);
  if (!cand) return false;
  const candTokenSet = new Set(cand.split(' ').filter((t) => t.length > 0));
  const streetTokens = normalizeAddressForMatch(query.address)
    .split(' ')
    .filter((t) => t.length > 0);
  if (streetTokens.length === 0) return false;
  // Require at least one numeric token in the street — a street name
  // alone ("Main St") matches too aggressively.
  if (!streetTokens.some((t) => /\d/.test(t))) return false;
  if (!addressMatch(query.address, candidate ?? '').matched) return false;
  // If a city is given and the candidate has more than just the street
  // (i.e. there are extra tokens), require the city to be present too —
  // this is the gate that rejects the Charlotte-condo case where the
  // street numbers happen to overlap.
  if (query.city) {
    const cityTokens = normalizeAddressForMatch(query.city)
      .split(' ')
      .filter((t) => t.length > 0);
    if (cityTokens.length > 0 && !cityTokens.every((t) => candTokenSet.has(t))) {
      return false;
    }
  }
  const streetTokenSet = new Set(streetTokens);
  // ZIP gate: reject when the candidate carries a 5-digit ZIP token (the
  // street line's own tokens excluded, so a 5-digit house number never
  // counts) and none of them is the caller's ZIP. ZIP+4 on either side
  // compares on its leading five digits.
  const queryZip = /^\s*(\d{5})(?:-\d{4})?\s*$/.exec(query.zip ?? '')?.[1];
  if (queryZip) {
    const candZips = [...(candidate ?? '').matchAll(/\b(\d{5})(?:-\d{4})?\b/g)]
      .map((m) => m[1]!)
      .filter((z) => !streetTokenSet.has(z));
    if (candZips.length > 0 && !candZips.includes(queryZip)) return false;
  }
  // State gate: same shape. Only upper-case two-letter US state codes in
  // the candidate's LOCALITY count ("NC", not the "La" of "La Jolla"),
  // minus the query street line's own tokens (a "Ct" suffix). The
  // candidate's own street line — everything before its first comma —
  // never counts, so a street quadrant the caller did not type ("123
  // Main St NE, Washington") is not read as Nebraska (fleet-audit#991).
  // A comma-less candidate has no separable locality, so its quadrant
  // tokens are dropped instead.
  const queryState = query.state?.trim().toUpperCase();
  if (queryState && US_STATE_CODES.has(queryState)) {
    const raw = candidate ?? '';
    const comma = raw.indexOf(',');
    const locality =
      comma >= 0 ? raw.slice(comma + 1) : raw.replace(/\b(?:NE|NW|SE|SW)\b/g, ' ');
    const candStates = [...locality.matchAll(/\b[A-Z]{2}\b/g)]
      .map((m) => m[0])
      .filter(
        (t) => US_STATE_CODES.has(t) && !streetTokenSet.has(t.toLowerCase())
      );
    if (candStates.length > 0 && !candStates.includes(queryState)) return false;
  }
  return true;
}

/** Every US state/territory code realty-core's ZIP table knows about. */
const US_STATE_CODES: ReadonlySet<string> = new Set(
  Object.values(FIRST_DIGIT_TO_STATES).flatMap((set) => [...set])
);

/** Which rung produced a successful resolution. */
export type MatchedVia = 'typeahead' | 'freetext' | 'search_fallback';

interface ByAddressResolved {
  resolved: true;
  url: string;
  listing_id_sha?: string;
  pid?: string;
  address: string;
  matched_via: MatchedVia;
}

interface ByAddressUnresolved {
  resolved: false;
  error: string;
  address: string;
  /** Set when the lookup was blocked by a sign-in / AWS WAF challenge
   *  (fleet-audit#67) — NOT a genuine miss. */
  status?: 'auth_required';
  hint?: string;
}

type ByAddressResult = ByAddressResolved | ByAddressUnresolved;

interface RawListingLike {
  listingIdSHA?: string;
  pageLink?: string;
  navigationPageLink?: string;
  subtitles?: string[];
}

/**
 * Build the slug-rung path from caller-supplied locality. Compass's
 * `/homes-for-sale/<slug>/` routing accepts city/state, ZIP, or a bare
 * state segment. Returns null when the caller gave us nothing to anchor
 * on — in that case we skip the fallback rather than search the whole
 * country.
 *
 * Locality preference:
 *   1. `city, state` (e.g. "Lake Lure, NC" → "lake-lure-nc")
 *   2. `zip`         (e.g. "28746"        → "28746")
 *   3. `city`        (e.g. "Lake Lure"    → "lake-lure")
 *
 * State-only inputs deliberately skip this rung — slugging to bare
 * `nc` would fan out 5 pages of state-wide SSR fetches, and the
 * verifier (`addressMatchesQuery`) gates its city/zip checks on
 * presence, so a state-only query reduces to street-token equality
 * against every house in the state. Too thin a guard. (Matches the
 * homes-mcp #50 fix that dropped both city-only and state-only as
 * too-broad.)
 *
 * The slug rung deliberately omits a price band — that's the follow-up
 * in #70.
 */
export function buildFallbackSlugPath(
  input: ByAddressInput
): string | null {
  const { city, state, zip } = input;
  let locality: string | null = null;
  if (city && state) locality = `${city}, ${state}`;
  else if (zip) locality = zip;
  else if (city) locality = city;
  if (!locality) return null;
  const slug = locationToSlug(locality);
  if (!slug) return null;
  return `/homes-for-sale/${slug}/`;
}

/**
 * Find the first candidate whose subtitle-encoded address actually
 * matches the caller's query. Returns null when none match. The
 * #45/#55 silent-wrong-match guard runs here, so both the freetext rung
 * AND the slug-fallback rung get the same whole-token equality check.
 */
function findMatchingListing(
  entries: Array<{ listing?: RawListingLike } | undefined>,
  input: ByAddressInput
): RawListingLike | null {
  for (const entry of entries) {
    const l = entry?.listing;
    if (!l?.listingIdSHA) continue;
    const subtitleAddress = (l.subtitles ?? []).join(', ');
    if (addressMatchesQuery(subtitleAddress, input)) return l;
  }
  return null;
}

async function fetchListings(
  client: CompassClient,
  path: string
): Promise<Array<{ listing?: RawListingLike }>> {
  const html = await client.fetchHtml(path);
  const uc = extractUc(html);
  const lol = uc ? findLolResults(uc) : null;
  return (lol?.data ?? []) as Array<{ listing?: RawListingLike }>;
}

/**
 * `fetchListings` that tolerates a *content* failure on an SSR rung
 * (issue #86). compass.com runs AWS WAF; the free-text `?q=` SSR path
 * 403s the bridge (and `client.fetchHtml` raises a 403 / sign-in
 * interstitial error). That must NOT abort the resolve — the
 * search-backed slug rung has far better recall and has to stay
 * reachable. So a content failure here degrades to an empty candidate
 * list (fall through), while a TRANSPORT fault (timeout / bridge-down,
 * #85) is re-thrown so it can be classified as a retryable status
 * rather than masked as "this rung found nothing".
 */
async function fetchListingsTolerant(
  client: CompassClient,
  path: string,
  auth: AuthFaultTracker
): Promise<Array<{ listing?: RawListingLike }>> {
  try {
    return await fetchListings(client, path);
  } catch (e) {
    if (
      e instanceof FetchproxyTimeoutError ||
      e instanceof FetchproxyBridgeDownError
    ) {
      throw e;
    }
    // Still falls through (#86), but a sign-in / WAF-challenge fault is
    // remembered so a final miss can be reported as `auth_required`
    // rather than "no listing matched" (fleet-audit#67).
    if (e instanceof SessionNotAuthenticatedError) auth.ssr ??= e;
    // WAF 403 / sign-in interstitial / HTTP error / parse fault — treat
    // as "this rung surfaced nothing" and fall through to the next rung.
    return [];
  }
}

/**
 * Run the structured typeahead rung (issue #78/#79). POSTs the address
 * to Compass's omnisuggest autocomplete endpoint and shapes each
 * Addresses candidate into a `RawListingLike` so the shared
 * `findMatchingListing` verifier + `buildListingUrl` can consume it
 * unchanged. The candidate's `id` is the `listingIdSHA`; autocomplete
 * carries no `_pid/`, so we leave `navigationPageLink`/`pageLink` unset
 * and `buildListingUrl` falls back to the `_lid/` form.
 *
 * Returns null on a *content* failure (WAF 403, HTTP error, empty,
 * parse fault) so the caller falls through to the SSR rungs.
 *
 * Transport faults are different (issue #85). A `FetchproxyTimeoutError`
 * / `FetchproxyBridgeDownError` means we never got an answer from
 * Compass — collapsing that to "typeahead had nothing" (null → fall
 * through → SSR rungs that are WAF-walled → false "no listing matched")
 * is exactly the misclassification that produced the false "covers only
 * 4/60" conclusion. We re-throw those so `retryOnceOnTimeout` gets a
 * chance and, failing that, the per-row classifier surfaces a distinct
 * retryable `status: "timeout"` / `"bridge_down"` instead of a bare
 * `resolved: false`.
 */
async function fetchTypeaheadCandidates(
  client: CompassClient,
  input: ByAddressInput,
  auth: AuthFaultTracker
): Promise<Array<{ listing?: RawListingLike }> | null> {
  try {
    const resp = await client.fetchJson<OmnisuggestResponse>(
      OMNISUGGEST_AUTOCOMPLETE_PATH,
      // Read-only autocomplete POST: safe to re-send after a transport
      // timeout, so keep the cold-start retry fetchproxy 3.2 no longer
      // applies to non-GETs by default (chrischall/fleet-audit#312).
      {
        method: 'POST',
        body: buildAutocompleteBody(input),
        retryOnTimeout: true,
      }
    );
    const candidates = extractAddressCandidates(resp);
    if (candidates.length === 0) return null;
    return candidates.map((c) => ({
      listing: {
        listingIdSHA: c.id,
        // Combine text + subText into the subtitle array the verifier
        // reads (it joins them with ", ").
        subtitles: [c.text, c.subText].filter(
          (s): s is string => typeof s === 'string' && s.length > 0
        ),
      } satisfies RawListingLike,
    }));
  } catch (e) {
    // Transport faults must NOT be swallowed (#85) — a timeout/bridge-
    // down is "we never asked", not "Compass has nothing".
    if (
      e instanceof FetchproxyTimeoutError ||
      e instanceof FetchproxyBridgeDownError
    ) {
      throw e;
    }
    // The typeahead is not WAF-walled, so a sign-in / WAF-challenge
    // fault here means the bridge session itself is blocked
    // (fleet-audit#67). Still fall through — an SSR rung may answer —
    // but remember it for the final classification.
    auth.typeaheadAnswered = false;
    if (e instanceof SessionNotAuthenticatedError) auth.typeahead = e;
    return null;
  }
}

/**
 * Per-resolve record of sign-in / WAF-challenge faults (fleet-audit#67).
 * Every rung swallows content failures so the next rung can try, which
 * used to turn a blocked session into a false "no listing matched".
 */
interface AuthFaultTracker {
  /** False when the typeahead rung threw instead of answering. */
  typeaheadAnswered: boolean;
  typeahead?: SessionNotAuthenticatedError;
  ssr?: SessionNotAuthenticatedError;
}

/**
 * The auth fault that makes a miss untrustworthy, if any. A typeahead
 * auth fault always counts. An SSR one counts only when the typeahead
 * never answered: the SSR free-text path is routinely WAF-walled (#86),
 * so behind a working typeahead that wall is expected, not a blocked
 * session.
 */
function blockingAuthFault(
  auth: AuthFaultTracker
): SessionNotAuthenticatedError | undefined {
  return auth.typeahead ?? (auth.typeaheadAnswered ? undefined : auth.ssr);
}

/**
 * Shared rung walker used by both `compass_get_by_address` and
 * `compass_resolve_addresses`. Pins the parity contract from #68 —
 * both routes MUST go through this helper so the rung sequence,
 * match policy, and `matched_via` labeling can't drift.
 *
 * Rungs (in order):
 *   0. typeahead — POST `/api/v3/omnisuggest/autocomplete` (structured
 *      address) with `addressMatchesQuery` verify (#78/#79). PRIMARY.
 *   1. freetext — `/homes-for-sale/?q=<query>` with `addressMatchesQuery` verify
 *   2. search_fallback — `/homes-for-sale/<locality-slug>/` first page
 *      with the same verify (#71). `/page-N/` is dead (#87), so this
 *      rung fetches page 1 only.
 */
export async function resolveOneAddress(
  client: CompassClient,
  input: ByAddressInput
): Promise<
  | { resolved: true; listing: RawListingLike; matched_via: MatchedVia }
  | {
      resolved: false;
      error: string;
      status?: 'auth_required';
      hint?: string;
    }
> {
  const auth: AuthFaultTracker = { typeaheadAnswered: true };
  // Rung 0: structured typeahead (issue #78/#79) — the primary rung.
  // Routes around the AWS WAF that 403s the SSR ?q= path below.
  const typeaheadEntries = await fetchTypeaheadCandidates(client, input, auth);
  if (typeaheadEntries) {
    const typeaheadMatch = findMatchingListing(typeaheadEntries, input);
    if (typeaheadMatch) {
      return {
        resolved: true,
        listing: typeaheadMatch,
        matched_via: 'typeahead',
      };
    }
  }

  // Rung 1: free-text ?q= search. WAF-walled in production (403) — a
  // content failure here must fall through to the high-recall slug rung
  // (#86), not abort the resolve. `fetchListingsTolerant` swallows the
  // WAF 403 / sign-in error but still propagates a transport timeout
  // (#85).
  const query = buildAddressQuery(input);
  const freetextPath = `/homes-for-sale/?q=${encodeURIComponent(query)}`;
  const freetextEntries = await fetchListingsTolerant(
    client,
    freetextPath,
    auth
  );
  const freetextMatch = findMatchingListing(freetextEntries, input);
  if (freetextMatch) {
    return { resolved: true, listing: freetextMatch, matched_via: 'freetext' };
  }

  // Rung 2: slug-based search anchored on locality (#71). This is the
  // first-class, high-recall search rung (#86) — it must run even when
  // the free-text rung above 403s. Tolerant of content faults for the
  // same reason; transport faults still propagate (#85).
  //
  // Only the first SSR page is reachable (#87): `/page-N/` canonicalizes
  // back to page 1 and returns the identical `lolResults`, so walking
  // `page-2/`, `page-3/`, … just re-checks the same ~COMPASS_PAGE_SIZE
  // listings. We fetch page 1 once. Its ~41 listings give this rung its
  // recall; to find an address outside that page the caller must anchor
  // on a tighter locality (ZIP vs. city).
  const slugBasePath = buildFallbackSlugPath(input);
  if (slugBasePath) {
    const entries = await fetchListingsTolerant(client, slugBasePath, auth);
    const matched = findMatchingListing(entries, input);
    if (matched) {
      return {
        resolved: true,
        listing: matched,
        matched_via: 'search_fallback',
      };
    }
  }

  const authFault = blockingAuthFault(auth);
  if (authFault) {
    return {
      resolved: false,
      status: 'auth_required',
      error: authFault.message,
      ...(authFault.hint ? { hint: authFault.hint } : {}),
    };
  }
  return { resolved: false, error: 'no listing matched the address' };
}

const COMPASS_ORIGIN = 'https://www.compass.com';

/** Absolute-ize a Compass relative link (no-op if already absolute). */
function absoluteCompassUrl(link: string): string {
  return /^https?:/i.test(link) ? link : `${COMPASS_ORIGIN}${link}`;
}

/**
 * Build a Compass listing's absolute URL from whatever link fields the
 * listing carries. The single canonical URL ladder — every call site
 * (the `format()` `url` block, `buildPortalUrlHyperlink`, and
 * `buildListingUrl`) routes through this so the `_pid`/`_lid`/slug-less
 * fallback logic lives in exactly one place. Kept local because the
 * `_pid/` ↔ `_lid/` URL scheme is compass-specific.
 *
 * Two preference orders, both ending in the slug-less `/homedetails/
 * <sha>_lid/` last resort:
 *
 *   - `prefer: 'pid'` (default): the stable `_pid/` `navigationPageLink`
 *     first, then the slugged `pageLink` (issue #27 — sha URLs go stale
 *     on relisting, so stable references want the pid form).
 *   - `prefer: 'pageLink'`: the slugged `pageLink` (`_lid/`) first, then
 *     the `_pid/` `navigationPageLink` — the form `compass_get_property`
 *     returns as `url`, the right shape for *reading* the current
 *     listing record (issue #15).
 */
export function compassListingUrl(
  listing: RawListingLike,
  opts: { prefer?: 'pid' | 'pageLink' } = {}
): string {
  const ladder =
    opts.prefer === 'pageLink'
      ? [listing.pageLink, listing.navigationPageLink]
      : [listing.navigationPageLink, listing.pageLink];
  for (const link of ladder) {
    if (link) return absoluteCompassUrl(link);
  }
  return `${COMPASS_ORIGIN}/homedetails/${listing.listingIdSHA ?? ''}_lid/`;
}

/**
 * Translate a resolved listing into the canonical URL form. Prefers the
 * stable `_pid/` URL (issue #27) when present.
 */
export function buildListingUrl(listing: RawListingLike): string {
  return compassListingUrl(listing, { prefer: 'pid' });
}

export function registerByAddressTools(
  server: McpServer,
  client: CompassClient
): void {
  server.registerTool(
    'compass_get_by_address',
    {
      title: 'Resolve a Compass listing by street address',
      description:
        "Resolve a free-text street address to a Compass listing's canonical URL and identifiers in one call. Walks three rungs: first the structured typeahead `POST /api/v3/omnisuggest/autocomplete` (the primary rung — Compass's address-suggest API, which routes around the AWS WAF that 403s the SSR free-text path, issues #78/#79), then `/homes-for-sale/?q=<address>` (the free-text rung) and — when those return no verified match — a slug-based search at `/homes-for-sale/<city-state-or-zip>/` (the search-fallback rung, issue #71). Each candidate is verified against the query (case + street-type abbreviation normalization, then whole-token equality, issue #45) before being accepted. Returns `{ url, listing_id_sha, pid, address, resolved, matched_via }` where `matched_via` is `\"typeahead\"`, `\"freetext\"`, or `\"search_fallback\"` so callers can see which rung found the match. When no rung matches, returns `{ resolved: false, error: \"no listing matched\" }` rather than leaking a wrong URL. When the lookup was blocked by a sign-in / AWS WAF challenge instead, it returns `{ resolved: false, status: \"auth_required\", error, hint }` — NOT a miss: sign in to compass.com in the browser and retry. The `url` is the stable `_pid/` form when Compass provides a `navigationPageLink` (preferred for trackers/bookmarks — sha URLs go stale on relisting), falling back to the `_lid/` form otherwise. Read-only; safe to call repeatedly.",
      annotations: {
        title: 'Resolve a Compass listing by street address',
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      _meta: homeMeta('lookup', { aliases: ['address', 'look up an address'] }),
      inputSchema: z.object({
        view: viewArg(),
        address: z
          .string()
          .min(1)
          .describe('Street address line, e.g. "126 Sleeping Bear Ln".'),
        city: z.string().optional().describe('e.g. "Lake Lure"'),
        state: z
          .string()
          .optional()
          .describe('Two-letter state abbreviation, e.g. "NC"'),
        zip: z.string().optional().describe('ZIP code, e.g. "28746"'),
      }),
    },
    async (input) => {
      const addressLine = formatAddressLine(input);
      const outcome = await resolveOneAddress(client, input);
      if (!outcome.resolved) {
        const result: ByAddressUnresolved = {
          resolved: false,
          error: outcome.error,
          address: addressLine,
          ...(outcome.status
            ? { status: outcome.status, hint: outcome.hint }
            : {}),
        };
        return viewResponse(input.view, result);
      }
      const { listing, matched_via } = outcome;
      const result: ByAddressResolved = {
        resolved: true,
        url: buildListingUrl(listing),
        listing_id_sha: listing.listingIdSHA,
        pid: extractPidFromUrl(listing.navigationPageLink),
        address: addressLine,
        matched_via,
      };
      return viewResponse(input.view, result);
    }
  );
}

export type { ByAddressResult };
