import { defineService, method } from "@get-bb/plugin";
import { z } from "zod";
import type { PoolProvider } from "./src/contracts.js";

export const pluginRouteMethod = "account-pool.v1.route";

export const ROUTED_APIS = {
  "anthropic-messages": "claude",
  "openai-codex-responses": "codex",
} as const satisfies Record<string, PoolProvider>;

export type RoutedApi = keyof typeof ROUTED_APIS;

const routedApiSchema = z.enum(
  Object.keys(ROUTED_APIS) as [RoutedApi, ...RoutedApi[]],
);

export const pluginRouteSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("routed"),
      baseUrl: z.string().url(),
      token: z.string().min(1),
    })
    .strict(),
  z.object({ kind: z.literal("unavailable") }).strict(),
]);
export type PluginRoute = z.infer<typeof pluginRouteSchema>;

export const PoolRoute = defineService(
  "account-pool/route",
  {
    route: method({
      input: z.object({ api: routedApiSchema }).strict(),
      output: pluginRouteSchema,
      description:
        "A route through the Account Pooler hub for a plugin that calls a model API from inside the bb server. Name the API: anthropic-messages is served at <baseUrl>/v1/messages by the pool's Claude accounts, openai-codex-responses at <baseUrl>/responses (HTTP, no WebSocket) by its Codex accounts. Routed gives the base URL and a bearer token that belongs to the calling plugin; the hub picks the pooled account for each request and signs it. Unavailable means routing is off for those accounts or none can serve. Only plugins may call it.",
      alias: { method: pluginRouteMethod, discoverable: true },
    }),
  },
  {
    description:
      "Account Pooler routes for plugins that call a provider's model API from inside the bb server.",
  },
);

export const PoolProviders = defineService(
  "account-pool/providers",
  {
    list: method({
      output: z.array(z.object({ provider: z.string().min(1) })),
      description:
        "The model providers a pool can route, by their id in pi's model catalog, such as zai. Being listed does not mean that an account can serve now.",
    }),
    route: method({
      input: z.object({ provider: z.string().min(1) }).strict(),
      output: pluginRouteSchema,
      description:
        "A route through the pool for one listed provider: one base URL for all of its chat APIs in pi's catalog, and a token. The harness puts this base URL in the place of the base URL of each model. The client of each API adds its own path and query to it and sends the token in the usual way of that API, which is not always a bearer token. The pool tells the APIs apart by the path. The token belongs to the calling plugin. Unavailable means that the provider is not listed, its routing is off, no account can serve, or the pool cannot serve all of these APIs. Only plugins may call it.",
    }),
  },
  {
    description:
      "More model providers of an account pool, beside Claude and ChatGPT of account-pool/route.",
  },
);
