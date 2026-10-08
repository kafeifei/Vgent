import { describe, expect, it } from "vitest";
import { observeViewport } from "./viewport";

function viewportFixture(mobile = true) {
  const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
  const target = Object.assign(new EventTarget(), { visualViewport: viewport, innerHeight: 844, matchMedia: () => ({ matches: mobile }) });
  const values = new Map<string, string>();
  const stop = observeViewport(target as unknown as Window, {
    setProperty: (key, value) => { values.set(key, value ?? ""); },
    removeProperty: (key) => { values.delete(key); return ""; },
  });
  return { viewport, target, values, stop };
}

describe("mobile visual viewport", () => {
  it("keeps the composer above the keyboard and follows browser panning", () => {
    const { viewport, values, stop } = viewportFixture();
    viewport.height = 420;
    viewport.offsetTop = 24;
    viewport.dispatchEvent(new Event("resize"));
    expect(values.get("--app-height")).toBe("420px");
    expect(values.get("--app-top")).toBe("24px");
    viewport.height = 844;
    viewport.offsetTop = 0;
    viewport.dispatchEvent(new Event("scroll"));
    expect(values.get("--app-height")).toBe("844px");
    expect(values.get("--app-top")).toBe("0px");
    stop();
    viewport.dispatchEvent(new Event("resize"));
    expect(values.size).toBe(0);
  });

  it("does not shrink the layout while the user pinch zooms", () => {
    const { viewport, values, stop } = viewportFixture();
    viewport.scale = 2;
    viewport.height = 422;
    viewport.dispatchEvent(new Event("resize"));
    expect(values.get("--app-height")).toBe("844px");
    stop();
  });

  it("uses the window on desktop and as a fallback without VisualViewport", () => {
    const { viewport, target, values, stop } = viewportFixture(false);
    viewport.height = 420;
    target.innerHeight = 900;
    target.dispatchEvent(new Event("resize"));
    expect(values.get("--app-height")).toBe("900px");
    stop();
    Object.assign(target, { visualViewport: null });
    const remove = observeViewport(target as unknown as Window, {
      setProperty: (key, value) => { values.set(key, value ?? ""); },
      removeProperty: () => "",
    });
    expect(values.get("--app-height")).toBe("900px");
    remove();
  });
});
