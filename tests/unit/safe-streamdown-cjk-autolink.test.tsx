import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SafeStreamdown } from "@/components/dashboard/SafeStreamdown";

function renderMarkdown(markdown: string) {
  const { container } = render(
    <SafeStreamdown assistant mode="static">
      {markdown}
    </SafeStreamdown>,
  );
  return container;
}

describe("SafeStreamdown autolink literals in CJK prose", () => {
  it("ends a bold URL before the closing ** and full-width punctuation", () => {
    const container = renderMarkdown("**https://example.com**，后面的文字");

    const strong = container.querySelector('[data-streamdown="strong"]');
    expect(strong?.textContent).toBe("https://example.com");
    expect(container.querySelector("p")?.textContent).toBe(
      "https://example.com，后面的文字",
    );
  });

  it("keeps non-punctuation CJK characters inside the URL", () => {
    const container = renderMarkdown("见 https://example.com/路径?q=中文。");

    expect(container.querySelector("p")?.textContent).toBe(
      "见 https://example.com/路径?q=中文。",
    );
    expect(
      container.querySelector('[data-streamdown="link"]')?.textContent,
    ).toBe("https://example.com/路径?q=中文");
  });
});
