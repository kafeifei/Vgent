import { ChevronDown } from "lucide-react";
import { PopItem, PopTitle, Popover } from "@/components/Popover";
import type { PermissionMode } from "@/lib/types";

/**
 * 运行模式: three steps, each described by what it does *to you* rather than by
 * the harness flag behind it. Global, not per task (docs/product.md), so the
 * chip writes the setting and every task reads it at its next turn.
 */
export const RUN_MODES: ReadonlyArray<{ id: PermissionMode; label: string; hint: string }> = [
  { id: "allow-reads", label: "询问", hint: "读文件不问，改文件和跑命令先问" },
  { id: "allow-edits", label: "自动改文件", hint: "改文件不问，跑命令先问" },
  { id: "allow-all", label: "全自动", hint: "都不问" },
];

export const runModeLabel = (mode: PermissionMode): string => RUN_MODES.find((entry) => entry.id === mode)?.label ?? mode;

/**
 * The composer's 运行模式 chip, beside 模型. It lived on the settings page until
 * 2026-09-22 and then nowhere: the setting could only be changed on disk.
 */
export function RunModePicker({
  mode,
  onPick,
  changesApplyNextTurn = false,
}: {
  mode: PermissionMode;
  onPick: (mode: PermissionMode) => void;
  /** A running turn keeps the mode it started with; the pick is for the next one. */
  changesApplyNextTurn?: boolean;
}) {
  const current = RUN_MODES.find((entry) => entry.id === mode);
  return (
    <Popover
      side="top"
      ariaLabel="运行模式"
      trigger={(props) => (
        <button
          type="button"
          title={changesApplyNextTurn ? `运行模式：${current?.hint ?? mode}（下一回合生效）` : `运行模式：${current?.hint ?? mode}`}
          {...props}
          className="touch-target inline-flex h-7 min-w-0 flex-none items-center gap-3xs rounded-full px-xs text-fg-muted text-sm hover:bg-bg-hover hover:text-fg"
        >
          <span className="truncate">{current?.label ?? mode}</span>
          <ChevronDown className="size-sm flex-none text-fg-faint" />
        </button>
      )}
    >
      {(close) => (
        <>
          <PopTitle>运行模式</PopTitle>
          {RUN_MODES.map((entry) => (
            <PopItem
              key={entry.id}
              role="menuitemradio"
              checked={entry.id === mode}
              onClick={() => {
                if (entry.id !== mode) onPick(entry.id);
                close();
              }}
            >
              <span className="block truncate">{entry.label}</span>
              <span className="block truncate text-2xs text-fg-faint">{entry.hint}</span>
            </PopItem>
          ))}
        </>
      )}
    </Popover>
  );
}
