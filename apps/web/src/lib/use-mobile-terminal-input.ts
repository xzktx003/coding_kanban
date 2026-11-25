import { useEffect, useLayoutEffect, useReducer, useRef } from "react";

import type { TerminalPointerInput } from "@agent-orchestrator/shared";
import {
  sendAgentInput,
  sendTerminalPointer,
  TerminalInputNotWrittenError,
} from "./api";
import {
  buildMobileComposerInputFrames,
  isMobileComposerSingleKey,
  sendMobileComposerFrames,
  type MobileComposerSendMode,
} from "./mobile-terminal-controls";

type Delivery = {
  token: string;
  mode: MobileComposerSendMode;
  nextFrame: number;
  status: "sending" | "rejected" | "uncertain";
  message?: string;
};

type Draft = {
  text: string;
  delivery?: Delivery;
};

const DRAFT_PREFIX = "coding-kanban:mobile-terminal-draft:";
const EMPTY_DRAFT: Draft = { text: "" };
// tmux treats another press within 300 ms as a double-click even on a
// different pane or the status line. Phone taps are single-click actions.
const TMUX_SINGLE_CLICK_INTERVAL_MS = 320;

function readDraft(storage: Storage, id: string): Draft {
  const raw = storage.getItem(DRAFT_PREFIX + id);
  if (raw === null) return EMPTY_DRAFT;
  try {
    const draft = JSON.parse(raw) as Draft;
    if (typeof draft.text !== "string") return EMPTY_DRAFT;
    const delivery = draft.delivery;
    if (
      delivery &&
      typeof delivery.token === "string" &&
      (delivery.mode === "send" ||
        delivery.mode === "paste" ||
        (delivery.mode === "key" && isMobileComposerSingleKey(draft.text))) &&
      (delivery.nextFrame === 0 ||
        (delivery.nextFrame === 1 && delivery.mode === "send")) &&
      (delivery.status === "rejected" || delivery.status === "uncertain")
    ) {
      return { text: draft.text, delivery };
    }
    return { text: draft.text };
  } catch {
    return EMPTY_DRAFT;
  }
}

