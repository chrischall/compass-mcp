// The full served `tools/list` (annotations, schemas, `_meta`), built from the
// same registrar list src/index.ts hands to runMcp — so the shared registrars
// (realty-core calculators, the mcp-utils session trio, the bridge
// healthcheck) are checked exactly as a client sees them.
import { vi } from 'vitest';
import { listRegisteredTools } from '@chrischall/mcp-utils/test';
import { createSessionRegistry } from '@chrischall/mcp-utils/session';
import type { CompassClient } from '../src/client.js';
import { registerSearchTools } from '../src/tools/search.js';
import { registerPropertyTools } from '../src/tools/properties.js';
import { registerSavedTools } from '../src/tools/saved.js';
import { registerMortgageTools } from '../src/tools/mortgage.js';
import { registerHistoryTools } from '../src/tools/history.js';
import { registerCompareTools } from '../src/tools/compare.js';
import { registerAffordabilityTools } from '../src/tools/affordability.js';
import { registerPhotosTools } from '../src/tools/photos.js';
import { registerHealthcheckTools } from '../src/tools/healthcheck.js';
import { registerByAddressTools } from '../src/tools/by-address.js';
import { registerBulkGetTools } from '../src/tools/bulk-get.js';
import { registerResolveAddressesTools } from '../src/tools/resolve-addresses.js';
import { registerSessionTools } from '../src/tools/session.js';
import { registerComparableRentalsTools } from '../src/tools/comparable-rentals.js';
import { registerAgentListingsTools } from '../src/tools/agent-listings.js';

export const mockClient = { fetchHtml: vi.fn(), fetchJson: vi.fn() } as unknown as CompassClient;

export function servedTools() {
  return listRegisteredTools([
    (s) => registerSearchTools(s, mockClient),
    (s) => registerPropertyTools(s, mockClient),
    (s) => registerSavedTools(s, mockClient),
    (s) => registerMortgageTools(s),
    (s) => registerHistoryTools(s, mockClient),
    (s) => registerCompareTools(s, mockClient),
    (s) => registerAffordabilityTools(s),
    (s) => registerPhotosTools(s, mockClient),
    (s) => registerHealthcheckTools(s, mockClient),
    (s) => registerByAddressTools(s, mockClient),
    (s) => registerBulkGetTools(s, mockClient),
    (s) => registerResolveAddressesTools(s, mockClient),
    (s) => registerSessionTools(s, createSessionRegistry()),
    (s) => registerComparableRentalsTools(s, mockClient),
    (s) => registerAgentListingsTools(s, mockClient),
  ]);
}
