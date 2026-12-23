"use client";

export async function copyText(text: string): Promise<boolean> {
  let timer: number | undefined;
  try {
    if (navigator.clipboard?.writeText) {
      await Promise.race([
        navigator.clipboard.writeText(text),
        new Promise<never>((_, reject) => {
          timer = window.setTimeout(
            () => reject(new Error("Clipboard timeout")),
            2000,
          );
        }),
      ]);
      return true;
    }
  } catch {
    /* Non-secure contexts and denied permissions use the native fallback. */
  } finally {
    window.clearTimeout(timer);
  }
  const active =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  const inputSelection =
    active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement
      ? {
          start: active.selectionStart,
          end: active.selectionEnd,
          direction: active.selectionDirection,
        }
      : null;
  const selection = window.getSelection();
  const ranges = selection
    ? Array.from({ length: selection.rangeCount }, (_, index) =>
        selection.getRangeAt(index).cloneRange(),
      )
    : [];
  const field = document.createElement("textarea");
  field.value = text;
  field.readOnly = true;
  field.setAttribute("aria-hidden", "true");
  field.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
  try {
    (active?.closest('[role="dialog"]') ?? document.body).append(field);
    field.focus();
    field.select();
    return (
      typeof document.execCommand === "function" && document.execCommand("copy")
    );
  } catch {
    return false;
  } finally {
    field.remove();
    active?.focus({ preventScroll: true });
    if (
      inputSelection?.start != null &&
      inputSelection.end != null &&
      (active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement)
    )
      active.setSelectionRange(
        inputSelection.start,
        inputSelection.end,
        inputSelection.direction ?? undefined,
      );
    else if (selection) {
      selection.removeAllRanges();
      ranges.forEach((range) => {
        selection.addRange(range);
      });
    }
  }
}
