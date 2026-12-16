import { SignOut, UsersThree, X } from "@phosphor-icons/react";
import { WithTooltip } from "@/components/kumo/tooltip";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { OsSharedWorkspace } from "@tedix/api-contract/schemas/os-collaborators";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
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
				<ul className="m-0 grid list-none divide-y divide-kumo-line p-0">
					{items.map((item) => (
						<li
							key={item.workspaceId}
							className="flex min-h-11 items-center gap-3 py-1"
						>
							<UsersThree size={16} className="shrink-0 text-kumo-subtle" />
							<span className="grid min-w-0 flex-1">
								<span className="flex min-w-0 items-center gap-2">
									<Link
										href={`/shared/workspace/${item.workspaceId}`}
										className="truncate"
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
									className="truncate"
								>
									{item.ownerName ? `${item.ownerName} · ` : ""}
									{item.isNew
										? `shared ${relativeTime(item.lastOpenedAt)}, not opened yet`
										: `opened ${relativeTime(item.lastOpenedAt)}`}
								</Text>
							</span>
							<WithTooltip label="Hide from this list">
								<Button
									size="icon-sm"
									variant="ghost"
									aria-label={`Hide ${item.title}`}
									disabled={dismiss.isPending}
									onClick={() => dismiss.mutate(item.workspaceId)}
								>
									<X size={14} />
								</Button>
							</WithTooltip>
							<WithTooltip label="Leave workspace">
								<Button
									size="icon-sm"
									variant="ghost"
									aria-label={`Leave ${item.title}`}
									onClick={() => setLeaving(item)}
								>
									<SignOut size={14} />
								</Button>
							</WithTooltip>
						</li>
					))}
				</ul>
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
