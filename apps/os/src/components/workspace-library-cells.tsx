import { germanCopy } from "@/shared/os-copy-de";
import { Lock, Star } from "@phosphor-icons/react";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import type { ReactNode } from "react";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { WorkspaceMutedIcon } from "@/components/workspace-muted-icon";
import { WorkspaceUnreadBadge } from "@/components/workspace-unread-badge";
import { EntityAvatar } from "@/shared/entity-avatar";

export function WorkspaceAccess({
	workspace,
}: {
	workspace: Pick<OsWorkspace, "visibility" | "sharedWithOthers">;
}) {
	if (workspace.sharedWithOthers)
		return (
			<Text as="span" role="label" tone="secondary">
				{germanCopy("Shared", "Geteilt")}
			</Text>
		);
	return workspace.visibility === "private" ? (
		<PrivateWorkspaceBadge />
	) : (
		<Text as="span" role="label" tone="secondary">
			{germanCopy("Organization", "Organisation")}
		</Text>
	);
}

/** A private workspace is visible only to the member who owns it. */
function PrivateWorkspaceBadge() {
	return (
		<Text
			as="span"
			role="label"
			tone="secondary"
			className="flex shrink-0 items-center gap-1"
			title="Private: only you and your own tedis and agents can see this workspace"
		>
			<Lock size={11} aria-hidden="true" />
			Only you
		</Text>
	);
}

export function WorkspaceIdentity({
	workspace,
	description,
	href,
	meta,
	pinned = false,
}: {
	workspace: Pick<
		OsWorkspace,
		"id" | "name" | "visibility" | "iconUrl" | "sharedWithOthers"
	>;
	description?: string | null;
	href?: string;
	pinned?: boolean;
	/** A quiet line under the description, such as the last-opened date. */
	meta?: ReactNode;
}) {
	return (
		<>
			<EntityAvatar
				id={workspace.id}
				name={workspace.name}
				role={workspace.visibility === "private" ? "private" : undefined}
				image={workspace.iconUrl}
				imageFit="contain"
				kind="workspace"
				className="size-9"
			/>
			<span className="grid min-w-0 flex-1 gap-0.5">
				<span className="flex min-w-0 flex-wrap items-center gap-2">
					{href ? (
						<Link
							href={href}
							variant="record"
							className="inline-flex min-w-0 items-center wrap-anywhere type-tedix-body aria-[current=page]:font-medium max-sm:min-h-0 coarse:min-h-0 after:absolute after:inset-0 after:content-['']"
						>
							{workspace.name}
						</Link>
					) : (
						<Text as="span" role="body" className="min-w-0 wrap-anywhere">
							{workspace.name}
						</Text>
					)}
					{pinned ? (
						<Star
							size={14}
							weight="fill"
							className="shrink-0 text-kumo-link"
							aria-label={germanCopy("Pinned", "Angeheftet")}
						/>
					) : null}
					<WorkspaceMutedIcon workspaceId={workspace.id} />
					<WorkspaceUnreadBadge
						workspaceId={workspace.id}
						name={workspace.name}
					/>
					<span className="md:hidden">
						<WorkspaceAccess workspace={workspace} />
					</span>
				</span>
				{description ? (
					<Text
						as="span"
						role="label"
						tone="secondary"
						className="line-clamp-2 wrap-anywhere whitespace-normal"
					>
						{description}
					</Text>
				) : null}
				{meta}
			</span>
		</>
	);
}
