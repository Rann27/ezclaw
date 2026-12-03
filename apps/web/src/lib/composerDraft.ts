import { useCallback, useRef, useState } from "react";

/* Outlives the pages, so leaving a conversation and coming back finds the box as it was. */
const drafts = new Map<string, unknown>();

type Patch<T> = Partial<T> | ((current: T) => Partial<T>);

/**
 * What is typed in a composer, kept per conversation. Sending does not empty it.
 * `fallback` is shown until something is typed there: the last request of that conversation.
 */
export function useComposerDraft<T extends object>(key: string, fallback: T): [T, (patch: Patch<T>) => void] {
  const [, redraw] = useState(0);
  const latest = useRef(fallback);
  latest.current = fallback;
  const set = useCallback(
    (patch: Patch<T>) => {
      const current = (drafts.get(key) as T | undefined) ?? latest.current;
      drafts.set(key, { ...current, ...(typeof patch === "function" ? patch(current) : patch) });
      redraw((n) => n + 1);
    },
    [key],
  );
  return [(drafts.get(key) as T | undefined) ?? fallback, set];
}

/** A new conversation gets its id with the first send; what was typed goes along. */
export function moveDraft(from: string, to: string): void {
  const value = drafts.get(from);
  drafts.delete(from);
  if (value !== undefined) drafts.set(to, value);
}
