import { describe, expect, it } from "vitest";
import { createRunFolder, type RunSpec } from "./runs";
import { seeded } from "./testing/randomTask";

/** Items are letters with an id; consecutive items of the same letter form a run, and `!` always stands alone. */
interface Item {
  id: number;
  letter: string;
}

interface Run {
  key: string;
  letter: string;
  items: Item[];
}

const SPEC: RunSpec<Item, Run> = {
  open: (item) => ({ key: String(item.id), letter: item.letter, items: [item] }),
  joins: (run, item) => run.letter !== "!" && run.letter === item.letter,
  add: (run, item) => {
    run.items.push(item);
  },
  key: (run) => run.key,
  same: (before, run) => before.items.length === run.items.length && before.items.every((item, index) => item === run.items[index]),
};

/** The same cut, made from scratch. */
function plain(items: readonly Item[]): Run[] {
  const runs: Run[] = [];
  for (const item of items) {
    const last = runs.at(-1);
    if (last != null && SPEC.joins(last, item)) last.items.push(item);
    else runs.push(SPEC.open(item));
  }
  return runs;
}

describe("createRunFolder", () => {
  it("cuts a list that keeps changing the way a fresh cut would, at every step", () => {
    for (let seed = 1; seed <= 40; seed += 1) {
      const random = seeded(seed);
      const pick = (count: number) => Math.floor(random() * count);
      const fold = createRunFolder(SPEC);
      let items: Item[] = [];
      let ids = 0;
      const make = (): Item => ({ id: (ids += 1), letter: "aab!"[pick(4)]! });
      for (let step = 0; step < 150; step += 1) {
        const roll = random();
        const next = [...items];
        if (roll < 0.5 || next.length === 0) next.push(make());
        else if (roll < 0.65) next.splice(pick(next.length), 0, make());
        else if (roll < 0.8) next.splice(pick(next.length), 1);
        // The same place holds a new item, of the same letter or another.
        else if (roll < 0.95) next[pick(next.length)] = make();
        else next.length = pick(next.length);
        items = next;
        expect(fold(items), `seed ${seed}, step ${step}`).toEqual(plain(items));
      }
    }
  });

  it("keeps the runs before the change as the objects they were, and the array when nothing was cut differently", () => {
    const fold = createRunFolder(SPEC);
    const item = (id: number, letter: string): Item => ({ id, letter });
    const items = [item(1, "a"), item(2, "a"), item(3, "!"), item(4, "b"), item(5, "b")];
    const first = fold(items);
    expect(first.map((run) => run.items.length)).toEqual([2, 1, 2]);

    // Appended to the last run: the two before it stand.
    const grown = [...items, item(6, "b")];
    const second = fold(grown);
    expect(second[0]).toBe(first[0]);
    expect(second[1]).toBe(first[1]);
    expect(second[2]).not.toBe(first[2]);
    // What was handed out before is never added to.
    expect(first[2]!.items).toHaveLength(2);

    // The same items in a new array: the same runs, in the same array.
    expect(fold([...grown])).toBe(second);

    // A change in the first run: it is cut again, and the runs after it — which hold what they held — are kept.
    const changed = [item(7, "a"), ...grown.slice(1)];
    const third = fold(changed);
    expect(third[0]).not.toBe(second[0]);
    expect(third[1]).toBe(second[1]);
    expect(third[2]).toBe(second[2]);

    // An item that joins the run before it, where a run used to end.
    const joined = [...changed.slice(0, 2), item(8, "a"), ...changed.slice(2)];
    const fourth = fold(joined);
    expect(fourth.map((run) => run.items.length)).toEqual([3, 1, 3]);
    expect(fourth[1]).toBe(third[1]);
    expect(fourth[2]).toBe(third[2]);
  });
});
