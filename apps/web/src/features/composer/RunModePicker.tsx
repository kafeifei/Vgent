import { ChevronDown } from "lucide-react";
import { PopItem, PopTitle, Popover } from "@/components/Popover";
import type { PermissionMode } from "@/lib/types";

/**
 * 权限模式, named the way the 9 月 17 日 prototype's 权限 pill named them:
 * `allow-reads` / `allow-edits` / `yolo`. The ids are the harness flags (and the
 * CLI's `--permission`), so the last one is `allow-all` underneath and `yolo`
 * on screen. Global, not per task (docs/product.md), so the chip writes the
 * setting and every task reads it at its next turn.
 */
export const RUN_MODES: ReadonlyArray<{ id: PermissionMode; label: string; hint: string }> = [
  { id: "allow-reads", label: "allow-reads", hint: "读文件不问，改文件和跑命令先问" },
  { id: "allow-edits", label: "allow-edits", hint: "改文件不问，跑命令先问" },
  { id: "allow-all", label: "yolo", hint: "都不问" },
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
          title={lockedBy != null ? `权限：${lockedBy} 只支持 yolo` : `权限：${hintOf(shown)}${changesApplyNextTurn ? "（下一回合生效）" : ""}`}
          {...props}
          className="touch-target inline-flex h-7 min-w-0 flex-none items-center gap-3xs rounded-full px-xs text-fg-muted text-sm hover:bg-bg-hover hover:text-fg"
        >
          <span className="truncate font-mono text-code">{runModeLabel(shown)}</span>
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
                title={entry.hint}
                {...(locked ? { hint: `${lockedBy} 只支持 yolo` } : {})}
                onClick={() => {
                  if (entry.id !== mode) onPick(entry.id);
                  close();
                }}
              >
                <span className="font-mono">{entry.label}</span>
              </PopItem>
            );
          })}
        </>
      )}
    </Popover>
  );
}
