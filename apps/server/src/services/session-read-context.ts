interface ReadContextOptions {
  context(): Promise<{ scope: string; namespace: string }>;
  call(method: string, params: Record<string, unknown>): Promise<any>;
}

export interface NativeSessionReadObservation {
  scope: string;
  account: string;
  revision: string;
  firstUnread: string | null;
  replyId: string;
}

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

/** Small readback for an existing journal record, never a new write token. */
export async function observeSessionReadState(options: ReadContextOptions, threadId: string): Promise<NativeSessionReadObservation | null> {
  const before = await options.context();
  const first = readState(await options.call("thread/metadata", { threadId }), threadId);
  if (!first) return null;
  const recent = await options.call("thread/turns/list", {
    threadId, limit: 1, sortDirection: "desc", itemsView: "notLoaded",
  });
  const latest = recent?.data?.[0];
  if (!Array.isArray(recent?.data) || recent.data.length !== 1 || typeof latest?.id !== "string" || !latest.id ||
      latest.id.length > 512 || !["completed", "failed", "interrupted"].includes(latest.status))
    return null;
  const last = readState(await options.call("thread/metadata", { threadId }), threadId);
  const after = await options.context();
  if (!last || first.revision !== last.revision || first.firstUnread !== last.firstUnread ||
      after.scope !== before.scope || after.namespace !== before.namespace) return null;
  return { scope: after.scope, account: after.namespace, ...last, replyId: latest.id };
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
): Promise<{ scope: string; revision: string; replyId: string }> {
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
    !["completed", "failed", "interrupted"].includes(latest.status)
  )
    conflict("最新回复已变化，请查看对应回复后再标记已读");
  const after = await options.context();
  if (after.scope !== before.scope || after.namespace !== before.namespace)
    conflict("账号或运行范围已变化，请重新查看会话");
  return {
    scope: before.scope,
    revision: metadata.readState.revision,
    replyId: observedReplyId,
  };
}
