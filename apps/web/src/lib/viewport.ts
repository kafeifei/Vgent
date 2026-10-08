import { useEffect, useSyncExternalStore } from "react";

export const NARROW_QUERY = "(max-width: 767px)";
export const isNarrowLayout = (): boolean => globalThis.matchMedia?.(NARROW_QUERY).matches ?? false;
export const isTouchInput = (): boolean => globalThis.matchMedia?.("(pointer: coarse)").matches ?? false;

function subscribe(onChange: () => void): () => void {
  const query = window.matchMedia?.(NARROW_QUERY);
  if (query == null) return () => {};
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

export function useNarrowLayout(): boolean {
  return useSyncExternalStore(subscribe, isNarrowLayout, () => false);
}

/** iOS resizes the visual viewport, not the layout viewport, for its keyboard. */
export function useVisualViewport(): void {
  useEffect(() => observeViewport(window, document.documentElement.style), []);
}

export function observeViewport(target: Window, style: Pick<CSSStyleDeclaration, "setProperty" | "removeProperty">): () => void {
  const viewport = target.visualViewport;
  const update = () => {
    // Pinch zoom must remain browser-controlled rather than relaying out the app.
    if (viewport != null && viewport.scale !== 1) return;
    const mobile = target.matchMedia(NARROW_QUERY).matches || target.matchMedia("(pointer: coarse)").matches;
    style.setProperty("--app-height", `${mobile ? viewport?.height ?? target.innerHeight : target.innerHeight}px`);
    style.setProperty("--app-top", `${mobile ? viewport?.offsetTop ?? 0 : 0}px`);
  };
  update();
  target.addEventListener("resize", update);
  viewport?.addEventListener("resize", update);
  viewport?.addEventListener("scroll", update);
  return () => {
    target.removeEventListener("resize", update);
    viewport?.removeEventListener("resize", update);
    viewport?.removeEventListener("scroll", update);
    style.removeProperty("--app-height");
    style.removeProperty("--app-top");
  };
}
