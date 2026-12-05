// Smoke test for the full tool surface. Verifies every compass_* tool is
// registered and visible over the MCP wire — catches "forgot to wire it
// up in index.ts" mistakes that the per-tool tests miss.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerSearchTools } from '../src/tools/search.js';
import { registerPropertyTools } from '../src/tools/properties.js';
import { registerSavedTools } from '../src/tools/saved.js';
import { registerHistoryTools } from '../src/tools/history.js';
import { registerCompareTools } from '../src/tools/compare.js';
import { registerPhotosTools } from '../src/tools/photos.js';
import { registerByAddressTools } from '../src/tools/by-address.js';
import { registerAgentListingsTools } from '../src/tools/agent-listings.js';
import { registerComparableRentalsTools } from '../src/tools/comparable-rentals.js';
import { registerBulkGetTools } from '../src/tools/bulk-get.js';
import { createTestHarness } from '@chrischall/mcp-utils/test';
import { mockClient, servedTools } from './_tools.js';

const EXPECTED_TOOLS = [
  'compass_search_properties',
  'compass_get_property',
  'compass_get_property_photos',
  'compass_get_price_history',
  'compass_compare_properties',
  'compass_get_saved_homes',
  'compass_get_saved_searches',
  'compass_calculate_mortgage',
  'compass_calculate_affordability',
  'compass_healthcheck',
  'compass_get_by_address',
  'compass_get_agent_listings',
  'compass_bulk_get',
  'compass_resolve_addresses',
  'compass_get_comparable_rentals',
  'compass_register_session',
  'compass_set_active_session',
  'compass_get_session_context',
];

const ROOT = join(import.meta.dirname, '..');

describe('tool registration', () => {
  it('registers every advertised compass_* tool', async () => {
    const names = (await servedTools()).map((t) => t.name).sort();
    expect(names).toEqual([...EXPECTED_TOOLS].sort());
  });
});

// The manifest and README rosters are checked in packaging.test.ts.
describe('manifest.json and skill', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8')) as {
    description: string;
    tools: { name: string; description: string }[];
  };

  // fleet-audit#1227: the skill must list every served tool too, or a reader
  // cannot discover the bulk resolver or the diagnostic healthcheck.
  it('skills/compass/SKILL.md names every registered tool', () => {
    const skill = readFileSync(join(ROOT, 'skills', 'compass', 'SKILL.md'), 'utf8');
    expect(EXPECTED_TOOLS.filter((t) => !skill.includes(`\`${t}\``))).toEqual([]);
  });

  it('promises no feature the server lacks', () => {
    expect(manifest.description).not.toMatch(/market report/i);
    expect(JSON.stringify(manifest.tools)).not.toMatch(/property_id\+listing_id/);
  });
});

// fleet-audit#384: these strings go straight to the model. The sha path
// is a direct `/listing/<sha>/view` fetch (no site-search round trip), and
// the package version is not something the saved-tools error should pin.
describe('tool descriptions', () => {
  it('no sha parameter claims a site-search slug lookup', async () => {
    const h = await createTestHarness((server) => {
      registerPropertyTools(server, mockClient);
      registerHistoryTools(server, mockClient);
      registerPhotosTools(server, mockClient);
      registerCompareTools(server, mockClient);
      registerComparableRentalsTools(server, mockClient);
    });
    try {
      const { tools } = await h.client.listTools();
      const stale = tools
        .filter((t) => /site search|slug is resolved internally/i.test(JSON.stringify(t)))
        .map((t) => t.name);
      expect(stale).toEqual([]);
      for (const t of tools) {
        const sha = JSON.stringify(
          (t.inputSchema as { properties?: Record<string, unknown> }).properties
        );
        expect(sha, t.name).toMatch(/\/listing\/<sha>\/view/);
      }
    } finally {
      await h.close();
    }
  });

  it('the saved-tools error does not hard-code a package version', async () => {
    const h = await createTestHarness((server) => registerSavedTools(server, mockClient));
    try {
      const r = await h.callTool('compass_get_saved_homes', {});
      const text = (r.content[0] as { text: string }).text;
      expect(text).not.toMatch(/\d+\.\d+\.\d+/);
      expect(text).toMatch(/doesn['’]t yet wire up saved listings/);
    } finally {
      await h.close();
    }
  });
});

// fleet-audit#385: every read tool that returns Compass listing payloads
// takes the fleet `view` arg. compass_get_property_photos is exempt by
// design (its product IS the gallery — see src/view.ts).
describe('view convention', () => {
  it('every listing read tool declares `view`, and photos does not', async () => {
    const h = await createTestHarness((server) => {
      registerSearchTools(server, mockClient);
      registerPropertyTools(server, mockClient);
      registerHistoryTools(server, mockClient);
      registerCompareTools(server, mockClient);
      registerPhotosTools(server, mockClient);
      registerByAddressTools(server, mockClient);
      registerAgentListingsTools(server, mockClient);
      registerBulkGetTools(server, mockClient);
      registerComparableRentalsTools(server, mockClient);
    });
    try {
      const { tools } = await h.client.listTools();
      const hasView = (name: string) => {
        const t = tools.find((x) => x.name === name)!;
        return 'view' in ((t.inputSchema as { properties?: object }).properties ?? {});
      };
      const missing = [
        'compass_search_properties',
        'compass_get_property',
        'compass_get_price_history',
        'compass_compare_properties',
        'compass_get_by_address',
        'compass_get_agent_listings',
        'compass_bulk_get',
        'compass_get_comparable_rentals',
      ].filter((n) => !hasView(n));
      expect(missing).toEqual([]);
      expect(hasView('compass_get_property_photos')).toBe(false);
    } finally {
      await h.close();
    }
  });
});
