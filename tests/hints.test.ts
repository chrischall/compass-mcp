// Context-group hints (`_meta.mint`, the mcp-host context-groups contract),
// read off tools/list (see tests/_tools.ts). The contract rules come from the
// mcp-utils /test kit; the intent table below is this server's decision.
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { expectMintHintContract, listRegisteredTools, mintHintReport } from '@chrischall/mcp-utils/test';
import { homeMeta, withHint } from '../src/tools/hints.js';
import { servedTools } from './_tools.js';

/**
 * The intent every tool declares — this table is the assertion, so a new tool
 * cannot skip the decision. Compass is a listings search: nothing here answers
 * "what's new / due / on for me" without a location the person has not said,
 * so every read is a lookup and nothing is canonical. The session trio is
 * process-local bookkeeping, so it is `other`.
 */
const EXPECTED_BY_INTENT: Record<string, string[]> = {
  lookup: [
    'compass_search_properties',
    'compass_get_property',
    'compass_get_property_photos',
    'compass_get_price_history',
    'compass_compare_properties',
    'compass_bulk_get',
    'compass_get_comparable_rentals',
    'compass_get_saved_homes',
    'compass_get_saved_searches',
    'compass_calculate_mortgage',
    'compass_calculate_affordability',
    'compass_get_by_address',
    'compass_resolve_addresses',
    'compass_get_agent_listings',
  ],
  other: ['compass_get_session_context', 'compass_register_session', 'compass_set_active_session'],
};

const sorted = (r: Record<string, string[]>) =>
  Object.fromEntries(Object.entries(r).map(([k, v]) => [k, [...v].sort()]));

describe('_meta.mint on tools/list', () => {
  it('meets the host contract, all in the home domain', async () => {
    expectMintHintContract(await servedTools(), { prefix: 'compass', domain: 'home' });
  });

  it('declares the intent table, with no canonical read and no subject', async () => {
    const tools = await servedTools();
    const report = mintHintReport(tools, { prefix: 'compass' });
    expect(sorted(report.byIntent)).toEqual(sorted(EXPECTED_BY_INTENT));
    expect(report.canonical).toEqual([]);
    expect(tools.filter((t) => t._meta?.mint && 'subject' in (t._meta.mint as object)).map((t) => t.name)).toEqual([]);
  });

  it('the healthcheck joins no group', async () => {
    const hc = (await servedTools()).find((t) => t.name === 'compass_healthcheck');
    expect(hc?._meta?.mint).toBeUndefined();
  });

  it('gives the search the words a person says for it', async () => {
    const search = (await servedTools()).find((t) => t.name === 'compass_search_properties');
    expect((search?._meta?.mint as { aliases?: string[] }).aliases).toEqual(
      expect.arrayContaining(['homes for sale', 'listings'])
    );
  });
});

describe('withHint', () => {
  it('merges the hint into the _meta of the tool a realty-core registrar registers, keeping its other _meta', async () => {
    const [tool] = await listRegisteredTools((server) => {
      withHint(server, homeMeta('lookup')).registerTool(
        'named',
        { description: 'x', inputSchema: z.object({}), _meta: { other: 1 } } as never,
        async () => ({ content: [] })
      );
    });
    expect(tool?._meta).toEqual({ other: 1, mint: { domain: 'home', intent: 'lookup' } });
  });
});
