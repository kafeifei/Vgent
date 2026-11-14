import { exploreKindOf, type ExploreKind } from "./explore";
import { describeTool, type ToolDisplay, type ToolPart } from "./toolMeta";

/** What was read off a part, and the fields it was read from. */
interface Held {
  type: string;
  toolName: unknown;
  input: unknown;
  title: unknown;
  display: ToolDisplay;
  /** `null` until someone asks. */
  explore: ExploreKind | undefined | null;
}

const held = new WeakMap<ToolPart, Held>();

/**
 * A call's line and its kind come from its name, its input and its title, and
 * working them out is not free: `describeTool` builds the line, and telling a
 * look from a command parses the shell text. The log asks for both about
 * every call each time it puts a turn into rows — with a streaming turn, on
 * every frame — so the answers are kept with the part they were read from.
 *
 * A part the log holds is never edited once it is there (`stableMessages`): a
 * call that moves on is a new object, and is read again. The fields are
 * checked all the same, so a part that was edited in place is read again too.
 */
function factsOf(part: ToolPart): Held {
  const toolName = (part as { toolName?: unknown }).toolName;
  const known = held.get(part);
  if (known != null && known.input === part.input && known.title === part.title && known.type === part.type && known.toolName === toolName) return known;
  const facts: Held = { type: part.type, toolName, input: part.input, title: part.title, display: describeTool(part), explore: null };
  held.set(part, facts);
  return facts;
}

/** `describeTool(part)`, worked out once per part. */
export const displayOf = (part: ToolPart): ToolDisplay => factsOf(part).display;

/** `exploreKindOf(part)`, worked out once per part. */
export function exploreOf(part: ToolPart): ExploreKind | undefined {
  const facts = factsOf(part);
  if (facts.explore === null) facts.explore = exploreKindOf(part, facts.display);
  return facts.explore;
}
