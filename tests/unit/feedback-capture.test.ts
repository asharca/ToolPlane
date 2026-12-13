import { afterEach, describe, expect, it } from "vitest";
import {
  buildErrorFeedbackHref,
  clampViewportRect,
  clearFeedbackDraft,
  loadFeedbackDraft,
  mapStageRectToSourcePixels,
  saveFeedbackDraft,
} from "@/lib/feedback/error-capture";

describe("feedback region capture helpers", () => {
  afterEach(() => {
    window.sessionStorage.clear();
  });

  it("clamps negative, overflowing, and out-of-bounds crop rectangles to viewport bounds", () => {
    expect(
      clampViewportRect(
        { x: 300, y: 250, width: -120, height: -80 },
        1440,
        900,
      ),
    ).toEqual({
      x: 180,
      y: 170,
      width: 120,
      height: 80,
    });

    expect(
      clampViewportRect({ x: -40, y: 820, width: 500, height: 300 }, 1440, 900),
    ).toEqual({
      x: 0,
      y: 820,
      width: 500,
      height: 80,
    });
  });

  it("maps stage crop coordinates cleanly to physical source pixels independent of DPR or zoom", () => {
    // 2x Retina 2880x1800 frame fitted into a 1200x750 stage container.
    expect(
      mapStageRectToSourcePixels(
        { x: 100, y: 50, width: 400, height: 250 },
        { width: 1200, height: 750 },
        { width: 2880, height: 1800 },
      ),
    ).toEqual({
      x: 240,
      y: 120,
      width: 960,
      height: 600,
    });
  });

  it("builds feedback URLs with explicit or inferred categories and persists workspace drafts", () => {
    expect(
      buildErrorFeedbackHref({
        workspaceSlug: "smoke",
        workSessionId: "ws_123",
      }),
    ).toBe("/app/smoke/feedback?category=bug&workSessionId=ws_123");

    expect(
      buildErrorFeedbackHref({
        workspaceSlug: "smoke",
        failureCode: "PI_TASK_STORAGE_UNAVAILABLE",
        workSessionId: "ws_123",
      }),
    ).toBe(
      "/app/smoke/feedback?category=failure&failureCode=PI_TASK_STORAGE_UNAVAILABLE&workSessionId=ws_123",
    );

    saveFeedbackDraft("smoke", {
      category: "suggestion",
      body: "支持暗色模式下更清晰的高亮对比",
    });
    expect(loadFeedbackDraft("smoke")).toMatchObject({
      category: "suggestion",
      body: "支持暗色模式下更清晰的高亮对比",
    });
    expect(loadFeedbackDraft("other")).toBeNull();

    clearFeedbackDraft("smoke");
    expect(loadFeedbackDraft("smoke")).toBeNull();
  });
});
