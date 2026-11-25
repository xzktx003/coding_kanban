interface ReadContextOptions {
  context(): Promise<{ scope: string; namespace: string; daemonIdentity?: string }>;
  call(method: string, params: Record<string, unknown>): Promise<any>;
}

export interface NativeSessionReadObservation {
  scope: string;
  account: string;
  daemonIdentity?: string;
  revision: string;
  firstUnread: string | null;
  turns: Array<{ id: string; status: string }>;
}

export type NativeSessionReadResult = NativeSessionReadObservation | {
  reason: "state-changed" | "account-changed" | "native-unavailable" | "reply-unverified";
};

const terminalStatuses = new Set(["completed", "failed", "interrupted"]);
const READ_PAGE_SIZE = 16;
const READ_PAGE_LIMIT = 2;

// Reject oversized responses even when the runtime omits Content-Length or
// returns tool bodies in an old protocol. Nothing from this read is streamed
// to the browser or cached.
export async function readNativeManagementJson(response: Response) {
  const maxBytes = 64 * 1024;
  if (!response.body || !response.ok ||
      Number(response.headers.get("content-length")) > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw new Error("原生已读状态读取失败");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) throw new Error("原生已读状态超过读取预算");
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, length).toString("utf8"));
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function readState(metadata: any, threadId: string) {
  const value = metadata?.readState;
  if (metadata?.thread?.id !== threadId || typeof value?.revision !== "string" ||
      !value.revision || value.revision.length > 512)
    return null;
  const position = value.firstUnread;
  if (position === null) return { revision: value.revision as string, firstUnread: null };
  if (position?.type === "threadStart")
    return { revision: value.revision as string, firstUnread: "threadStart" };
  if (position?.type === "turn" && typeof position.turnId === "string" && position.turnId.length <= 512)
    return { revision: value.revision as string, firstUnread: `turn:${position.turnId}` };
  return null;
}

function sameScope(before: Awaited<ReturnType<ReadContextOptions["context"]>>, after: typeof before) {
  return before.scope === after.scope && before.namespace === after.namespace &&
    before.daemonIdentity === after.daemonIdentity;
}

/** Only terminal turns witnessed on these contiguous native pages can be read. */
export function observedReadReplies(observation: NativeSessionReadObservation): ReadonlySet<string> {
  const { firstUnread, turns } = observation;
  const boundary = firstUnread === null ? -1
    : turns.findIndex(turn => `turn:${turn.id}` === firstUnread);
  if (firstUnread !== null && boundary < 0) return new Set();
  return new Set(turns.slice(boundary + 1).filter(turn => terminalStatuses.has(turn.status)).map(turn => turn.id));
}

/** Small readback for an existing journal record, never a new write token. */
export async function observeSessionReadState(
  options: ReadContextOptions, threadId: string, replyIds: readonly string[],
): Promise<NativeSessionReadResult> {
  const before = await options.context();
  const first = readState(await options.call("thread/metadata", { threadId }), threadId);
  if (!first) return { reason: "native-unavailable" };
  const turns: NativeSessionReadObservation["turns"] = [];
  const remaining = new Set(replyIds);
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let foundBoundary = !first.firstUnread?.startsWith("turn:");
  if (first.firstUnread !== "threadStart") for (let i = 0; i < READ_PAGE_LIMIT; i++) {
    const page = await options.call("thread/turns/list", {
      threadId, limit: READ_PAGE_SIZE, sortDirection: "desc", itemsView: "notLoaded",
      ...(cursor ? { cursor } : {}),
    });
    if (!Array.isArray(page?.data) || page.data.length > READ_PAGE_SIZE)
      return { reason: "reply-unverified" };
    for (const turn of page.data) {
      if (typeof turn?.id !== "string" || !turn.id || turn.id.length > 512 ||
          typeof turn.status !== "string" || seen.has(turn.id))
        return { reason: "reply-unverified" };
      turns.push({ id: turn.id, status: turn.status });
      seen.add(turn.id);
      remaining.delete(turn.id);
      foundBoundary ||= first.firstUnread === `turn:${turn.id}`;
    }
    if (remaining.size === 0 && foundBoundary) break;
    const next = page.nextCursor;
    if (typeof next !== "string" || !next) break;
    if (next.length > 2048 || cursors.has(next) || page.data.length === 0)
      return { reason: "reply-unverified" };
    cursors.add(next);
    cursor = next;
  }
  const last = readState(await options.call("thread/metadata", { threadId }), threadId);
  const after = await options.context();
  if (after.namespace !== before.namespace) return { reason: "account-changed" };
  if (!last || first.revision !== last.revision || first.firstUnread !== last.firstUnread || !sameScope(before, after))
    return { reason: "state-changed" };
  return { scope: after.scope, account: after.namespace, daemonIdentity: after.daemonIdentity, ...last, turns };
}

/** Revalidate at the head of the shared write queue before changing its projection. */
export async function verifyObservedSessionRead(
  options: ReadContextOptions, threadId: string, observation: NativeSessionReadObservation,
): Promise<boolean> {
  const before = await options.context();
  if (before.scope !== observation.scope || before.namespace !== observation.account ||
      before.daemonIdentity !== observation.daemonIdentity) return false;
  const state = readState(await options.call("thread/metadata", { threadId }), threadId);
  const after = await options.context();
  return state?.revision === observation.revision && state.firstUnread === observation.firstUnread &&
    sameScope(before, after);
}

const conflict = (message: string): never => {
  throw Object.assign(new Error(message), { statusCode: 409 });
};

/** Capture BEFORE the visibility dwell. The later native CAS uses this exact
 * revision; a conflict requires another actual reading entry, never a new token.
 */
export async function visibleSessionReadContext(
  options: ReadContextOptions,
  threadId: string,
  observedReplyId: string,
): Promise<{ scope: string; revision: string; replyId: string; alreadyRead?: true }> {
  const before = await options.context();
  const metadata = await options.call("thread/metadata", { threadId });
  if (
    metadata?.thread?.id !== threadId ||
    typeof metadata.readState?.revision !== "string"
  )
    throw Object.assign(new Error("当前会话无法确认原生已读状态"), {
      statusCode: 503,
    });
  const recent = await options.call("thread/turns/list", {
    threadId,
    limit: 1,
    sortDirection: "desc",
    itemsView: "notLoaded",
  });
  const latest = recent?.data?.[0];
  if (
    latest?.id !== observedReplyId ||
    !terminalStatuses.has(latest.status)
  )
    conflict("最新回复已变化，请查看对应回复后再标记已读");
  const after = await options.context();
  if (after.scope !== before.scope || after.namespace !== before.namespace)
    conflict("账号或运行范围已变化，请重新查看会话");
  return {
    scope: before.scope,
    revision: metadata.readState.revision,
    replyId: observedReplyId,
    ...(metadata.readState.firstUnread === null ? { alreadyRead: true } : {}),
  };
}
