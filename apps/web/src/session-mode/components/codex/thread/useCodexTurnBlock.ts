import {
  useApprovalStore,
  useCodexStore,
  useElicitationStore,
  usePermissionsStore,
  useRequestUserInputStore,
} from "../stores";

export type CodexTurnBlock = "approval" | "answer";

export function useCodexTurnBlock(
  threadId: string,
  turnId: string | null,
): CodexTurnBlock | undefined {
  const matches = (request: { threadId: string; turnId: string | null }) =>
    !!turnId &&
    request.threadId === threadId &&
    (request.turnId === turnId || request.turnId === null);
  const flags = useCodexStore((state) => {
    const status =
      state.threadStatusMap[threadId] ??
      state.threads.find((thread) => thread.id === threadId)?.status;
    return status?.type === "active" ? status.activeFlags : undefined;
  });
  const approval = useApprovalStore((state) =>
    state.pendingApprovals.some(matches),
  );
  const permission = usePermissionsStore((state) =>
    state.pendingRequests.some(matches),
  );
  const question = useRequestUserInputStore((state) =>
    state.pendingRequests.some(matches),
  );
  const elicitation = useElicitationStore((state) =>
    state.pendingRequests.some(matches),
  );
  if (!turnId) return;
  if (question || elicitation || flags?.includes("waitingOnUserInput"))
    return "answer";
  if (approval || permission || flags?.includes("waitingOnApproval"))
    return "approval";
}