export function useMobileTerminalInput(
  sessionId: string | undefined,
  writable: boolean,
  onInput: (sessionId: string) => void,
  pointerEnabled: boolean,
) {
  const [, refresh] = useReducer((version: number) => version + 1, 0);
  const pending = useRef(new Map<string, Draft>());
  const storageFallback = useRef(new Map<string, Draft>());
  const queues = useRef(new Map<string, Promise<unknown>>());
  const pendingPointer = useRef(new Map<string, number>());
  const lastPress = useRef<{ sessionId: string; finishedAt: number } | null>(
    null,
  );
  const pointerTarget = useRef<{ sessionId: string } | null>(null);
  useLayoutEffect(() => {
    pointerTarget.current =
      pointerEnabled && writable && sessionId ? { sessionId } : null;
    return () => {
      pointerTarget.current = null;
    };
  }, [pointerEnabled, sessionId, writable]);

  const getDraft = (id: string): Draft => {
    const active = pending.current.get(id) ?? storageFallback.current.get(id);
    if (active) return active;
    try {
      return readDraft(window.localStorage, id);
    } catch {
      return EMPTY_DRAFT;
    }
  };

  const updateDraft = (id: string, draft: Draft, expectedToken?: string) => {
    try {
      const storage = window.localStorage;
      if (
        expectedToken &&
        readDraft(storage, id).delivery?.token !== expectedToken
      ) {
        if (
          storageFallback.current.get(id)?.delivery?.token === expectedToken
        ) {
          storageFallback.current.set(id, draft);
        }
      } else {
        const persisted =
          draft.delivery?.status === "sending"
            ? { ...draft, delivery: { ...draft.delivery, status: "uncertain" } }
            : draft;
        if (persisted.text) {
          storage.setItem(DRAFT_PREFIX + id, JSON.stringify(persisted));
        } else {
          storage.removeItem(DRAFT_PREFIX + id);
        }
        storageFallback.current.delete(id);
      }
    } catch {
      storageFallback.current.set(id, draft);
    }
    refresh();
  };

  useEffect(() => {
    const syncDraft = (event: StorageEvent) => {
      if (event.key === null || event.key === DRAFT_PREFIX + sessionId)
        refresh();
    };
    window.addEventListener("storage", syncDraft);
    return () => window.removeEventListener("storage", syncDraft);
  }, [sessionId]);

  const enqueue = <Result>(id: string, write: () => Promise<Result>) => {
    const previous = queues.current.get(id) ?? Promise.resolve();
    const work = previous.catch(() => undefined).then(write);
    queues.current.set(id, work);
    const release = () => {
      if (queues.current.get(id) === work) queues.current.delete(id);
    };
    void work.then(release, release);
    return work;
  };

  const send = async (mode: MobileComposerSendMode, retry = false) => {
    const id = sessionId;
    if (!id || !writable || pending.current.has(id)) return;
    const current = getDraft(id);
    if (
      !current.text ||
      (mode === "key" && !isMobileComposerSingleKey(current.text)) ||
      (retry ? current.delivery?.status !== "rejected" : current.delivery)
    ) {
      return;
    }
    const frames = buildMobileComposerInputFrames(current.text, mode);
    const delivery: Delivery = {
      token: Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-"),
      mode,
      nextFrame: retry ? current.delivery!.nextFrame : 0,
      status: "sending",
    };
    const draft = { text: current.text, delivery };
    pending.current.set(id, draft);
    // If the browser closes before the receipt, keep the draft pending until
    // the user checks whether the terminal received the input.
    updateDraft(id, draft);

    const result = await enqueue(id, () =>
      sendMobileComposerFrames(
        frames,
        async (input) => {
          await sendAgentInput(id, { input });
        },
        delivery.nextFrame,
      ),
    );
    pending.current.delete(id);

    if (result.ok) {
      updateDraft(id, EMPTY_DRAFT, delivery.token);
      onInput(id);
      return;
    }

    const rejected =
      result.error instanceof TerminalInputNotWrittenError
        ? result.error
        : null;
    updateDraft(
      id,
      {
        text: current.text,
        delivery: {
          ...delivery,
          status: rejected ? "rejected" : "uncertain",
          nextFrame: result.nextFrameIndex,
          message: rejected?.message,
        },
      },
      delivery.token,
    );
  };

  const draft = sessionId ? getDraft(sessionId) : EMPTY_DRAFT;
  return {
    draft,
    setText: (text: string) => {
      if (!sessionId || getDraft(sessionId).delivery) return;
      updateDraft(sessionId, { text });
    },
    send: (mode: MobileComposerSendMode) => send(mode),
    retry: () => draft.delivery && send(draft.delivery.mode, true),
    resolve: (keepText: boolean) => {
      if (!sessionId || !draft.delivery || draft.delivery.status === "sending")
        return;
      updateDraft(
        sessionId,
        { text: keepText ? draft.text : "" },
        draft.delivery.token,
      );
    },
    sendControl: async (input: string) => {
      const id = sessionId;
      if (!id || !writable || getDraft(id).delivery) {
        throw new TerminalInputNotWrittenError("终端还不能接收快捷键");
      }
      await enqueue(id, async () => {
        await sendAgentInput(id, { input });
      });
      onInput(id);
    },
    sendPointer: (
      input: TerminalPointerInput,
      pressesButton: boolean,
      onFeedback: (message?: string) => void,
    ) => {
      const id = sessionId;
      if (
        !id ||
        pointerTarget.current?.sessionId !== id ||
        getDraft(id).delivery
      )
        return;
      const count = pendingPointer.current.get(id) ?? 0;
      if (count >= (pressesButton ? 6 : 4)) return;
      pendingPointer.current.set(id, count + 1);
      const target = pointerTarget.current;
      const work = enqueue(id, async () => {
        if (pressesButton && lastPress.current?.sessionId === id) {
          const elapsed = performance.now() - lastPress.current.finishedAt;
          if (elapsed < TMUX_SINGLE_CLICK_INTERVAL_MS) {
            await new Promise((resolve) =>
              window.setTimeout(
                resolve,
                TMUX_SINGLE_CLICK_INTERVAL_MS - elapsed,
              ),
            );
          }
        }
        if (pointerTarget.current !== target) return;
        try {
          await sendTerminalPointer(id, input);
          if (pointerTarget.current === target) onFeedback();
        } finally {
          if (pressesButton)
            lastPress.current = {
              sessionId: id,
              finishedAt: performance.now(),
            };
        }
      });
      void work
        .catch((error: unknown) => {
          if (pointerTarget.current !== target || !target) return;
          // A rejection may prompt a redraw. Queued coordinates still refer
          // to the previous screen and cannot be used for another input.
          pointerTarget.current = { sessionId: id };
          onFeedback(
            error instanceof TerminalInputNotWrittenError
              ? error.message
              : "触控结果待确认，请查看终端",
          );
        })
        .finally(() => {
          const remaining = (pendingPointer.current.get(id) ?? 1) - 1;
          if (remaining > 0) pendingPointer.current.set(id, remaining);
          else pendingPointer.current.delete(id);
        });
    },
  };
}

export type MobileTerminalInput = ReturnType<typeof useMobileTerminalInput>;
