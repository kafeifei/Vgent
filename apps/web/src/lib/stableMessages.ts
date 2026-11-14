import { useMemo, useState } from "react";
import type { UIMessage } from "ai";

/** The same own fields, each holding the very same value; `skip` names fields that are compared some other way. */
function sameFields(a: object, b: object, skip?: (name: string) => boolean): boolean {
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  let fields = 0;
  for (const name in left) {
    if (skip?.(name)) continue;
    const value = left[name];
    if (!Object.is(value, right[name]) || (value === undefined && !(name in right))) return false;
    fields += 1;
  }
  for (const name in right) if (!skip?.(name)) fields -= 1;
  return fields === 0;
}

const isRecord = (value: unknown): value is object => typeof value === "object" && value !== null && !Array.isArray(value);

/** The SDK clones a message's metadata for every snapshot, so the object is always new; what is in it rarely is. */
const sameMetadata = (a: unknown, b: unknown): boolean => Object.is(a, b) || (isRecord(a) && isRecord(b) && sameFields(a, b));

const comparedApart = (name: string): boolean => name === "parts" || name === "metadata";

/**
 * `message` with every part that has not changed since `held` being the very
 * object `held` has, and `held` itself when nothing changed at all. `own`
 * copies the parts that are new or changed: see `createMessageStabilizer`.
 */
function keep<M extends UIMessage>(message: M, held: M | undefined, own: boolean): M {
  const before = held?.id === message.id ? held.parts : undefined;
  if (held == null || before == null) return own ? { ...message, parts: message.parts.map((part) => ({ ...part })) } : message;
  let same = before.length === message.parts.length;
  const parts = message.parts.map((part, index) => {
    const known = before[index];
    if (known != null && sameFields(known, part)) return known;
    same = false;
    return own ? { ...part } : part;
  });
  if (same && sameMetadata(held.metadata, message.metadata) && sameFields(held, message, comparedApart)) return held;
  return { ...message, parts: same ? before : parts };
}

/**
 * Structural sharing for the message list `useChat` hands out.
 *
 * While a turn streams, `@ai-sdk/react` publishes a new list on every chunk in
 * which the running message is a new object and every one of its parts a fresh
 * shallow copy (`ReactChatState.snapshot`) — the two thousand calls that
 * finished an hour ago included. Nothing downstream can then tell what
 * changed, so everything is worked out and rendered again for the whole
 * transcript, twenty times a second.
 *
 * The function this returns gives the same list back with identity put right:
 * a part whose fields are all the very values they were is the object it was
 * last time, a message whose parts all are is the message it was, and a list
 * in which nothing moved is the list it was. That makes identity mean
 * "unchanged", which is what `memo`, `useMemo` and the per-part caches of the
 * work log key on.
 *
 * The comparison is one level deep, which is exact for what the SDK does: it
 * edits a part's own fields (`text +=`, `state =`, `input =`, `output =`) and
 * replaces the values in them, never reaching into an `input` or an `output`
 * it already set.
 *
 * The parts of the last message are copied when they change rather than
 * adopted. The first write of a response puts the SDK's own working message in
 * the list (`pushMessage`) and goes on editing it in place; holding on to one
 * of its parts would mean comparing the next snapshot with an object that had
 * already changed underneath, and finding nothing new. A copy is ours. Earlier
 * messages are never edited, and are taken as they are.
 *
 * The cost is one pass over the running message — a handful of comparisons a
 * part, the same order of work as the copy the SDK just made — and nothing for
 * the messages before it.
 */
export function createMessageStabilizer<M extends UIMessage = UIMessage>(): (messages: readonly M[]) => M[] {
  let source: readonly M[] | undefined;
  let held: M[] = [];
  return (messages) => {
    if (messages === source) return held;
    const before = source ?? [];
    const last = messages.length - 1;
    let byId: Map<string, M> | undefined;
    let same = messages.length === held.length;
    const next = messages.map((message, index) => {
      let known = held[index];
      // An earlier message the SDK handed over as the object it was: nothing in it moved.
      if (known != null && index < last && before[index] === message) return known;
      if (known?.id !== message.id) {
        byId ??= new Map(held.map((entry) => [entry.id, entry]));
        known = byId.get(message.id);
      }
      const kept = keep(message, known, index === last);
      if (kept !== held[index]) same = false;
      return kept;
    });
    source = messages;
    if (!same) held = next;
    return held;
  };
}

/** `messages` from `useChat`, with whatever did not change keeping its identity (see `createMessageStabilizer`). */
export function useStableMessages<M extends UIMessage>(messages: readonly M[]): M[] {
  const [stabilize] = useState(() => createMessageStabilizer<M>());
  return useMemo(() => stabilize(messages), [stabilize, messages]);
}
