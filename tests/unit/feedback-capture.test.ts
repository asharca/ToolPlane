import { afterEach, describe, expect, it } from "vitest";
import {
  buildErrorFeedbackHref,
  clampViewportRect,
  consumeStoredErrorFeedbackCapture,
  sanitizeXmlText,
  storeErrorFeedbackCapture,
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

  it("strips XML 1.0 illegal control characters while keeping CJK, tabs, and newlines", () => {
    const raw = "输出\x1b[32mok\x00\x07\t第一行\n第二行";
    expect(sanitizeXmlText(raw)).toBe("输出[32mok\t第一行\n第二行");
  });

  it("builds feedback URLs with explicit or inferred categories and preserves cropRegion in sessionStorage", () => {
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
        captured: true,
      }),
    ).toBe(
      "/app/smoke/feedback?category=failure&failureCode=PI_TASK_STORAGE_UNAVAILABLE&workSessionId=ws_123&captured=1",
    );

    storeErrorFeedbackCapture({
      workspaceSlug: "smoke",
      screenshotDataUrl: "data:image/png;base64,AAAA",
      errorText: "测试报错",
      failureCode: "PI_TASK_STORAGE_UNAVAILABLE",
      cropRegion: { x: 120, y: 80, width: 640, height: 360 },
    });

    const consumed = consumeStoredErrorFeedbackCapture("smoke");
    expect(consumed).toMatchObject({
      screenshotDataUrl: "data:image/png;base64,AAAA",
      errorText: "测试报错",
      failureCode: "PI_TASK_STORAGE_UNAVAILABLE",
      cropRegion: { x: 120, y: 80, width: 640, height: 360 },
    });
    expect(consumeStoredErrorFeedbackCapture("smoke")).toBeNull();
  });
});
