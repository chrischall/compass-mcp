import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import {
  FetchproxyTimeoutError,
  FetchproxyBridgeDownError,
  FetchproxyProtocolError,
} from '@fetchproxy/server';
import type { CompassClient } from '../../src/client.js';
import { buildSummary, registerCompareTools } from '../../src/tools/compare.js';
import { createTestHarness, parseToolResult } from '@chrischall/mcp-utils/test';

const mockFetchHtml = vi.fn();
const mockFetchJson = vi.fn();
const mockClient = {
  fetchHtml: mockFetchHtml,
  fetchJson: mockFetchJson,
} as unknown as CompassClient;

let harness: Awaited<ReturnType<typeof createTestHarness>>;
beforeEach(() => vi.clearAllMocks());
afterAll(async () => {
  if (harness) await harness.close();
});

const htmlWith = (listing: unknown) => {
  const data = { props: { listingRelation: { listing } } };
  return `<html><script>window.__INITIAL_DATA__ = ${JSON.stringify(data)};</script></html>`;
};

describe('buildSummary', () => {
  it('aligns per-field values across rows + null-fills errors', () => {
    const rows = [
      {
        listing_id_sha: 'a',
        property: { url: 'u', address: '1 Main', price: 100, beds: 2 } as never,
      },
      { listing_id_sha: 'b', error: 'fetch failed' },
      {
        listing_id_sha: 'c',
        property: { url: 'u', address: '3 Main', price: 300, beds: 4 } as never,
      },
    ];
    const summary = buildSummary(rows);
    const price = summary.find((r) => r.field === 'price')!;
    expect(price.values).toEqual([100, null, 300]);
    const beds = summary.find((r) => r.field === 'beds')!;
    expect(beds.values).toEqual([2, null, 4]);
  });

  it('includes lot_size_acres in the summary, null-safe (#82)', () => {
    const rows = [
      {
        listing_id_sha: 'a',
        property: {
          url: 'u',
          lot_size_sqft: 45_738,
          lot_size_acres: 1.05,
        } as never,
      },
      {
        listing_id_sha: 'b',
        property: {
          url: 'v',
          // condo: no lot
          lot_size_acres: null,
        } as never,
      },
    ];
    const summary = buildSummary(rows);
    expect(summary.find((r) => r.field === 'lot_size_sqft')?.values).toEqual([
      45_738,
      null,
    ]);
    expect(summary.find((r) => r.field === 'lot_size_acres')?.values).toEqual([
      1.05,
      null,
    ]);
  });
});

