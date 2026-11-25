import type { ServerNotification } from "../bindings";
import { agentMessageBodyPriority } from "./agentMessageBody";
import { normalizeUserMessageEvents } from "./userMessageEvents";

function identity(event: ServerNotification): string {
  const p = event.params;
  if (event.method === "item/started" || event.method === "item/completed")
    return JSON.stringify([
      event.params.threadId,
      event.params.turnId,
      "item",
      event.params.item.id,
    ]);
  if ("itemId" in p)
    return JSON.stringify([
      "threadId" in p ? p.threadId : "",
      "turnId" in p ? p.turnId : "",
      "item",
      p.itemId,
    ]);
  if (event.method === "turn/started" || event.method === "turn/completed")
    return JSON.stringify([
      event.params.threadId,
      event.params.turn.id,
      event.method,
    ]);
  return JSON.stringify([
    "threadId" in p ? p.threadId : "",
    "turnId" in p ? p.turnId : "",
    event.method,
  ]);
}

/** Ordinary history reads may fill older items, but cannot overwrite an item
 * changed by the stream during that read. Use the complete current item group
 * (not just its last delta), so compaction cannot duplicate or truncate text.
 * Explicit rollback bypasses this merge and replaces history deliberately. */
export function mergeThreadHistory(
  history: ServerNotification[],
  before: ServerNotification[],
  current: ServerNotification[],
): ServerNotification[] {
  const blankReplies = new Set<string>();
  for (const event of history)
    if (
      event.method === "item/completed" &&
      agentMessageBodyPriority(event.params.item) === 0
    )
      blankReplies.add(identity(event));
  if (before === current && !blankReplies.size) return history;
  const baseline = new Set(before);
  const changed = new Set(
    current.filter((e) => !baseline.has(e)).map(identity),
  );
  const groups = new Map<string, ServerNotification[]>();
  for (const event of current) {
    const id = identity(event);
    if (!changed.has(id) && !blankReplies.has(id)) continue;
    const group = groups.get(id) ?? [];
    group.push(event);
    groups.set(id, group);
  }
  // On a cold join, the stream can start halfway through an assistant item.
  // A suffix alone must not replace the full text recovered from history.
  // Only prefer an unanchored delta group if it demonstrably includes that
  // snapshot as a prefix; never guess overlaps in repeated natural language.
  for (const event of history) {
    if (
      event.method !== "item/completed" ||
      event.params.item.type !== "agentMessage"
    )
      continue;
    const id = identity(event);
    const group = groups.get(id);
    if (!group?.length) continue;
    const priority = agentMessageBodyPriority(event.params.item);
    let livePriority: number | undefined;
    for (const live of group)
      if (
        live.method === "item/completed" &&
        live.params.item.type === "agentMessage"
      )
        livePriority = agentMessageBodyPriority(live.params.item);
    if (livePriority !== undefined) {
      // A saved final body outranks a local partial, even when the read raced
      // with the empty completion. An empty read can't erase known text.
      if (livePriority >= priority && (livePriority > 0 || changed.has(id)))
        continue;
    } else if (group.every((e) => e.method === "item/agentMessage/delta")) {
      const text = group.map((e) => e.params.delta).join("");
      if (
        priority === 0
          ? /\S/.test(text)
          : text.startsWith(event.params.item.text)
      )
        continue;
    } else if (changed.has(id)) {
      continue;
    }
    groups.delete(id);
    changed.delete(id);
  }
  const emitted = new Set<string>();
  const merged: ServerNotification[] = [];
  for (const event of history) {
    const id = identity(event);
    const live = groups.get(id);
    if (!live) merged.push(event);
    else if (!emitted.has(id)) {
      merged.push(...live);
      emitted.add(id);
    }
  }
  for (const event of current) {
    const id = identity(event);
    if (!changed.has(id) || emitted.has(id)) continue;
    merged.push(...groups.get(id)!);
    emitted.add(id);
  }
  return normalizeUserMessageEvents(merged);
}
