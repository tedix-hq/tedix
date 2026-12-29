import { SignOut, UsersThree, X } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { OsSharedWorkspace } from "@tedix/api-contract/schemas/os-collaborators";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { RowActionsMenu } from "@/components/kumo/row-actions-menu";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { IconFrame } from "@/components/kumo/icon-frame";
import { Collection } from "@/components/kumo/page";
import { WorkspaceListRow } from "@/components/workspace-list-row";
import { MutationError } from "@/components/work-operations-shared";
import { LeaveWorkspaceDialog } from "@/components/workspace-leave";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osQueryKeys } from "@/lib/os-query-options";
import { sharedWorkspacesQueryOptions } from "@/lib/query-options/workspaces";
import { relativeTime } from "@/lib/time";

/**
 * Workspaces other people shared with you. One you were added to by name is
 * listed straight away and marked "New" until you open it; one you joined
 * through a link is listed once you open it. Dismissing hides an entry; it never changes access. Leaving gives the
 * access up, after a confirm. An entry whose access was revoked stays until
 * dismissed and opens to an access-denied page.
 */
export function SharedWorkspacesList() {
	const shared = useQuery(sharedWorkspacesQueryOptions());
	const queryClient = useQueryClient();
	const dismiss = useMutation({
		mutationFn: (workspaceId: string) =>
			osApi.osCollaborators.dismissShared({ workspaceId }),
		onSuccess: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.collaborators() }),
	});
	const [leaving, setLeaving] = useState<OsSharedWorkspace | null>(null);
	const items = shared.data?.items ?? [];
	if (shared.isError && items.length === 0) {
		return (
			<LoadError
				title="Could not load the workspaces shared with you"
				error={shared.error}
				onRetry={() => void shared.refetch()}
				retrying={shared.isFetching}
			/>
		);
	}
	if (items.length === 0) return null;
	return (
		<>
			<section className="grid gap-2" aria-label="Shared with you">
				<Text as="h2" role="section" className="m-0">
					Shared with you
				</Text>
				<Collection className="border-kumo-hairline">
					{items.map((item) => (
						<WorkspaceListRow key={item.workspaceId} className="relative">
							<IconFrame>
								<UsersThree size={18} aria-hidden />
							</IconFrame>
							<span className="grid min-w-0 flex-1 gap-0.5">
								<span className="flex min-w-0 items-center gap-2">
									<Link
										href={`/shared/workspace/${item.workspaceId}`}
										variant="record"
										className="inline-flex min-w-0 items-center wrap-anywhere type-tedix-body max-sm:min-h-0 coarse:min-h-0 after:absolute after:inset-0 after:content-['']"
									>
										{item.title}
									</Link>
									{item.isNew ? (
										<Badge variant="info" data-shared-new="">
											New
										</Badge>
									) : null}
								</span>
								<Text
									as="span"
									role="label"
									tone="secondary"
									className="wrap-anywhere"
								>
									{item.ownerName ? `${item.ownerName} · ` : ""}
									{item.isNew
										? `shared ${relativeTime(item.lastOpenedAt)}, not opened yet`
										: `opened ${relativeTime(item.lastOpenedAt)}`}
								</Text>
							</span>
							<div className="relative">
								<RowActionsMenu label={`Actions for ${item.title}`}>
									<DropdownMenuItem
										icon={<X />}
										disabled={dismiss.isPending}
										onClick={() => dismiss.mutate(item.workspaceId)}
									>
										Hide from this list
									</DropdownMenuItem>
									<DropdownMenuItem
										icon={<SignOut />}
										onClick={() => setLeaving(item)}
									>
										Leave workspace
									</DropdownMenuItem>
								</RowActionsMenu>
							</div>
						</WorkspaceListRow>
					))}
				</Collection>
				<MutationError error={dismiss.error} />
			</section>
			{leaving ? (
				<LeaveWorkspaceDialog
					workspaceId={leaving.workspaceId}
					workspaceName={leaving.title}
					onOpenChange={(open) => {
						if (!open) setLeaving(null);
					}}
				/>
			) : null}
		</>
	);
}