describe('compass_compare_properties tool', () => {
  it('setup', async () => {
    harness = await createTestHarness((server) =>
      registerCompareTools(server, mockClient)
    );
  });

  it('runs concurrent fetches per target and aligns the summary', async () => {
    let n = 0;
    mockFetchHtml.mockImplementation(async () => {
      n++;
      return htmlWith({
        listingIdSHA: `id-${n}`,
        pageLink: `/h/${n}/`,
        location: { prettyAddress: `${n} Main` },
        size: { bedrooms: n, totalBathrooms: n },
        price: { lastKnown: n * 100_000, formatted: `$${n * 100}K` },
      });
    });

    const r = await harness.callTool('compass_compare_properties', {
      targets: [
        { url: '/homedetails/foo/a_lid/' },
        { url: '/homedetails/foo/b_lid/' },
        { url: '/homedetails/foo/c_lid/' },
      ],
    });
    expect(r.isError).toBeFalsy();
    const parsed = parseToolResult<{
      count: number;
      results: Array<{ property?: { price?: number } }>;
    }>(r);
    expect(parsed.count).toBe(3);
    expect(parsed.results.map((res) => res.property?.price)).toEqual([
      100_000, 200_000, 300_000,
    ]);
  });

  it('resolves sha-only targets internally and returns them alongside url targets', async () => {
    // Mixed batch: url-shaped target fetches normally; sha-only target
    // maps to `/listing/<sha>/view` (no omnisuggest call) and is fetched
    // directly — the bridge follows the 302 to the homedetails record.
    // Both succeed without the caller having to know the slug.
    mockFetchHtml.mockImplementation(async (path: string) => {
      return htmlWith({
        listingIdSHA: path.includes('good') ? 'good' : '2079240952806311449',
        pageLink: path,
        price: {
          lastKnown: path.includes('good') ? 1_000_000 : 2_000_000,
        },
      });
    });

    const r = await harness.callTool('compass_compare_properties', {
      targets: [
        { url: '/homedetails/foo/good_lid/' },
        { listing_id_sha: '2079240952806311449' },
      ],
    });
    expect(r.isError).toBeFalsy();
    // The sha target is fetched via its listing-view path; no omnisuggest.
    expect(mockFetchJson).not.toHaveBeenCalled();
    expect(mockFetchHtml.mock.calls.map((c) => c[0])).toContain(
      '/listing/2079240952806311449/view'
    );
    const parsed = parseToolResult<{
      results: Array<{ error?: string; property?: { price?: number } }>;
    }>(r);
    expect(parsed.results[0].property?.price).toBe(1_000_000);
    expect(parsed.results[0].error).toBeUndefined();
    expect(parsed.results[1].property?.price).toBe(2_000_000);
    expect(parsed.results[1].error).toBeUndefined();
  });

  it('omits summary by default — opt-in via include_summary (#39)', async () => {
    let n = 0;
    mockFetchHtml.mockImplementation(async () => {
      n++;
      return htmlWith({
        listingIdSHA: `id-${n}`,
        pageLink: `/h/${n}/`,
        location: { prettyAddress: `${n} Main` },
        price: { lastKnown: n * 100_000 },
      });
    });
    const r = await harness.callTool('compass_compare_properties', {
      targets: [
        { url: '/homedetails/foo/a_lid/' },
        { url: '/homedetails/foo/b_lid/' },
      ],
    });
    const parsed = parseToolResult<{ summary?: unknown; results: unknown[] }>(r);
    // Default behaviour: no summary. The pivoted table is redundant
    // with rows[].property.* and was ~30% of response weight per the
    // cross-MCP report — opt-in only.
    expect(parsed.summary).toBeUndefined();
    expect(parsed.results).toHaveLength(2);
  });

  it('returns summary when include_summary=true (#39)', async () => {
    let n = 0;
    mockFetchHtml.mockImplementation(async () => {
      n++;
      return htmlWith({
        listingIdSHA: `id-${n}`,
        pageLink: `/h/${n}/`,
        location: { prettyAddress: `${n} Main` },
        price: { lastKnown: n * 100_000 },
      });
    });
    const r = await harness.callTool('compass_compare_properties', {
      targets: [
        { url: '/homedetails/foo/a_lid/' },
        { url: '/homedetails/foo/b_lid/' },
      ],
      include_summary: true,
    });
    const parsed = parseToolResult<{
      summary?: Array<{ field: string; values: unknown[] }>;
    }>(r);
    expect(parsed.summary).toBeDefined();
    const price = parsed.summary!.find((r) => r.field === 'price')!;
    expect(price.values).toEqual([100_000, 200_000]);
  });

  it('accepts up to 25 targets — cap raised from 8 in #53', async () => {
    mockFetchHtml.mockImplementation(async () =>
      htmlWith({
        listingIdSHA: 'x',
        pageLink: '/x/x_lid/',
        price: { lastKnown: 1 },
      })
    );
    const r = await harness.callTool('compass_compare_properties', {
      targets: Array.from({ length: 25 }, (_, i) => ({
        url: `/homedetails/foo/x${i}_lid/`,
      })),
    });
    expect(r.isError).toBeFalsy();
    const parsed = parseToolResult<{ count: number; results: unknown[] }>(r);
    expect(parsed.count).toBe(25);
  });

  it('rejects more than 25 targets', async () => {
    const r = await harness.callTool('compass_compare_properties', {
      targets: Array.from({ length: 26 }, (_, i) => ({
        url: `/homedetails/foo/x${i}_lid/`,
      })),
    });
    expect(r.isError).toBeTruthy();
  });


  it('captures per-target errors without failing the whole call', async () => {
    let n = 0;
    mockFetchHtml.mockImplementation(async () => {
      n++;
      if (n === 2) throw new Error('boom');
      return htmlWith({
        listingIdSHA: `id-${n}`,
        pageLink: `/h/${n}/`,
        location: { prettyAddress: `${n} Main` },
        price: { lastKnown: 500_000, formatted: '$500K' },
      });
    });

    const r = await harness.callTool('compass_compare_properties', {
      targets: [
        { url: '/homedetails/foo/a_lid/' },
        { url: '/homedetails/foo/b_lid/' },
        { url: '/homedetails/foo/c_lid/' },
      ],
    });
    const parsed = parseToolResult<{
      results: Array<{ error?: string; property?: { price?: number } }>;
    }>(r);
    expect(parsed.results[0].property?.price).toBe(500_000);
    expect(parsed.results[1].error).toMatch(/boom/);
    expect(parsed.results[2].property?.price).toBe(500_000);
  });

  // Error-contract parity with `compass_bulk_get` / `compass_resolve_addresses`
  // (#73/#85). A post-`retryOnceOnTimeout` timeout / bridge-down is a
  // transport fault, NOT a genuine miss — it must surface a distinct,
  // retryable `status` via `classifyRowError`, the same way the other two
  // fan-out tools do.
  it('marks a per-row bridge timeout (after retry) as a retryable transport fault, not a miss', async () => {
    let n = 0;
    mockFetchHtml.mockImplementation(async () => {
      n++;
      // Target 2 times out on BOTH the initial call and the one-shot
      // retry, so `retryOnceOnTimeout` gives up and the row catch runs.
      if (n === 2 || n === 3) {
        throw new FetchproxyTimeoutError({ url: '/h/b_lid/', timeoutMs: 30_000 });
      }
      return htmlWith({
        listingIdSHA: `id-${n}`,
        pageLink: `/h/${n}/`,
        price: { lastKnown: 500_000 },
      });
    });
    const r = await harness.callTool('compass_compare_properties', {
      targets: [
        { url: '/homedetails/foo/a_lid/' },
        { url: '/homedetails/foo/b_lid/' },
      ],
    });
    const parsed = parseToolResult<{
      results: Array<{
        property?: { price?: number };
        error?: string;
        status?: string;
        retryable?: boolean;
      }>;
    }>(r);
    expect(parsed.results[0].property?.price).toBe(500_000);
    expect(parsed.results[1].status).toBe('timeout');
    expect(parsed.results[1].retryable).toBe(true);
    expect(parsed.results[1].error).toMatch(/timeout after retry/);
    expect(parsed.results[1].property).toBeUndefined();
  });

  it('marks a per-row bridge-down as a retryable transport fault', async () => {
    mockFetchHtml.mockImplementation(async () => {
      throw new FetchproxyBridgeDownError({
        originalError: 'service worker offline',
        op: 'fetch',
        url: '/h/a_lid/',
      });
    });
    const r = await harness.callTool('compass_compare_properties', {
      targets: [
        { url: '/homedetails/foo/a_lid/' },
        { url: '/homedetails/foo/b_lid/' },
      ],
    });
    const parsed = parseToolResult<{
      results: Array<{ error?: string; status?: string; retryable?: boolean }>;
    }>(r);
    expect(parsed.results[0].status).toBe('bridge_down');
    expect(parsed.results[0].retryable).toBe(true);
    expect(parsed.results[0].error).toMatch(/bridge unreachable/);
  });

  it('classifies a genuine miss as a NON-retryable error kind (cohort row envelope, fleet-audit#1091)', async () => {
    let n = 0;
    mockFetchHtml.mockImplementation(async () => {
      n++;
      if (n === 1) throw new FetchproxyProtocolError('no signed-in tab');
      throw new Error('__INITIAL_DATA__.props.listingRelation.listing missing');
    });
    const r = await harness.callTool('compass_compare_properties', {
      targets: [
        { url: '/homedetails/foo/a_lid/' },
        { url: '/homedetails/foo/b_lid/' },
      ],
    });
    const parsed = parseToolResult<{
      results: Array<{ error?: string; status?: string; retryable?: boolean }>;
    }>(r);
    // protocol → its own kind, not retryable (a real miss, not a blip)
    expect(parsed.results[0].error).toBe('no signed-in tab');
    expect(parsed.results[0]).toMatchObject({ status: 'protocol', error_kind: 'protocol', retryable: false });
    // genuine miss (plain Error) → message preserved, kind `other`, not retryable
    expect(parsed.results[1].error).toMatch(/listing missing/);
    expect(parsed.results[1]).toMatchObject({ status: 'other', error_kind: 'other', retryable: false });
    // Envelope counts.
    expect(parseToolResult<{ ok: number; errored: number }>(r)).toMatchObject({ ok: 0, errored: 2 });
  });
});

