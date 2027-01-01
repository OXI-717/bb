import { mkdtempSync, rmSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { zstdDecompressSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Api,
  type AssistantMessage,
  type Model,
  normalizeContext,
} from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatMetadata } from "@bb/model-catalog";
import { liveCatalog } from "../remote-catalog.js";
import { cacheLifetimeOf } from "../cache-lifetimes.js";
import { createEchoModels } from "../echo-model.js";
import { createAgentModels } from "../models.js";
import { definePlugin } from "@get-bb/plugin/server";
import { createFakePluginHost } from "@get-bb/plugin/bb-only/testing";
import { startPlugin } from "@get-bb/plugin/bb-only/testing";
import { fakeService } from "@get-bb/plugin/testing";
import { PoolProviders, PoolRoute } from "bb-plugin-account-pool/contract";
import {
  accountPoolFrom,
  type AccountPool,
  ACCOUNT_POOL_ROUTE_TTL_MS,
  accountPoolProviders,
  type AskAccountPool,
  isPooledProvider,
} from "./account-pool.js";
import { modelProviders } from "./providers.js";
import { createSignIns } from "./service.js";
import { createSignInStore } from "./store.js";

interface Seen {
  path: string | undefined;
  query: string;
  authorization: string | undefined;
  apiKey: string | undefined;
  googleKey: string | undefined;
  beta: string | undefined;
  accountId: string | undefined;
  sessionId: string | undefined;
  body: Record<string, unknown>;
}

const CLAUDE = "account-pool-claude";
const CODEX = "account-pool-codex";
const ZAI = "account-pool-zai";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function answerClaude(response: ServerResponse, model: string): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
  const send = (event: string, data: Record<string, unknown>): void => {
    response.write(
      `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`,
    );
  };
  send("message_start", {
    message: {
      id: "msg_pool",
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 3, output_tokens: 1 },
    },
  });
  send("content_block_start", {
    index: 0,
    content_block: { type: "text", text: "" },
  });
  send("content_block_delta", {
    index: 0,
    delta: { type: "text_delta", text: "pooled" },
  });
  send("content_block_stop", { index: 0 });
  send("message_delta", {
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 1 },
  });
  send("message_stop", {});
  response.end();
}

function answerCodex(response: ServerResponse): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
  const send = (data: Record<string, unknown>): void => {
    response.write(`data: ${JSON.stringify(data)}\n\n`);
  };
  const item = {
    type: "message",
    id: "msg_pool",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "pooled", annotations: [] }],
  };
  send({ type: "response.created", response: { id: "resp_pool" } });
  send({
    type: "response.output_item.added",
    output_index: 0,
    item: { ...item, status: "in_progress", content: [] },
  });
  send({
    type: "response.output_text.delta",
    output_index: 0,
    delta: "pooled",
  });
  send({ type: "response.output_item.done", output_index: 0, item });
  send({
    type: "response.completed",
    response: {
      id: "resp_pool",
      status: "completed",
      usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
    },
  });
  response.end();
}

function answerCompletions(response: ServerResponse): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
  const choices = [
    { index: 0, delta: { content: "pooled" }, finish_reason: "stop" },
  ];
  response.end(
    `data: ${JSON.stringify({ id: "chat_pool", object: "chat.completion.chunk", choices })}\n\ndata: [DONE]\n\n`,
  );
}

function answerGoogle(response: ServerResponse): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
  const candidates = [
    {
      index: 0,
      content: { role: "model", parts: [{ text: "pooled" }] },
      finishReason: "STOP",
    },
  ];
  response.end(`data: ${JSON.stringify({ candidates })}\n\n`);
}

async function readJson(
  request: IncomingMessage,
): Promise<Record<string, unknown>> {
  const raw = await readBody(request);
  const text =
    request.headers["content-encoding"] === "zstd"
      ? zstdDecompressSync(raw).toString("utf8")
      : raw.toString("utf8");
  return JSON.parse(text) as Record<string, unknown>;
}

