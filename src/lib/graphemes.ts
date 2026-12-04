const segmenter =
  typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : undefined;

/**
 * Yields user-perceived characters, so emoji sequences, flags, surrogate pairs
 * and combining marks are never split. Falls back to code points on engines
 * without `Intl.Segmenter`.
 */
export function* graphemes(text: string): Generator<string, void, undefined> {
  if (!segmenter) {
    yield* text;
    return;
  }
  for (const { segment } of segmenter.segment(text)) yield segment;
}
