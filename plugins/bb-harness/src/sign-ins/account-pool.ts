import type {
  Api,
  Credential,
  Model,
  OAuthAuth,
  OAuthCredential,
  ProviderStreams,
  Transport,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICodexResponsesApi } from "@earendil-works/pi-ai/api/openai-codex-responses.lazy";
import { createProvider, type Provider } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import type { Client } from "@get-bb/plugin";
import type { ServerContext } from "@get-bb/plugin/server";
import {
  PoolProviders,
  PoolRoute,
  type PluginRoute,
} from "bb-plugin-account-pool/contract";
import { z } from "zod";
import { accountProvider } from "./accounts.js";

export const ACCOUNT_POOL_ROUTE_TTL_MS = 10 * 60 * 1_000;
const ROUTE_TIMEOUT_MS = 10_000;
const POOLED_PREFIX = "account-pool-";
const NOT_POOLED: ReadonlySet<string> = new Set(["azure", "google-ai-ultra"]);

export type PooledApi = "anthropic-messages" | "openai-codex-responses";

export const ACCOUNT_POOL_PROVIDER = {
  claude: "account-pool-claude",
  codex: "account-pool-codex",
} as const;

export interface AccountPoolRequestOptions {
  metadata?: { user_id: string };
  transport?: Transport;
}

interface PooledProvider {
  id: string;
  upstreamId: string;
  api: PooledApi;
  name: string;
  accounts: string;
  upstream: () => Provider;
  streams: () => ProviderStreams;
  requestOptions: (
    sessionId: string | undefined,
  ) => AccountPoolRequestOptions | undefined;
}

const POOLED: readonly PooledProvider[] = [
  {
    id: ACCOUNT_POOL_PROVIDER.claude,
    upstreamId: "anthropic",
    api: "anthropic-messages",
    name: "Claude through Account Pooler",
    accounts: "Claude",
    upstream: anthropicProvider,
    streams: anthropicMessagesApi,
    requestOptions: (sessionId) =>
      sessionId === undefined
        ? undefined
        : { metadata: { user_id: JSON.stringify({ session_id: sessionId }) } },
  },
  {
    id: ACCOUNT_POOL_PROVIDER.codex,
    upstreamId: "openai-codex",
    api: "openai-codex-responses",
    name: "ChatGPT through Account Pooler",
    accounts: "Codex",
    upstream: openaiCodexProvider,
    streams: openAICodexResponsesApi,
    requestOptions: () => ({ transport: "sse" }),
  },
];

export function isPooledProvider(providerId: string): boolean {
  return providerId.startsWith(POOLED_PREFIX);
}

export function upstreamIdOf(providerId: string): string {
  if (!isPooledProvider(providerId)) return providerId;
  return (
    POOLED.find(({ id }) => id === providerId)?.upstreamId ??
    providerId.slice(POOLED_PREFIX.length)
  );
}

export type AccountPoolRoute = PluginRoute | { kind: "absent" };

export type AskAccountPool = (
  upstreamId: string,
  signal?: AbortSignal,
) => Promise<AccountPoolRoute>;

export interface AccountPool {
  ask: AskAccountPool;
  serves: () => Promise<readonly string[]>;
}

export function accountPoolFrom(
  ctx: Pick<
    ServerContext<
      readonly [],
      readonly [],
      readonly [typeof PoolProviders, typeof PoolRoute]
    >,
    "inject"
  >,
): AccountPool {
  let pool: Client<typeof PoolRoute> | null = null;
  ctx.inject([PoolRoute], ({ accountPoolRoute }) => {
    pool = accountPoolRoute;
    return () => {
      pool = null;
    };
  });
  let more: Client<typeof PoolProviders> | null = null;
  ctx.inject([PoolProviders], ({ accountPoolProviders: found }) => {
    more = found;
    return () => {
      more = null;
    };
  });
  const ask: AskAccountPool = async (upstreamId, signal) => {
    const timeout = AbortSignal.timeout(ROUTE_TIMEOUT_MS);
    const options = {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    };
    const api = POOLED.find((entry) => entry.upstreamId === upstreamId)?.api;
    if (pool !== null && api !== undefined) return pool.route({ api }, options);
    if (more === null) return { kind: "absent" };
    return more.route({ provider: upstreamId }, options);
  };
  const serves = async () => {
    const listed = await more
      ?.list({ signal: AbortSignal.timeout(ROUTE_TIMEOUT_MS) })
      .catch(() => []);
    return [
      ...(pool === null ? [] : POOLED.map(({ upstreamId }) => upstreamId)),
      ...(listed ?? []).map(({ provider }) => provider),
    ];
  };
  return { ask, serves };
}

