import type { McpServer } from '@modelcontextprotocol/server';
import type { ToolServerLike } from '@chrischall/realty-core';
import { mintMeta, withMintMeta, type MintMeta } from '@chrischall/mcp-utils/mint';

/**
 * Context-group hints, published on each tool as `_meta.mint` (the mcp-host
 * context-groups contract, held in `@chrischall/mcp-utils/mint`).
 *
 * Compass is a listings search: every read needs a location, address or
 * listing the person names, so nothing here answers "what's new / due / on"
 * on its own and no tool is canonical; there is no listable set of the
 * person's subjects, so no tool declares `subject`.
 */
export const homeMeta = mintMeta('home');

/**
 * `server` as the `ToolServerLike` realty-core's calculator registrars take,
 * with `hint` merged into the `_meta` of the one tool they register.
 * realty-core's `registerMortgageTool` / `registerAffordabilityTool` take no
 * `_meta` option yet; this adapter goes once they do.
 */
export function withHint(server: McpServer, hint: MintMeta): ToolServerLike {
  return {
    registerTool: (name, config, handler) =>
      (server.registerTool as (n: string, c: unknown, h: unknown) => unknown)(
        name,
        { ...config, _meta: withMintMeta((config as { _meta?: Record<string, unknown> })._meta, hint) },
        handler
      ),
  };
}
