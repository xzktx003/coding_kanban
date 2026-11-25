import type { ThreadItem } from "@session/bindings/v2/ThreadItem";
import { readQuestions } from "@session/features/async-questions/model";

type AgentMessage = Extract<ThreadItem, { type: "agentMessage" }>;

/** Prefer a native body or structured question over received deltas or a blank item. */
export function agentMessageBodyPriority(item: ThreadItem) {
  if (item.type !== "agentMessage") return 2;
  if (!/\S/.test(item.text) && !readQuestions(item).length) return 0;
  return "transcriptPartialText" in item && item.transcriptPartialText === true
    ? 1
    : 2;
}

/** Local transcript metadata. The native lifecycle remains authoritative. */
export function agentMessageWithPartialText(item: AgentMessage, text: string) {
  return { ...item, text, transcriptPartialText: true };
}