// fleet-audit#927: overall deadline + pending rows (see bulk-get).
describe('compass_compare_properties overall deadline (fleet-audit#927)', () => {
  const fetchHtml = vi.fn();
  const client = { fetchHtml } as unknown as CompassClient;
  let h: Awaited<ReturnType<typeof createTestHarness>>;
  afterAll(async () => {
    if (h) await h.close();
  });

  it('setup', async () => {
    h = await createTestHarness((server) =>
      registerCompareTools(server, client, { overallDeadlineMs: 60 })
    );
  });

  it('returns completed rows plus a retryable pending row when one target hangs', async () => {
    fetchHtml.mockImplementation(async (path: string) => {
      if (path.includes('b_lid')) return new Promise<string>(() => {});
      return htmlWith({
        listingIdSHA: 'id-a',
        pageLink: '/h/a/',
        price: { lastKnown: 250_000 },
      });
    });
    const r = await h.callTool('compass_compare_properties', {
      targets: [
        { url: '/homedetails/foo/a_lid/' },
        { url: '/homedetails/foo/b_lid/' },
      ],
      include_summary: true,
    });
    expect(r.isError).toBeFalsy();
    const parsed = parseToolResult<{
      count: number;
      pending?: number;
      summary?: Array<{ field: string; values: unknown[] }>;
      results: Array<{
        url?: string;
        property?: { price?: number };
        status?: string;
        retryable?: boolean;
        error?: string;
      }>;
    }>(r);
    expect(parsed.count).toBe(2);
    expect(parsed.pending).toBe(1);
    expect(parsed.results[0].property?.price).toBe(250_000);
    expect(parsed.results[1]).toMatchObject({
      url: '/homedetails/foo/b_lid/',
      status: 'pending',
      retryable: true,
    });
    expect(parsed.results[1].error).toMatch(/deadline/i);
    const price = parsed.summary?.find((s) => s.field === 'price');
    expect(price?.values).toEqual([250_000, null]);
  });

  it('stops dialling the bridge for abandoned rows once the deadline fires', async () => {
    fetchHtml.mockImplementation(
      () =>
        new Promise<string>((resolve) =>
          setTimeout(
            () => resolve(htmlWith({ listingIdSHA: 'x', pageLink: '/h/x/' })),
            150
          )
        )
    );
    const targets = Array.from({ length: 10 }, (_, i) => ({
      url: `/homedetails/foo/${i}_lid/`,
    }));
    const r = await h.callTool('compass_compare_properties', { targets });
    const parsed = parseToolResult<{ pending?: number }>(r);
    expect(parsed.pending).toBe(10);
    const callsAtReturn = fetchHtml.mock.calls.length;
    await new Promise((res) => setTimeout(res, 400));
    expect(fetchHtml.mock.calls.length).toBe(callsAtReturn);
  });
});
