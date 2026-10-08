import { useRef, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { useModalFocus } from "./useModalFocus";

/** The same mounted pane becomes a modal on narrow screens. */
export function WorkbenchPane({ narrow, open, side, onClose, children }: {
  narrow: boolean;
  open: boolean;
  side: "left" | "right";
  onClose: () => void;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement | null>(null);
  const trapTab = useModalFocus(narrow && open, panel);
  return (
    <div
      hidden={narrow && !open}
      inert={!open || undefined}
      className={cn("min-h-0 min-w-0", narrow ? "absolute inset-0 z-20" : "flex overflow-hidden")}
    >
      {narrow && <div aria-hidden className="absolute inset-0 bg-bg-scrim" onClick={onClose} />}
      <div
        ref={panel}
        role={narrow ? "dialog" : undefined}
        aria-modal={narrow ? true : undefined}
        aria-label={side === "left" ? "任务列表" : "任务详情"}
        tabIndex={narrow ? -1 : undefined}
        onKeyDown={(event) => {
          if (!narrow || event.defaultPrevented) return;
          trapTab(event);
          if (event.key === "Escape") {
            event.stopPropagation();
            onClose();
          }
        }}
        className={cn("relative flex h-full min-h-0 min-w-0 flex-1 flex-col bg-bg outline-none [&>aside]:flex-1", narrow && side === "left" && "w-[min(85vw,22rem)] shadow-lg")}
      >
        {children}
      </div>
    </div>
  );
}
