import {
  findLastRootStoredTurnStarted,
  findLatestUnresolvedClientTurnRequestIdAfterSequence,
  listOpenTurnInputAcceptedRowsByThreadIds,
  listStoredClientTurnRequestRowsByKeys,
  type DbConnection,
  type StoredEventRow,
  type ThreadClientTurnRequestKey,
} from "@bb/db";
import {
  clientTurnRequestIdSchema,
  type TurnRequestEventData,
} from "@bb/domain";
import type { PluginAgentToolContext } from "@get-bb/plugin-sdk";
import { parseStoredEventPayload } from "../threads/thread-data.js";
import { parseStoredTurnRequestEvent } from "../threads/thread-events.js";

type TurnInput = PluginAgentToolContext["experimental_turn"]["input"];

interface ToolCallTurn {
  threadId: string;
  turnId: string;
  providerThreadId: string;
}

function readAcceptedRequestId(row: StoredEventRow) {
  try {
    const result = clientTurnRequestIdSchema.safeParse(
      parseStoredEventPayload(row).clientRequestId,
    );
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

function readRequest(row: StoredEventRow): TurnRequestEventData | null {
  try {
    return parseStoredTurnRequestEvent(row);
  } catch {
    return null;
  }
}

export function resolveToolCallTurnInput(
  db: DbConnection,
  { threadId, turnId, providerThreadId }: ToolCallTurn,
): TurnInput {
  const started = findLastRootStoredTurnStarted(db, { threadId });
  if (
    started?.turnId !== turnId ||
    findLatestUnresolvedClientTurnRequestIdAfterSequence(db, {
      threadId,
      afterSequence: started.sequence,
    }) !== null
  ) {
    return { kind: "unresolved" };
  }

  const receipts = listOpenTurnInputAcceptedRowsByThreadIds(db, {
    threadIds: [threadId],
  }).filter((row) => row.turnId === turnId);
  if (receipts.length === 0) return { kind: "unresolved" };

  const keys = new Map<string, ThreadClientTurnRequestKey>();
  for (const row of receipts) {
    const requestId = readAcceptedRequestId(row);
    if (requestId === null || row.providerThreadId !== providerThreadId) {
      return { kind: "unresolved" };
    }
    if (!keys.has(requestId)) {
      keys.set(requestId, {
        acceptedSequence: row.sequence,
        requestId,
        threadId,
      });
    }
  }

  const requests = listStoredClientTurnRequestRowsByKeys(db, {
    keys: [...keys.values()],
  });
  const first = requests[0];
  if (
    requests.length !== keys.size ||
    first === undefined ||
    first.sequence >= started.sequence
  ) {
    return { kind: "unresolved" };
  }

  let source: Pick<
    TurnRequestEventData,
    "initiator" | "senderThreadId"
  > | null = null;
  let mixed = false;
  for (const row of requests) {
    const request = readRequest(row);
    if (
      request === null ||
      request.retryOfRequestId !== undefined ||
      (request.inputGroups?.length ?? 0) > 1 ||
      (request.initiator === "user" && request.originPluginId !== undefined) ||
      (request.initiator === "agent" && request.senderThreadId === null)
    ) {
      return { kind: "unresolved" };
    }
    const { initiator, senderThreadId } = request;
    if (source === null) {
      source = { initiator, senderThreadId };
    } else if (
      initiator !== source.initiator ||
      senderThreadId !== source.senderThreadId
    ) {
      mixed = true;
    }
  }
  if (mixed) return { kind: "mixed" };
  return source === null
    ? { kind: "unresolved" }
    : { kind: "attributed", ...source };
}
