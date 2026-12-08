const LEAF_REWIND_PREFIX = "leaf:";

export function encodePiLeafRewind(leafEntryId: string): string {
  return `${LEAF_REWIND_PREFIX}${leafEntryId}`;
}

export function parsePiRewindTarget(value: string | null | undefined): {
  navigateBeforeEntryId?: string;
  navigateToEntryId?: string;
} {
  if (!value) return {};
  if (value.startsWith(LEAF_REWIND_PREFIX)) {
    const leaf = value.slice(LEAF_REWIND_PREFIX.length);
    return leaf ? { navigateToEntryId: leaf } : {};
  }
  return { navigateBeforeEntryId: value };
}
