import { describe, expect, it } from "vitest";
import { harnessBootstrapRecipe } from "./bootstrap.js";
import { openCodeAuthContent } from "./opencode.js";

describe("openCodeAuthContent", () => {
  it("is an empty login store without a login, so OpenCode never falls back to its own", () => {
    expect(JSON.parse(openCodeAuthContent())).toEqual({});
  });

  it("gives OpenCode a ChatGPT login it never refreshes itself", () => {
    expect(JSON.parse(openCodeAuthContent({ accessToken: "at", accountId: "acct" }))).toEqual({
      openai: { type: "oauth", access: "at", refresh: "host-managed", expires: Number.MAX_SAFE_INTEGER, accountId: "acct" },
    });
  });
});

describe("OpenCode bridge patch", () => {
  it("puts apply_patch on the wire as an edit (patches/@ai-sdk__harness-opencode)", async () => {
    const recipe = await harnessBootstrapRecipe("opencode");
    const bridge = recipe?.files.find((file) => file.path.endsWith("/bridge.mjs"))?.content ?? "";
    expect(bridge).toContain('apply_patch: "edit"');
    // Upstream now sends the tool call before its approval request itself; the
    // hold this patch used to carry is gone.
    expect(bridge).toContain("emitApprovalRequest");
    expect(bridge).not.toContain("heldPermissions");
  });

  it("reports a retry to the host as well as to the log (patches/@ai-sdk__harness-opencode)", async () => {
    const recipe = await harnessBootstrapRecipe("opencode");
    const bridge = recipe?.files.find((file) => file.path.endsWith("/bridge.mjs"))?.content ?? "";
    // Once in a prompt turn and once in a compaction.
    expect(bridge.split('type: "vgent-retry"').length - 1).toBe(2);
  });
});
