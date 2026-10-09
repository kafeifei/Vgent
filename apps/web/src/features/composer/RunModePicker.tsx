import { ChevronDown } from "lucide-react";
import { PopItem, PopTitle, Popover } from "@/components/Popover";
import type { PermissionMode } from "@/lib/types";

/**
 * 权限模式, named and ordered the way freecode (Koma-next) named them after the
 * Codex desktop app's permissions dropdown — the naming the user worked with
 * before Vgent: 请求批准 / 逐项批准 / 完全访问, each with its one-line
 * description. The ids stay the harness flags (and the CLI's `--permission`).
 * Global, not per task (docs/product.md), so the chip writes the setting and
 * every task reads it at its next turn.
 */
export const RUN_MODES: ReadonlyArray<{ id: PermissionMode; label: string; hint: string }> = [
  { id: "allow-edits", label: "请求批准", hint: "编辑工作目录外文件和运行命令时询问" },
  { id: "allow-reads", label: "逐项批准", hint: "每次写文件和运行命令都询问" },
  { id: "allow-all", label: "完全访问", hint: "可不受限制地访问互联网和你电脑上的任何文件" },
];

const entryOf = (mode: PermissionMode) => RUN_MODES.find((entry) => entry.id === mode);
const hintOf = (mode: PermissionMode): string => entryOf(mode)?.hint ?? mode;
export const runModeLabel = (mode: PermissionMode): string => entryOf(mode)?.label ?? mode;

/**
 * The composer's 权限 chip, beside 模型. It was a pill on the task header until
 * 2026-09-18, a row on the settings page until 2026-09-22, and then nowhere:
 * the setting could only be changed on disk.
 */
export function RunModePicker({
  mode,
  onPick,
  changesApplyNextTurn = false,
  lockedBy,
}: {
  mode: PermissionMode;
  onPick: (mode: PermissionMode) => void;
  /** A running turn keeps the mode it started with; the pick is for the next one. */
  changesApplyNextTurn?: boolean;
  /**
   * The label of an engine that cannot ask (Codex): it runs `allow-all`
   * whatever the setting says, so that is what the chip shows, with the other
   * two rows disabled and saying why — as the original pill did.
   */
  lockedBy?: string | undefined;
}) {
  const shown: PermissionMode = lockedBy != null ? "allow-all" : mode;
  return (
    <Popover
      side="top"
      ariaLabel="权限模式"
      trigger={(props) => (
        <button
          type="button"
          title={lockedBy != null ? `权限：${lockedBy} 只支持完全访问` : `权限：${hintOf(shown)}${changesApplyNextTurn ? "（下一回合生效）" : ""}`}
          {...props}
          className="touch-target inline-flex h-7 min-w-0 flex-none items-center gap-3xs rounded-full px-xs text-fg-muted text-sm hover:bg-bg-hover hover:text-fg"
        >
          <span className="truncate">{runModeLabel(shown)}</span>
          <ChevronDown className="size-sm flex-none text-fg-faint" />
        </button>
      )}
    >
      {(close) => (
        <>
          <PopTitle>权限模式</PopTitle>
          {RUN_MODES.map((entry) => {
            const locked = lockedBy != null && entry.id !== "allow-all";
            return (
              <PopItem
                key={entry.id}
                role="menuitemradio"
                checked={entry.id === shown}
                disabled={locked}
                {...(locked ? { hint: `${lockedBy} 只支持完全访问` } : {})}
                onClick={() => {
                  if (entry.id !== mode) onPick(entry.id);
                  close();
                }}
              >
                <span className="block truncate">{entry.label}</span>
                <span className="block truncate text-2xs text-fg-faint">{entry.hint}</span>
              </PopItem>
            );
          })}
        </>
      )}
    </Popover>
  );
}
