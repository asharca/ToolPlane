"use client";

import { useReducedMotion } from "motion/react";
import { useEffect, useEffectEvent, useState } from "react";
import { graphemes } from "@/lib/graphemes";

/** While streaming, the pending backlog is paced to be shown within this window. */
const CATCH_UP_MS = 250;
/** After the stream ends, the remainder plays out linearly within this window. */
const DRAIN_MS = 300;
/** Slowest reveal pace (UTF-16 units per ms) so a small backlog never trickles. */
const MIN_UNITS_PER_MS = 0.04;
/** A backlog this large is shown at once rather than delaying text further. */
const MAX_BACKLOG = 4000;
const FRAME_MS = 1000 / 60;
/** Caps the step after a stalled or hidden tab so the pace stays bounded. */
const MAX_FRAME_MS = 100;

type Reveal = {
  /** Length of the prefix this loop has revealed so far. */
  length?: number;
  /** Fractional units owed by the pace but not yet revealed. */
  carry: number;
  /** When the post-stream drain must finish. */
  deadline?: number;
  previous?: number;
};

/** End of the first grapheme in `text` that ends at or after `target`, scanning from the boundary `from`. */
function graphemeEnd(text: string, from: number, target: number): number {
  let end = from;
  for (const grapheme of graphemes(text.slice(from))) {
    end += grapheme.length;
    if (end >= target) break;
  }
  return end;
}

/**
 * Paces streamed text so it appears grapheme by grapheme on animation frames
 * instead of in network-sized bursts. Text present on mount is shown whole
 * (history, reloads and reconnects never replay); growth is paced once the
 * text has streamed, adapting the speed to the backlog, and while `streaming`
 * is off the remainder drains within ~300ms. A block can stop being the live
 * slot (a later step started) and still grow, so pacing never switches back
 * off. Text that never streamed (editor previews), replacements that do not
 * extend the shown text, oversized backlogs and reduced motion show the text
 * immediately.
 */
export function useSmoothText(text: string, streaming: boolean): string {
  const reduce = useReducedMotion() ?? false;
  const [shown, setShown] = useState(text);
  const [paced, setPaced] = useState(streaming);
  if (streaming && !paced) setPaced(true);
  const smooth =
    (streaming || paced) &&
    !reduce &&
    text.length - shown.length <= MAX_BACKLOG &&
    text.startsWith(shown);
  if (!smooth && shown !== text) setShown(text);
  const pending = smooth && shown !== text;

  const step = useEffectEvent((reveal: Reveal, now: number) => {
    const elapsed =
      reveal.previous === undefined
        ? FRAME_MS
        : Math.min(now - reveal.previous, MAX_FRAME_MS);
    reveal.previous = now;
    reveal.length ??= shown.length;
    const from = reveal.length;
    const backlog = text.length - from;
    if (backlog <= 0) return;
    if (streaming) reveal.deadline = undefined;
    else reveal.deadline ??= now + DRAIN_MS;
    const horizon =
      reveal.deadline === undefined
        ? CATCH_UP_MS
        : Math.max(reveal.deadline - now, FRAME_MS);
    reveal.carry += Math.max(MIN_UNITS_PER_MS, backlog / horizon) * elapsed;
    if (reveal.carry < 1) return;
    const end = graphemeEnd(text, from, from + Math.floor(reveal.carry));
    reveal.carry = end < text.length ? reveal.carry - (end - from) : 0;
    reveal.length = end;
    setShown(text.slice(0, end));
  });

  useEffect(() => {
    if (!pending) return;
    const reveal: Reveal = { carry: 0 };
    let frame = requestAnimationFrame(function tick(now) {
      step(reveal, now);
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [pending]);

  return smooth ? shown : text;
}
