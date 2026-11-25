import type { ServerNotification } from "@session/bindings";
import {
  steeringItemIdentity,
  type SteeringEcho,
} from "@session/stores/useCodexSteeringStore";
import { UserMessageItem } from "../items/UserMessageItem";
import type { TranscriptWorkRow } from "./turnWork";

type SteeringSlots = {
  afterRow: Map<string, SteeringEcho[]>;
  beforeRows: SteeringEcho[];
  beforeStream: SteeringEcho[];
  afterStream: SteeringEcho[];
  acknowledged: SteeringEcho[];
};

export function projectSteeringEchoes(
  threadId: string,
  rows: readonly TranscriptWorkRow[],
  events: readonly ServerNotification[],
  echoes: readonly SteeringEcho[],
  currentTurnId: string | undefined,
  stream: { turnId: string; itemId: string } | undefined,
): SteeringSlots {
  const slots: SteeringSlots = {
    afterRow: new Map(),
    beforeRows: [],
    beforeStream: [],
    afterStream: [],
    acknowledged: [],
  };
  if (!echoes.length) return slots;

  const targets = new Set(echoes.map((echo) => echo.turnId));
  const itemOrder = new Map<string, Map<string, number>>();
  const planOrder = new Map<ServerNotification, number>();
  for (const [index, event] of events.entries()) {
    if (
      event.method === "turn/plan/updated" &&
      event.params.threadId === threadId &&
      targets.has(event.params.turnId)
    )
      planOrder.set(event, index);
    const item = steeringItemIdentity(event);
    if (item?.threadId !== threadId || !targets.has(item.turnId)) continue;
    const order = itemOrder.get(item.turnId) ?? new Map<string, number>();
    if (!order.has(item.itemId)) order.set(item.itemId, index);
    itemOrder.set(item.turnId, order);
  }
  const nativeRows = new Map<string, {
    rows: { index: number; position?: number; work: boolean }[];
    clientIds: Set<string>;
  }>();
  rows.forEach((row, index) => {
    const event = row.item.kind === "event" ? row.item.event : undefined;
    const command = row.item.kind === "cmdGroup" ? row.item.actionSources[0] : undefined;
    const item = event ? steeringItemIdentity(event) : undefined;
    const plan = event?.method === "turn/plan/updated" ? event : undefined;
    const owner =
      row.work ?? row.activity ?? row.activityEntry ?? item ?? plan?.params ?? command;
    if (owner?.threadId !== threadId || !owner.turnId || !targets.has(owner.turnId))
      return;
    const turn = nativeRows.get(owner.turnId) ?? {
      rows: [],
      clientIds: new Set<string>(),
    };
    const itemId = item?.itemId ?? command?.commandItemId;
    const itemPosition = itemId ? itemOrder.get(owner.turnId)?.get(itemId) : undefined;
    const position = plan ? planOrder.get(plan) : itemPosition;
    turn.rows.push({ index, position, work: !!row.work });
    if ((event?.method === "item/started" || event?.method === "item/completed") &&
        event.params.item.type === "userMessage" && event.params.item.clientId)
      turn.clientIds.add(event.params.item.clientId);
    nativeRows.set(owner.turnId, turn);
  });

  for (const echo of echoes) {
    const turn = nativeRows.get(echo.turnId);
    if (echo.clientId && turn?.clientIds.has(echo.clientId)) {
      slots.acknowledged.push(echo);
      continue;
    }
    if (stream?.turnId === echo.turnId && stream.itemId === echo.afterItemId) {
      slots.afterStream.push(echo);
      continue;
    }
    if (!turn) {
      if (echo.turnId === currentTurnId) slots.beforeStream.push(echo);
      continue;
    }
    const itemPosition = echo.afterItemId
      ? itemOrder.get(echo.turnId)?.get(echo.afterItemId)
      : undefined;
    const plan = echo.afterPlan?.deref();
    const planPosition = plan ? planOrder.get(plan) : undefined;
    const anchor = Math.max(itemPosition ?? -1, planPosition ?? -1);
    // The work header may represent a group that folded after completion.
    // Keep the echo after its available predecessors, ahead of later replies.
    let before = turn.rows[0].index - 1;
    for (const { index, position, work } of turn.rows) {
      if (work || (position !== undefined && position <= anchor))
        before = index;
    }
    const row = rows[before];
    if (!row) slots.beforeRows.push(echo);
    else {
      const list = slots.afterRow.get(row.key) ?? [];
      list.push(echo);
      slots.afterRow.set(row.key, list);
    }
  }
  return slots;
}

export function CodexSteeringEchoes({ echoes }: { echoes?: readonly SteeringEcho[] }) {
  return echoes?.map(({ id, clientId, turnId, text, images, status }) => (
    <div key={id} data-delivery-echo={clientId ?? id} data-steering-turn={turnId} className="py-2">
      <UserMessageItem content={[
        ...(text ? [{ type: "text" as const, text, text_elements: [] }] : []),
        ...images.map((path) => ({ type: "localImage" as const, path })),
      ]} />
      {status !== "sent" && (
        <p role="status" className="pt-1 text-right text-xs text-muted-foreground">
          {status === "submitting" ? "正在引导" : "引导结果待确认"}
        </p>
      )}
    </div>
  ));
}
