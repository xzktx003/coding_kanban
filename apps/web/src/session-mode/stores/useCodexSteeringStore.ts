import { create } from "zustand";
import { composeContextText } from "@agent-orchestrator/shared/composer-context";
import type { FollowupSubmit } from "@agent-orchestrator/shared";
import type { ServerNotification } from "../bindings";
import { useCodexStore } from "../components/codex/stores/useCodexStore";
import { onCodexOperationScopeInvalidated } from "../services/codexOperationScope";
import { v4 as randomUUID } from "uuid";

type PlanUpdate = Extract<ServerNotification, { method: "turn/plan/updated" }>;

export type SteeringEcho = {
  id: string;
  threadId: string;
  turnId: string;
  clientId?: string;
  queueMessageId?: string;
  afterItemId?: string;
  afterPlan?: WeakRef<PlanUpdate>;
  text: string;
  images: string[];
  status: "submitting" | "sent" | "uncertain";
};

// Local presentation only. Keeping these apart from pending deliveries avoids
// triggering the history watchdog for accepted steers with no native user item.
export const useCodexSteeringStore = create<{ echoes: SteeringEcho[] }>(
  () => ({ echoes: [] }),
);
const clearScope = onCodexOperationScopeInvalidated(() => {
  if (useCodexSteeringStore.getState().echoes.length)
    useCodexSteeringStore.setState({ echoes: [] });
});
import.meta.hot?.dispose(clearScope);

export function steeringItemIdentity(event: ServerNotification) {
  if (event.method === "item/started" || event.method === "item/completed") {
    const { threadId, turnId, item } = event.params;
    return { threadId, turnId, itemId: item.id };
  }
  if (
    event.method === "item/agentMessage/delta" ||
    event.method === "item/plan/delta"
  )
    return event.params;
}

export function beginSteeringEcho(
  message: Pick<FollowupSubmit, "threadId" | "text" | "images" | "contexts">,
  turnId: string,
  queueMessageId?: string,
) {
  const { threadId } = message;
  if (queueMessageId && useCodexSteeringStore.getState().echoes.some(
    (entry) => entry.threadId === threadId && entry.queueMessageId === queueMessageId,
  )) return;
  const state = useCodexStore.getState();
  const stream = state.streamingAgentMessages?.[threadId];
  let afterItemId = stream?.turnId === turnId ? stream.itemId : undefined;
  let afterPlan: WeakRef<PlanUpdate> | undefined;
  if (!afterItemId) {
    const events = state.events[threadId] ?? [];
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index];
      // Plans have no native item ID. Keep their position while the event is
      // retained, without keeping the plan text alive with the steering echo.
      if (
        event.method === "turn/plan/updated" &&
        event.params.threadId === threadId &&
        event.params.turnId === turnId
      )
        afterPlan ??= new WeakRef(event);
      const item = steeringItemIdentity(event);
      if (item?.threadId === threadId && item.turnId === turnId)
        afterItemId ??= item.itemId;
      if (afterPlan && afterItemId) break;
    }
  }
  const echo: SteeringEcho = {
    id: randomUUID(),
    threadId,
    turnId,
    queueMessageId,
    afterItemId,
    afterPlan,
    text: composeContextText(message.text, message.contexts),
    images: [...message.images],
    status: "submitting",
  };
  const size = (entry: SteeringEcho) =>
    entry.text.length + entry.images.reduce((length, path) => length + path.length, 0);
  const budget = 512 * 1024;
  let remaining = budget - size(echo);
  if (remaining < 0) return undefined;
  useCodexSteeringStore.setState(({ echoes }) => {
    const next = [echo];
    for (let index = echoes.length - 1; index >= 0 && next.length < 32; index--) {
      const entry = echoes[index];
      remaining -= size(entry);
      if (remaining < 0) break;
      next.push(entry);
    }
    return { echoes: next.reverse() };
  });
  if (typeof window !== "undefined")
    window.dispatchEvent(new CustomEvent("session-message-submitted", {
      detail: { threadId, steering: true },
    }));
  return echo;
}

// The displayed row stays mounted when the durable request identity is ready.
export function bindSteeringEcho(echo: SteeringEcho | undefined, clientId: string) {
  if (!echo) return;
  useCodexSteeringStore.setState((state) => {
    const index = state.echoes.findIndex((entry) => entry.id === echo.id);
    if (index < 0) return state;
    const duplicate = state.echoes.some(
      (entry) => entry.id !== echo.id && entry.threadId === echo.threadId &&
        entry.turnId === echo.turnId && entry.clientId === clientId,
    );
    const echoes = [...state.echoes];
    if (duplicate) echoes.splice(index, 1);
    else echoes[index] = { ...echoes[index], clientId };
    return { echoes };
  });
}

export function settleSteeringEcho(
  echo: SteeringEcho | undefined,
  status: "sent" | "uncertain" | "discard",
) {
  if (!echo) return;
  useCodexSteeringStore.setState((state) => {
    const index = state.echoes.findIndex((entry) => entry.id === echo.id);
    if (index < 0) return state;
    const entry = state.echoes[index];
    if (
      entry.status === status ||
      (entry.status === "sent" && status === "uncertain")
    )
      return state;
    const echoes = [...state.echoes];
    if (status === "discard") echoes.splice(index, 1);
    else echoes[index] = { ...entry, status };
    return { echoes };
  });
}

export function clearSteeringEchoes(threadId: string) {
  useCodexSteeringStore.setState((state) => {
    const echoes = state.echoes.filter((entry) => entry.threadId !== threadId);
    return echoes.length === state.echoes.length ? state : { echoes };
  });
}
