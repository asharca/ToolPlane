"use client";

import { useRouter } from "next/navigation";
import { type ReactNode, useState } from "react";
import { useTranslations } from "next-intl";
import {
  ArrowRightLeft,
  LogOut,
  Mail,
  MoreHorizontal,
  Send,
  ShieldCheck,
  Trash2,
  UserMinus,
  UserPlus,
  Search,
} from "lucide-react";
import { Button } from "@/components/motion/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/motion/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/motion/popover";
import {
  CenterMorphModal,
  CenterMorphModalContent,
  CenterMorphModalTrigger,
} from "@/components/motion/center-morph-modal";
import { FormSelect } from "@/components/ui/FormSelect";
import { ConfirmActionDialog } from "@/components/dashboard/ConversationUxPrimitives";
import { DashboardHeader } from "@/components/dashboard/DashboardHeader";
import {
  DashboardFilterInput,
  DashboardEmptyState,
  DashboardToolbar,
  DashboardSection,
} from "@/components/dashboard/DashboardUI";
import { notify } from "@/components/dashboard/Toaster";
import {
  leaveWorkspaceAction,
  removeWorkspaceMemberAction,
  revokeWorkspaceInvitationAction,
  setWorkspaceMemberRoleAction,
} from "@/lib/workspace/management-actions";
import { InviteMemberDialogContent } from "./InviteMemberDialog";

export type WorkspaceRole = "owner" | "admin" | "member";

export type WorkspaceMemberItem = {
  userId: string;
  name: string;
  email: string;
  role: WorkspaceRole;
  joined: string;
  isSelf: boolean;
};

export type WorkspaceInvitationItem = {
  id: string;
  email: string;
  expires: string;
  expired: boolean;
};

export function WorkspaceMembers({
  slug,
  members,
  invitations,
  canManage,
}: {
  slug: string;
  members: WorkspaceMemberItem[];
  invitations: WorkspaceInvitationItem[];
  /** Owner-only: invite, assign roles, remove members, revoke invitations. */
  canManage: boolean;
}) {
  const t = useTranslations("console.members");
  const [query, setQuery] = useState("");
  const [invite, setInvite] = useState({ open: false, email: "", key: 0 });
  const [inviteBusy, setInviteBusy] = useState(false);
  const term = query.trim().toLocaleLowerCase();
  const matches = (...values: string[]) =>
    !term || values.some((value) => value.toLocaleLowerCase().includes(term));
  const visibleMembers = members.filter((member) =>
    matches(member.name, member.email),
  );
  const visibleInvitations = invitations.filter((invitation) =>
    matches(invitation.email),
  );
  const openInvite = (email = "") =>
    setInvite((state) => ({ open: true, email, key: state.key + 1 }));

  return (
    <div className="space-y-6">
      <DashboardHeader title={t("members")} visible />
      <DashboardToolbar
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <RolePermissions />
            {canManage ? (
              <CenterMorphModal
                open={invite.open}
                onOpenChange={(open) => {
                  if (!inviteBusy) setInvite((state) => ({ ...state, open }));
                }}
              >
                <CenterMorphModalTrigger>
                  <Button
                    type="button"
                    variant="primary"
                    size="md"
                    onClick={(event) => {
                      event.preventDefault();
                      openInvite();
                    }}
                  >
                    <UserPlus className="size-4" aria-hidden />
                    {t("invite")}
                  </Button>
                </CenterMorphModalTrigger>
                <CenterMorphModalContent
                  ariaLabel={t("invite")}
                  dismissible={!inviteBusy}
                  showCloseButton={!inviteBusy}
                >
                  <InviteMemberDialogContent
                    key={invite.key}
                    slug={slug}
                    initialEmail={invite.email}
                    onBusyChange={setInviteBusy}
                  />
                </CenterMorphModalContent>
              </CenterMorphModal>
            ) : null}
          </div>
        }
      >
        <DashboardFilterInput
          value={query}
          onChange={setQuery}
          placeholder={t("search")}
          width="w-full sm:w-72"
        />
      </DashboardToolbar>
      {visibleMembers.length ? (
        <RowList>
          {visibleMembers.map((member) => (
            <MemberRow
              // Remount after a server refresh so the role control resyncs.
              key={`${member.userId}:${member.role}`}
              slug={slug}
              member={member}
              canManage={canManage}
            />
          ))}
        </RowList>
      ) : (
        <DashboardEmptyState icon={Search} title={t("noMatches")} />
      )}

      {canManage && visibleInvitations.length ? (
        <DashboardSection
          title={t("pendingInvitations")}
          count={invitations.length}
        >
          <RowList>
            {visibleInvitations.map((invitation) => (
              <InvitationRow
                key={invitation.id}
                slug={slug}
                invitation={invitation}
                onReinvite={() => openInvite(invitation.email)}
              />
            ))}
          </RowList>
        </DashboardSection>
      ) : null}
    </div>
  );
}