async function fakePool(): Promise<{
  url: string;
  seen: Seen[];
  upgrades: string[];
}> {
  const seen: Seen[] = [];
  const upgrades: string[] = [];
  const server = http.createServer((request, response) => {
    void readJson(request).then((body) => {
      const { pathname: path, search: query } = new URL(
        request.url ?? "/",
        "http://pool",
      );
      seen.push({
        path,
        query,
        authorization: request.headers.authorization,
        apiKey: request.headers["x-api-key"] as string | undefined,
        googleKey: request.headers["x-goog-api-key"] as string | undefined,
        beta: request.headers["anthropic-beta"] as string | undefined,
        accountId: request.headers["chatgpt-account-id"] as string | undefined,
        sessionId: request.headers["session-id"] as string | undefined,
        body,
      });
      if (path.endsWith("/responses")) answerCodex(response);
      else if (path.endsWith("/chat/completions")) answerCompletions(response);
      else if (path.includes(":streamGenerateContent")) answerGoogle(response);
      else answerClaude(response, String(body.model));
    });
  });
  server.on("upgrade", (request, socket) => {
    upgrades.push(request.url ?? "/");
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/pool`, seen, upgrades };
}

function poolModels(id: string, ask: AskAccountPool, now = Date.now) {
  const directory = mkdtempSync(join(tmpdir(), "bb-harness-account-pool-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const store = createSignInStore({ directory, now });
  const provider = accountPoolProviders(modelProviders(), ask, now).find(
    (candidate) => candidate.id === id,
  );
  if (provider === undefined) throw new Error(`No ${id} provider.`);
  const { models, list } = createAgentModels({
    echo: createEchoModels().models,
    offerEcho: () => false,
    providers: () => [provider],
    store,
  });
  return { models, list, store, provider };
}

const login = async (
  provider: ReturnType<typeof poolModels>["provider"],
  signal = new AbortController().signal,
) =>
  provider.auth.oauth!.login({
    signal,
    prompt: async () => {
      throw new Error("The Account Pooler sign-in asked a question.");
    },
    notify: () => {},
  });

const hello = {
  systemPrompt: "Be brief.",
  messages: [
    { role: "user" as const, content: "Hello", timestamp: Date.now() },
  ],
};

describe("Account Pooler sign-in", () => {
  it("offers Claude and ChatGPT models marked as pooled subscriptions", () => {
    const apis = {
      [CLAUDE]: "anthropic-messages",
      [CODEX]: "openai-codex-responses",
    };
    for (const [id, api] of Object.entries(apis)) {
      const { provider } = poolModels(id, async () => ({ kind: "absent" }));
      const models = provider.getModels() as Model<Api>[];
      expect(models.length).toBeGreaterThan(0);
      for (const model of models) {
        expect(model.provider).toBe(id);
        expect(model.api).toBe(api);
        expect(model.compat).toMatchObject({ pooledSubscription: true });
      }
    }
  });

  it("keeps the cache lifetime of the same model signed in directly", () => {
    const direct = {
      [CLAUDE]: anthropicProvider(),
      [CODEX]: openaiCodexProvider(),
    };
    for (const [id, upstream] of Object.entries(direct)) {
      const { provider } = poolModels(id, async () => ({ kind: "absent" }));
      for (const model of provider.getModels() as Model<Api>[]) {
        const same = upstream
          .getModels()
          .find((entry) => entry.id === model.id);
        expect(cacheLifetimeOf(model)).toBeDefined();
        expect(cacheLifetimeOf(model)).toEqual(
          cacheLifetimeOf(same as Model<Api>),
        );
      }
    }
  });

  it("asks the pool for the provider's own accounts", async () => {
    const asked: string[] = [];
    for (const id of [CLAUDE, CODEX, ZAI]) {
      const { provider } = poolModels(id, async (upstreamId) => {
        asked.push(upstreamId);
        return {
          kind: "routed",
          baseUrl: "http://127.0.0.1:1/pool",
          token: "t",
        };
      });
      await login(provider);
    }
    expect(asked).toEqual(["anthropic", "openai-codex", "zai"]);
  });

  it("says what to do when the pool is off or cannot serve", async () => {
    const off = poolModels(CLAUDE, async () => ({ kind: "absent" }));
    await expect(login(off.provider)).rejects.toThrow(
      /Account Pooler plugin is not on/u,
    );
    const claude = poolModels(CLAUDE, async () => ({ kind: "unavailable" }));
    await expect(login(claude.provider)).rejects.toThrow(
      /no Claude account that can take requests/u,
    );
    const codex = poolModels(CODEX, async () => ({ kind: "unavailable" }));
    await expect(login(codex.provider)).rejects.toThrow(
      /no Codex account that can take requests/u,
    );
  });

  it("sends a Claude request to the pool with its token and the subscription shape", async () => {
    const pool = await fakePool();
    const { models, store, provider } = poolModels(CLAUDE, async () => ({
      kind: "routed",
      baseUrl: pool.url,
      token: "pool-token",
    }));
    await store.put(CLAUDE, await login(provider));
    const model = provider.getModels()[0] as Model<Api>;
    const reply = await models
      .streamSimple(model, hello, {
        sessionId: "conversation-one",
        cacheRetention: "long",
      })
      .result();
    expect(reply.errorMessage).toBeUndefined();
    expect(reply.content).toEqual([{ type: "text", text: "pooled" }]);
    expect(pool.seen).toHaveLength(1);
    const [request] = pool.seen;
    expect(request?.path).toBe("/pool/v1/messages");
    expect(request?.authorization).toBe("Bearer pool-token");
    expect(request?.apiKey).toBeUndefined();
    expect(request?.beta).toContain("oauth-2025-04-20");
    expect(request?.body.metadata).toEqual({
      user_id: JSON.stringify({ session_id: "conversation-one" }),
    });
    expect(request?.body.system).toEqual([
      expect.objectContaining({
        text: "You are Claude Code, Anthropic's official CLI for Claude.",
      }),
      expect.objectContaining({
        text: "Be brief.",
        cache_control: { type: "ephemeral", ttl: "1h" },
      }),
    ]);
  });

  it("streams a newly published model through the existing pool route", async () => {
    const pool = await fakePool();
    const live = liveCatalog();
    const directory = mkdtempSync(join(tmpdir(), "bb-pool-catalog-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const signIns = createSignIns({
      directory,
      agentName: "bb",
      log: () => {},
      wrapProvider: live.wrap,
      accountPool: {
        serves: async () => ["anthropic"],
        ask: async () => ({
          kind: "routed",
          baseUrl: pool.url,
          token: "pool-token",
        }),
      },
    });
    cleanups.push(() => signIns.dispose());
    const provider = signIns.providers().find((p) => p.id === CLAUDE)!;
    await signIns.store.put(CLAUDE, await login(provider));
    const agent = createAgentModels({
      echo: createEchoModels().models,
      offerEcho: () => false,
      providers: signIns.providers,
      store: signIns.store,
    });
    const base = chatMetadata.parse(provider.getModels()[0]);
    const extra = { ...base, id: "claude-bb-example", name: "BB example" };
    live.replace({
      version: 1,
      piVersion: "1.12.0",
      groups: [
        {
          provider: "anthropic",
          api: "anthropic-messages",
          models: [base, extra],
        },
      ],
      disabled: [],
    });
    const choice = agent.settingsFor({ model: CLAUDE + "/" + extra.id });
    const model = agent.models.getModel(
      choice.model.provider,
      choice.model.modelId,
    )!;
    const reply = await agent.models.streamSimple(model, hello, {}).result();
    expect(reply.content).toEqual([{ type: "text", text: "pooled" }]);
    expect(pool.seen[0]).toMatchObject({
      path: "/pool/v1/messages",
      authorization: "Bearer pool-token",
      body: { model: extra.id },
    });
  });

  it("sends a ChatGPT request to the pool over SSE, pinned to the conversation", async () => {
    const pool = await fakePool();
    const { models, store, provider } = poolModels(CODEX, async () => ({
      kind: "routed",
      baseUrl: `${pool.url}/v1`,
      token: "pool-token",
    }));
    await store.put(CODEX, await login(provider));
    const model = provider.getModels()[0] as Model<Api>;
    const reply = await models
      .streamSimple(model, hello, { sessionId: "conversation-two" })
      .result();
    expect(reply.errorMessage).toBeUndefined();
    expect(reply.content).toEqual([
      expect.objectContaining({ type: "text", text: "pooled" }),
    ]);
    expect(pool.upgrades).toEqual([]);
    expect(pool.seen).toHaveLength(1);
    const [request] = pool.seen;
    expect(request?.path).toBe("/pool/v1/responses");
    expect(request?.authorization).toBe("Bearer pool-token");
    expect(request?.accountId).toBeUndefined();
    expect(request?.sessionId).toBe("conversation-two");
    expect(request?.body).toMatchObject({
      model: model.id,
      prompt_cache_key: "conversation-two",
      stream: true,
    });
  });

  it.each([
    {
      api: "openai-completions",
      path: "/pool/chat/completions",
      query: "",
      header: "authorization",
    },
    {
      api: "openai-responses",
      path: "/pool/responses",
      query: "",
      header: "authorization",
    },
    {
      api: "anthropic-messages",
      path: "/pool/v1/messages",
      query: "?beta=true",
      header: "apiKey",
    },
    {
      api: "google-generative-ai",
      path: "/pool/models/{model}:streamGenerateContent",
      query: "?alt=sse",
      header: "googleKey",
    },
  ] as const)(
    "sends $api of OpenCode Go to the pool, also after the route is renewed",
    async ({ api, path, query, header }) => {
      const pool = await fakePool();
      const tokens = ["first-token", "second-token", "third-token"];
      const { models, store, provider } = poolModels(
        "account-pool-opencode-go",
        async () => ({
          kind: "routed",
          baseUrl: pool.url,
          token: tokens.shift() ?? "spent",
        }),
      );
      const model = provider.getModels().find((one) => one.api === api)!;
      const expected = (token: string) => ({
        path: path.replace("{model}", model.id),
        query,
        authorization:
          header === "authorization" ? `Bearer ${token}` : undefined,
        apiKey: header === "apiKey" ? token : undefined,
        googleKey: header === "googleKey" ? token : undefined,
      });
      await store.put(provider.id, await login(provider));
      await models.streamSimple(model, hello).result();
      await models.complete(model, normalizeContext(hello));
      const stale = async () => {
        const saved = await store.read(provider.id);
        if (saved?.type !== "oauth") throw new Error("No saved sign-in.");
        await store.put(provider.id, { ...saved, expires: Date.now() - 1 });
      };
      await stale();
      const summary = await models.completeSimple(model, {
        messages: hello.messages,
      });
      expect(summary.content).toMatchObject([{ type: "text", text: "pooled" }]);
      await stale();
      await models.complete(model, normalizeContext(hello));
      expect(
        pool.seen.map(({ path, query, authorization, apiKey, googleKey }) => ({
          path,
          query,
          authorization,
          apiKey,
          googleKey,
        })),
      ).toEqual(
        ["first-token", "first-token", "second-token", "third-token"].map(
          expected,
        ),
      );
    },
  );

  it("keeps the earlier reasoning of the conversation, as the provider's own row does", async () => {
    const pool = await fakePool();
    const upstream = modelProviders().find(({ id }) => id === "opencode-go")!;
    const { models, list, store, provider } = poolModels(
      "account-pool-opencode-go",
      async () => ({ kind: "routed", baseUrl: pool.url, token: "pool-token" }),
    );
    await store.put(provider.id, await login(provider));
    list();
    const requests = [
      { api: "anthropic-messages", path: "/pool/v1/messages" },
      { api: "openai-completions", path: "/pool/chat/completions" },
    ];
    for (const { api, path } of requests) {
      const own = upstream.getModels().find((model) => model.api === api)!;
      const earlier: AssistantMessage = {
        role: "assistant",
        api,
        provider: upstream.id,
        model: own.id,
        content: [
          { type: "thinking", thinking: "Hm.", thinkingSignature: "reasoning" },
          { type: "text", text: "Hello." },
        ],
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: Date.now(),
      };
      const context = {
        ...hello,
        messages: [...hello.messages, earlier, ...hello.messages],
      };
      pool.seen.length = 0;
      await upstream
        .streamSimple(
          { ...own, baseUrl: pool.url },
          normalizeContext(context),
          { apiKey: "own-key" },
        )
        .result();
      const model = provider.getModels().find(({ id }) => id === own.id)!;
      expect(model.provider).toBe(provider.id);
      const reply = await models.completeSimple(model, context, {});
      expect(reply.content).toEqual([{ type: "text", text: "pooled" }]);
      const [direct, pooled] = pool.seen;
      expect(pool.seen).toHaveLength(2);
      expect(pooled?.path).toBe(path);
      expect(pooled?.body).toEqual(direct?.body);
      expect(JSON.stringify(pooled)).toContain("pool-token");
    }
  });

  it("sends every API of every pooled provider only to the pool", async () => {
    vi.stubEnv("AZURE_OPENAI_BASE_URL", "https://own.openai.azure.com");
    cleanups.push(() => void vi.unstubAllEnvs());
    const sent: URL[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      sent.push(new URL(input instanceof Request ? input.url : input));
      return Response.json({ error: { message: "no" } }, { status: 400 });
    });
    cleanups.push(() => void vi.unstubAllGlobals());
    const directory = mkdtempSync(join(tmpdir(), "bb-harness-account-pool-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = createSignInStore({ directory });
    const providers = accountPoolProviders(modelProviders(), async () => ({
      kind: "routed",
      baseUrl: "http://pool.test/pool",
      token: "pool-token",
    }));
    const { models, list } = createAgentModels({
      echo: createEchoModels().models,
      offerEcho: () => false,
      providers: () => providers,
      store,
    });
    const ids = providers.map(({ id }) => id);
    expect(ids).not.toContain("account-pool-azure");
    expect(ids).not.toContain("account-pool-google-ai-ultra");
    const paths = new Map<string, Set<string>>();
    for (const provider of providers) {
      expect(provider.refreshModels).toBeUndefined();
      await store.put(provider.id, await login(provider));
      list();
      const apis = new Set(provider.getModels().map(({ api }) => api));
      expect(apis.size, provider.id).toBeGreaterThan(0);
      for (const api of apis) {
        const model = provider.getModels().find((one) => one.api === api)!;
        sent.length = 0;
        const options = { transport: "sse" as const, maxRetries: 0 };
        await models.completeSimple(model, hello, options);
        await models.complete(model, normalizeContext(hello), options);
        expect(sent, `${provider.id} ${api}`).toHaveLength(2);
        for (const url of sent) {
          expect(url.origin, `${provider.id} ${api}`).toBe("http://pool.test");
          const path = decodeURIComponent(url.pathname);
          const found = paths.get(api) ?? new Set();
          paths.set(api, found.add(path.replace(model.id, "{model}")));
        }
      }
    }
    expect(
      Object.fromEntries([...paths].map(([api, found]) => [api, [...found]])),
    ).toEqual({
      "anthropic-messages": ["/pool/v1/messages"],
      "openai-codex-responses": ["/pool/responses"],
      "openai-completions": ["/pool/chat/completions"],
      "openai-responses": ["/pool/responses"],
      "google-generative-ai": ["/pool/models/{model}:streamGenerateContent"],
      "mistral-conversations": ["/pool/v1/chat/completions"],
    });
  });

  it("asks the pool again once the route has run out", async () => {
    const pool = await fakePool();
    const tokens = ["first-token", "second-token"];
    const stale = Date.now() - ACCOUNT_POOL_ROUTE_TTL_MS - 1;
    const { models, store, provider } = poolModels(
      CLAUDE,
      async () => ({
        kind: "routed",
        baseUrl: pool.url,
        token: tokens.shift() ?? "spent",
      }),
      () => (tokens.length === 1 ? stale : Date.now()),
    );
    await store.put(CLAUDE, await login(provider));
    const model = provider.getModels()[0] as Model<Api>;
    await models.streamSimple(model, { messages: hello.messages }).result();
    expect(pool.seen.map((request) => request.authorization)).toEqual([
      "Bearer second-token",
    ]);
  });
});

describe("Account Pooler rows in the sign-in list", () => {
  it("shows the providers the pool serves, by their own ids, and those signed in", async () => {
    const directory = mkdtempSync(join(tmpdir(), "bb-harness-account-pool-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    let served: string[] = [];
    const signIns = createSignIns({
      directory,
      agentName: "bb harness",
      log: () => {},
      accountPool: {
        ask: async () => ({ kind: "unavailable" }),
        serves: async () => served,
      },
    });
    cleanups.push(() => signIns.dispose());
    const pooledRows = async () =>
      (await signIns.listed()).filter(({ id }) => isPooledProvider(id));
    const ids = async () => (await pooledRows()).map(({ id }) => id);
    expect(await ids()).toEqual([]);
    served = ["claude", "codex", "account-pool-zai", "unknown"];
    expect(await ids()).toEqual([]);
    served = ["zai", "typesafe", "anthropic", "openai-codex", "zai"];
    expect(await ids()).toEqual([CLAUDE, CODEX, ZAI]);
    for (const id of [CLAUDE, ZAI]) {
      await signIns.store.put(id, {
        type: "oauth",
        access: "pool-token",
        refresh: "",
        expires: Date.now() + ACCOUNT_POOL_ROUTE_TTL_MS,
      });
    }
    served = [];
    expect(
      (await pooledRows()).map(({ id, signIn }) => [id, signIn?.subscription]),
    ).toEqual([
      [CLAUDE, true],
      [ZAI, false],
    ]);
  });
});

async function startedPool() {
  let pool!: AccountPool;
  const started = await startPlugin(
    definePlugin({
      optional: [PoolProviders, PoolRoute],
      apply(ctx) {
        pool = accountPoolFrom(ctx);
      },
    }),
    { bb: createFakePluginHost({ pluginId: "bb--harness" }).bb },
  );
  cleanups.push(() => started.stop());
  return { pool, started };
}

const routed = (baseUrl: string, token: string) =>
  ({ kind: "routed", baseUrl, token }) as const;

it("follows a route-only pool as it is turned on and off", async () => {
  const { pool, started } = await startedPool();
  expect(await pool.serves()).toEqual([]);
  expect(await pool.ask("anthropic")).toEqual({ kind: "absent" });
  const asked: string[] = [];
  started.offer(
    fakeService(PoolRoute, {
      route({ api }) {
        asked.push(api);
        return { kind: "unavailable" };
      },
    }),
  );
  expect(await pool.serves()).toEqual(["anthropic", "openai-codex"]);
  expect(await pool.ask("anthropic")).toEqual({ kind: "unavailable" });
  expect(await pool.ask("openai-codex")).toEqual({ kind: "unavailable" });
  expect(asked).toEqual(["anthropic-messages", "openai-codex-responses"]);
  expect(await pool.ask("zai")).toEqual({ kind: "absent" });
  started.withdraw(PoolRoute);
  expect(await pool.serves()).toEqual([]);
});

it("keeps Claude with the pool of account-pool/route beside another pool's providers", async () => {
  const { pool, started } = await startedPool();
  const chosen = await fakePool();
  const other = await fakePool();
  started.offer(
    fakeService(PoolRoute, { route: () => routed(chosen.url, "chosen") }),
  );
  started.offer(
    fakeService(PoolProviders, {
      list: () => [{ provider: "anthropic" }, { provider: "zai" }],
      route: () => routed(other.url, "other"),
    }),
  );
  const claude = poolModels(CLAUDE, pool.ask);
  const model = claude.provider.getModels()[0] as Model<Api>;
  const renewed = async () => {
    await claude.store.put(CLAUDE, {
      type: "oauth",
      access: "kept",
      refresh: "",
      expires: 1,
      baseUrl: "http://127.0.0.1:1/gone",
    });
    await claude.models.streamSimple(model, hello, {}).result();
  };
  await renewed();
  expect(chosen.seen.map((request) => request.authorization)).toEqual([
    "Bearer chosen",
  ]);
  expect(other.seen).toEqual([]);
  expect(await pool.ask("zai")).toEqual(routed(other.url, "other"));
  started.withdraw(PoolRoute);
  await renewed();
  expect(chosen.seen).toHaveLength(1);
  expect(other.seen.map((request) => request.authorization)).toEqual([
    "Bearer other",
  ]);
  expect(await claude.store.read(CLAUDE)).toMatchObject({ baseUrl: other.url });
});

it("keeps Claude and ChatGPT when the list of other providers fails", async () => {
  const { pool, started } = await startedPool();
  started.offer(
    fakeService(PoolRoute, { route: () => ({ kind: "unavailable" }) }),
  );
  started.offer(
    fakeService(PoolProviders, {
      list: () => {
        throw new Error("The pool is not ready.");
      },
      route: () => ({ kind: "unavailable" }),
    }),
  );
  expect(await pool.serves()).toEqual(["anthropic", "openai-codex"]);
});
