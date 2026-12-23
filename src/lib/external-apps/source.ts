export type ExternalAppSource = {
  id: string;
  name: string;
  via: "api" | "widget";
};

export const EXTERNAL_APP_SOURCE_SELECT = {
  appId: true,
  widgetPublicId: true,
  app: { select: { id: true, name: true } },
} as const;

export function toExternalAppSource(
  row:
    | {
        widgetPublicId: string | null;
        app: { id: string; name: string };
      }
    | null
    | undefined,
): ExternalAppSource | null {
  if (!row) return null;
  return {
    id: row.app.id,
    name: row.app.name,
    via: row.widgetPublicId ? "widget" : "api",
  };
}