function RowList({ children }: { children: ReactNode }) {
  return (
    <ul className="divide-y divide-border rounded-xl border border-border bg-card">
      {children}
    </ul>
  );
}

function Avatar({ children }: { children: ReactNode }) {
  return (
    <span
      aria-hidden
      className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-semibold text-primary-foreground"
    >
      {children}
    </span>
  );
}

function useRoleLabel() {
  const t = useTranslations("console.members");
  return (role: WorkspaceRole) =>
    role === "owner"
      ? t("ownerRole")
      : role === "admin"
        ? t("adminRole")
        : t("memberRole");
}

function MemberRow({
  slug,
  member,
  canManage,
}: {
  slug: string;
  member: WorkspaceMemberItem;
  canManage: boolean;
}) {
  const t = useTranslations("console.members");
  const workspaces = useTranslations("console.workspaces");
  const roleLabel = useRoleLabel();
  const [role, setRole] = useState(member.role);
  const [saving, setSaving] = useState(false);
  const editable = canManage && member.role !== "owner" && !member.isSelf;
  const removable = canManage && member.role !== "owner" && !member.isSelf;
  const leavable = member.isSelf && member.role !== "owner";
  const transferable = member.isSelf && member.role === "owner" && canManage;

  const changeRole = async (next: string) => {
    if ((next !== "admin" && next !== "member") || next === role) return;
    const previous = role;
    setRole(next);
    setSaving(true);
    const form = new FormData();
    form.set("workspace", slug);
    form.set("memberId", member.userId);
    form.set("role", next);
    try {
      const result = await setWorkspaceMemberRoleAction({}, form);
      if (result.error) {
        setRole(previous);
        notify(result.error, { severity: "error" });
      } else {
        notify(t("roleUpdated", { name: member.name, role: roleLabel(next) }));
      }
    } catch {
      setRole(previous);
      notify(workspaces("errors.failed"), { severity: "error" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <Avatar>{member.name.slice(0, 1).toUpperCase()}</Avatar>
      <div className="min-w-0 flex-1">
        <p className="flex min-w-0 items-center gap-1.5 text-sm font-medium">
          <span className="truncate">{member.name}</span>
          {member.isSelf ? (
            <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[11px] font-normal leading-none text-muted-foreground">
              {t("you")}
            </span>
          ) : null}
        </p>
        <p className="truncate text-xs text-muted-foreground">{member.email}</p>
      </div>
      <span className="hidden shrink-0 text-xs text-muted-foreground md:block">
        {t("joinedOn", { date: member.joined })}
      </span>
      <div className="w-28 shrink-0 sm:w-36">
        {editable ? (
          <FormSelect
            label={t("roleFor", { name: member.name })}
            value={role}
            onValueChange={(next) => void changeRole(next)}
            disabled={saving}
            options={[
              { value: "member", label: t("memberRole") },
              { value: "admin", label: t("adminRole") },
            ]}
          />
        ) : (
          <span className="block px-3 text-sm text-muted-foreground">
            {roleLabel(role)}
          </span>
        )}
      </div>
      <MemberRowMenu
        slug={slug}
        member={member}
        removable={removable}
        leavable={leavable}
        transferable={transferable}
      />
    </li>
  );
}

function InvitationRow({
  slug,
  invitation,
  onReinvite,
}: {
  slug: string;
  invitation: WorkspaceInvitationItem;
  onReinvite: () => void;
}) {
  const t = useTranslations("console.members");
  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <span
        aria-hidden
        className="flex size-9 shrink-0 items-center justify-center rounded-full border border-dashed border-border text-muted-foreground"
      >
        <Mail className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{invitation.email}</p>
        <p
          className={
            invitation.expired
              ? "text-xs text-amber-600 dark:text-amber-400"
              : "text-xs text-muted-foreground"
          }
        >
          {invitation.expired
            ? t("expired")
            : t("expiresOn", { date: invitation.expires })}
        </p>
      </div>
      <InvitationRowMenu
        slug={slug}
        invitation={invitation}
        onReinvite={onReinvite}
      />
    </li>
  );
}

function MemberRowMenu({
  slug,
  member,
  removable,
  leavable,
  transferable,
}: {
  slug: string;
  member: WorkspaceMemberItem;
  removable: boolean;
  leavable: boolean;
  transferable: boolean;
}) {
  const router = useRouter();
  const t = useTranslations("console.members");
  const common = useTranslations("common");
  const workspaces = useTranslations("console.workspaces");
  const [confirmKind, setConfirmKind] = useState<"remove" | "leave" | null>(
    null,
  );
  const [busy, setBusy] = useState(false);

  if (!removable && !leavable && !transferable) {
    return <span aria-hidden className="size-8 shrink-0" />;
  }

  async function runConfirm() {
    if (!confirmKind || busy) return;
    setBusy(true);
    const form = new FormData();
    form.set("workspace", slug);
    if (confirmKind === "remove") form.set("memberId", member.userId);
    try {
      const result =
        confirmKind === "remove"
          ? await removeWorkspaceMemberAction({}, form)
          : await leaveWorkspaceAction({}, form);
      if (result?.error) notify(result.error, { severity: "error" });
      else if (confirmKind === "remove") {
        notify(t("removed", { name: member.name }));
      }
      setConfirmKind(null);
    } catch (error) {
      if (isRedirect(error)) throw error;
      notify(workspaces("errors.failed"), { severity: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t("actionsFor", { name: member.name })}
            className="size-8 shrink-0"
          >
            <MoreHorizontal className="size-4" aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-52">
          {removable ? (
            <DropdownMenuItem
              tone="destructive"
              onSelect={() => setConfirmKind("remove")}
            >
              <UserMinus className="size-3.5" aria-hidden />
              {t("remove")}
            </DropdownMenuItem>
          ) : leavable ? (
            <DropdownMenuItem
              tone="destructive"
              onSelect={() => setConfirmKind("leave")}
            >
              <LogOut className="size-3.5" aria-hidden />
              {t("leave")}
            </DropdownMenuItem>
          ) : transferable ? (
            <DropdownMenuItem
              onSelect={() =>
                router.push(
                  `/app/${encodeURIComponent(slug)}/settings#danger-zone`,
                )
              }
            >
              <ArrowRightLeft className="size-3.5" aria-hidden />
              {t("transferOwnership")}
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      <ConfirmActionDialog
        open={confirmKind !== null}
        title={confirmKind === "leave" ? t("leave") : t("remove")}
        description={
          confirmKind === "leave"
            ? t("leavePrompt")
            : t("removePrompt", { name: member.name })
        }
        confirmLabel={common("confirm")}
        cancelLabel={common("cancel")}
        destructive
        busy={busy}
        onClose={() => setConfirmKind(null)}
        onConfirm={runConfirm}
      />
    </>
  );
}

function InvitationRowMenu({
  slug,
  invitation,
  onReinvite,
}: {
  slug: string;
  invitation: WorkspaceInvitationItem;
  onReinvite: () => void;
}) {
  const t = useTranslations("console.members");
  const common = useTranslations("common");
  const workspaces = useTranslations("console.workspaces");
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [busy, setBusy] = useState(false);

  async function runRevoke() {
    if (busy) return;
    setBusy(true);
    const form = new FormData();
    form.set("workspace", slug);
    form.set("invitationId", invitation.id);
    try {
      const result = await revokeWorkspaceInvitationAction({}, form);
      if (result?.error) notify(result.error, { severity: "error" });
      else notify(t("revoked", { email: invitation.email }));
      setConfirmRevoke(false);
    } catch (error) {
      if (isRedirect(error)) throw error;
      notify(workspaces("errors.failed"), { severity: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t("actionsFor", { name: invitation.email })}
            className="size-8 shrink-0"
          >
            <MoreHorizontal className="size-4" aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-52">
          <DropdownMenuItem onSelect={onReinvite}>
            <Send className="size-3.5" aria-hidden />
            {t("reinvite")}
          </DropdownMenuItem>
          <DropdownMenuItem
            tone="destructive"
            onSelect={() => setConfirmRevoke(true)}
          >
            <Trash2 className="size-3.5" aria-hidden />
            {t("revoke")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <ConfirmActionDialog
        open={confirmRevoke}
        title={t("revoke")}
        description={t("revokePrompt", { email: invitation.email })}
        confirmLabel={common("confirm")}
        cancelLabel={common("cancel")}
        destructive
        busy={busy}
        onClose={() => setConfirmRevoke(false)}
        onConfirm={runRevoke}
      />
    </>
  );
}

function isRedirect(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "digest" in error &&
    typeof error.digest === "string" &&
    error.digest.startsWith("NEXT_REDIRECT")
  );
}

function RolePermissions() {
  const t = useTranslations("console.members");
  const roles: Array<[string, string]> = [
    [t("ownerRole"), t("ownerCapabilities")],
    [t("adminRole"), t("adminCapabilities")],
    [t("memberRole"), t("memberCapabilities")],
  ];
  return (
    <Popover align="end">
      <PopoverTrigger>
        <Button type="button" variant="ghost" size="sm">
          <ShieldCheck className="size-4" aria-hidden />
          {t("rolePermissions")}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-80 max-w-[calc(100vw-2rem)] p-4">
        <dl className="space-y-3 text-sm">
          {roles.map(([role, capabilities]) => (
            <div key={role}>
              <dt className="font-medium">{role}</dt>
              <dd className="mt-0.5 text-muted-foreground">{capabilities}</dd>
            </div>
          ))}
        </dl>
        <p className="mt-3 border-t border-border pt-3 text-xs text-muted-foreground">
          {t("platformRoleNote")}
        </p>
      </PopoverContent>
    </Popover>
  );
}
