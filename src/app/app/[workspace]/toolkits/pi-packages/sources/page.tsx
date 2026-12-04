import { redirect } from "next/navigation";

export default async function LegacyResourceSourcesPage({
  params,
}: {
  params: Promise<{ workspace: string }>;
}) {
  const { workspace } = await params;
  redirect(`/app/${encodeURIComponent(workspace)}/plugins/sources`);
}
