"use client";

import { createContext, useContext } from "react";

export type SessionArtifactItem = {
  id: string;
  name: string;
  url?: string;
  textContent?: string;
  mimeType?: string;
  size?: number;
  producer?: string;
};

export type ArtifactInspectorValue = {
  selectedArtifactId: string | null;
  /** Opens the artifact in the desktop side panel; returns false to use modal fallback. */
  openArtifact: (artifact: SessionArtifactItem) => boolean;
};

export const ArtifactInspectorContext =
  createContext<ArtifactInspectorValue | null>(null);

export function useArtifactInspector() {
  return useContext(ArtifactInspectorContext);
}
