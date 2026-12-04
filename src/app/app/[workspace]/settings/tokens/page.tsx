import { redirect } from "next/navigation";

// Keep old bookmarks working; personal tokens live in account settings.
export default async function TokensPage({
  params,
}: {
  params: Promise<{ workspace: string }>;
}) {
  const { workspace } = await params;
  redirect(
    `/app/${encodeURIComponent(workspace)}/settings/account?section=tokens`,
  );
}