const credentialRouteSchema = z.object({ baseUrl: z.string().url() });

export function accountPoolBaseUrl(credential: Credential): string | undefined {
  const parsed = credentialRouteSchema.safeParse(credential);
  return parsed.success ? parsed.data.baseUrl : undefined;
}

type PooledAccounts = Pick<PooledProvider, "upstreamId" | "accounts">;

function routedCredential(
  pooled: PooledAccounts,
  ask: AskAccountPool,
  now: () => number,
): (signal?: AbortSignal) => Promise<OAuthCredential> {
  return async (signal) => {
    const route = await ask(pooled.upstreamId, signal);
    if (route.kind === "absent") {
      throw new Error(
        "The Account Pooler plugin is not on. Turn it on under Settings, Plugins, then sign in again.",
      );
    }
    if (route.kind === "unavailable") {
      throw new Error(
        `The Account Pooler has no ${pooled.accounts} account that can take requests, or its ${pooled.accounts} routing is off. Add or turn on an account under Settings, Plugins, Account Pooler.`,
      );
    }
    return {
      type: "oauth",
      access: route.token,
      refresh: "",
      expires: now() + ACCOUNT_POOL_ROUTE_TTL_MS,
      baseUrl: route.baseUrl,
    };
  };
}

function accountPoolAuth(
  pooled: PooledAccounts,
  ask: AskAccountPool,
  now: () => number,
  isSubscription: boolean,
): OAuthAuth {
  const routed = routedCredential(pooled, ask, now);
  return {
    name: "Account Pooler",
    isSubscription,
    loginLabel: `Use the Account Pooler's ${pooled.accounts} accounts`,
    login: (interaction) => routed(interaction.signal),
    refresh: (_credential, signal) => routed(signal),
    toAuth: async (credential) => ({
      apiKey: credential.access,
      baseUrl: credentialRouteSchema.parse(credential).baseUrl,
    }),
  };
}

export function accountPoolRequestOptions(
  model: Pick<Model<Api>, "provider">,
  sessionId: string | undefined,
): AccountPoolRequestOptions | undefined {
  return POOLED.find((entry) => entry.id === model.provider)?.requestOptions(
    sessionId,
  );
}

function pooledProvider(
  pooled: PooledProvider,
  ask: AskAccountPool,
  now: () => number,
): Provider {
  const upstream = pooled.upstream();
  return createProvider({
    id: pooled.id,
    name: pooled.name,
    baseUrl: upstream.baseUrl,
    auth: { oauth: accountPoolAuth(pooled, ask, now, true) },
    models: upstream
      .getModels()
      .filter((model) => model.api === pooled.api)
      .map((model) => ({
        ...model,
        provider: pooled.id,
        compat: { ...model.compat, pooledSubscription: true },
      })),
    api: pooled.streams(),
  });
}

export function accountPoolProviders(
  upstreams: readonly Provider[],
  ask: AskAccountPool,
  now: () => number = Date.now,
): Provider[] {
  const subscriptions = new Set(POOLED.map(({ upstreamId }) => upstreamId));
  return [
    ...POOLED.map((pooled) => pooledProvider(pooled, ask, now)),
    ...upstreams
      .filter(({ id }) => !subscriptions.has(id) && !NOT_POOLED.has(id))
      .filter((upstream) => upstream.getModels().length > 0)
      .map((upstream) => {
        const accounts = { upstreamId: upstream.id, accounts: upstream.name };
        return {
          ...accountProvider(
            upstream,
            `${POOLED_PREFIX}${upstream.id}`,
            `${upstream.name} through Account Pooler`,
          ),
          auth: { oauth: accountPoolAuth(accounts, ask, now, false) },
        };
      }),
  ];
}
