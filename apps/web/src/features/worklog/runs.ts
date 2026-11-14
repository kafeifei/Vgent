/** How a list is cut into consecutive runs. */
export interface RunSpec<T, R> {
  /** The run `item` opens. */
  open(item: T): R;
  /**
   * Whether `item`, coming straight after `run`, belongs to it. This must
   * hang on what the run was opened as, not on what has been added to it since.
   */
  joins(run: R, item: T): boolean;
  /** Adds `item` to a run opened in this pass (never to one handed out before). */
  add(run: R, item: T): void;
  /** Names a run, so that one built again can be recognised as the one before. */
  key(run: R): string;
  /** Whether a run built again holds exactly what `before` held. */
  same(before: R, run: R): boolean;
}

/**
 * Cuts a list into consecutive runs, remembering the last cut. Asked again
 * with a list that starts the way the last one did — a streaming turn's
 * blocks, where a frame changes the tail — it folds only from the first run
 * the change could have reached, and every run before that is the object it
 * was. A run built again that holds what it held before is the object it was
 * as well; a list that cuts into the same runs gives back the same array.
 *
 * Seeing how far the list is unchanged is a walk comparing references; the
 * folding itself — the part that costs — is in proportion to what moved.
 */
export function createRunFolder<T, R>(spec: RunSpec<T, R>): (items: readonly T[]) => R[] {
  let heldItems: readonly T[] = [];
  let held: R[] = [];
  /** Where in `heldItems` each run begins. */
  let starts: number[] = [];

  return (items) => {
    if (items === heldItems) return held;
    const limit = Math.min(items.length, heldItems.length);
    let same = 0;
    while (same < limit && items[same] === heldItems[same]) same += 1;

    // A run stands when all of it lies in the unchanged stretch and the item now after it would not join it.
    const stands = (run: number): boolean => {
      const end = run + 1 < held.length ? starts[run + 1]! : heldItems.length;
      return end < same || (end === same && !(same < items.length && spec.joins(held[run]!, items[same]!)));
    };
    let keep = held.length;
    while (keep > 0 && !stands(keep - 1)) keep -= 1;

    const from = keep < held.length ? starts[keep]! : heldItems.length;
    const runs = held.slice(0, keep);
    const nextStarts = starts.slice(0, keep);
    let open: R | undefined;
    for (let index = from; index < items.length; index += 1) {
      const item = items[index]!;
      if (open != null && spec.joins(open, item)) spec.add(open, item);
      else {
        open = spec.open(item);
        runs.push(open);
        nextStarts.push(index);
      }
    }

    if (keep < held.length) {
      const dropped = new Map<string, R>();
      for (let run = keep; run < held.length; run += 1) dropped.set(spec.key(held[run]!), held[run]!);
      for (let run = keep; run < runs.length; run += 1) {
        const was = dropped.get(spec.key(runs[run]!));
        if (was != null && spec.same(was, runs[run]!)) runs[run] = was;
      }
    }

    heldItems = items;
    starts = nextStarts;
    if (runs.length !== held.length || runs.some((run, index) => run !== held[index])) held = runs;
    return held;
  };
}

/** The same items in the same places. */
export const sameItems = <T>(a: readonly T[], b: readonly T[]): boolean => a.length === b.length && a.every((item, index) => item === b[index]);
