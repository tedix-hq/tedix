import {
	CalendarResourcePicker,
	calendarResourceSelection,
} from "./calendar-resource-picker";
import { WorkspaceCalendarCoordinator } from "./workspace-calendar-coordinator";
import { WorkspaceSkillDraftPanel } from "./workspace-skill-draft-panel";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	isWorkspaceLinkResource,
	isWorkspaceSkillResource,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Text } from "@/components/kumo/text";
import { SectionEyebrow } from "@/components/section-eyebrow";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import {
	connectionsOverviewQueryOptions,
	connectionsPageInput,
} from "@/lib/query-options/connections";
import { workspaceResourcesQueryOptions } from "@/lib/query-options/workspaces";
import { AddResourceDialog } from "./add-resource-dialog";
import { useRepositoryWork } from "./repository-resource-row";
import { ResourceList } from "./resource-list";

export function WorkspaceResourcesPanel({
	workspaceId,
}: {
	workspaceId: string;
}) {
	const queryClient = useQueryClient();
	const query = useQuery(workspaceResourcesQueryOptions(workspaceId));
	const personalAccounts = useQuery(
		connectionsOverviewQueryOptions({
			...connectionsPageInput("personal"),
			accountChecks: "later",
		}),
	);
	const sharedAccounts = useQuery(
		connectionsOverviewQueryOptions({
			...connectionsPageInput("organization"),
			accountChecks: "later",
		}),
	);
	const [open, setOpen] = useState(false);
	const [calendarOpen, setCalendarOpen] = useState(false);
	const resources = (query.data?.items ?? []).filter(
		(resource) => !isWorkspaceLinkResource(resource),
	);
	const accountPage = personalAccounts.data;
	const accountsTruncated =
		accountPage && accountPage.total > accountPage.rows.length;
	const accountRows = [
		...(accountPage?.rows ?? []),
		...(sharedAccounts.data?.rows ?? []),
	];
	const providers = accountRows.map(({ provider }) => ({
		appId: provider.appId,
		providerName: provider.name,
	}));
	const connections = accountRows
		.filter((row) =>
			row.scope === "user"
				? row.connectionInstanceId && row.hasStoredGrant
				: !row.connectionInstanceId && row.references.length > 0,
		)
		.map((row) => ({
			appId: row.provider.appId,
			providerName: row.provider.name,
			tokenScope: row.scope,
			connectionInstanceId: row.connectionInstanceId,
			instanceLabel: row.instanceLabel,
		}));
	const refresh = () =>
		queryClient.invalidateQueries({
			queryKey: workspaceResourcesQueryOptions(workspaceId).queryKey,
		});
	const attachCalendar = useMutation({
		mutationFn: (choice: Parameters<typeof calendarResourceSelection>[0]) =>
			osApi.osWorkspaces.resources.create({
				workspaceId,
				selection: calendarResourceSelection(choice),
			}),
		onSuccess: async () => {
			await refresh();
			setCalendarOpen(false);
		},
	});
	const { openRepositoryAction, repositoryWorkDialog } =
		useRepositoryWork(workspaceId);
	return (
		<section className="grid gap-3" data-workspace-resources-panel>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<SectionEyebrow
					title="Attached resources"
					count={query.data ? resources.length : undefined}
				/>
				<div className="flex flex-wrap items-center gap-2">
					<Button
						size="sm"
						variant="outline"
						onClick={() => setCalendarOpen(true)}
					>
						Choose calendar
					</Button>
					<Button size="sm" variant="outline" onClick={() => setOpen(true)}>
						Attach resource
					</Button>
				</div>
			</div>
			{personalAccounts.isError && (
				<LoadError
					title="Could not load personal accounts"
					onRetry={() => personalAccounts.refetch()}
					retrying={personalAccounts.isFetching}
				/>
			)}
			{accountsTruncated && (
				<Text as="p" role="caption" tone="secondary">
					Only {accountPage.rows.length} of {accountPage.total} personal
					accounts were loaded. Some accounts may be missing when you attach a
					resource.
				</Text>
			)}
			{sharedAccounts.isError && (
				<LoadError
					title="Could not load shared accounts"
					onRetry={() => sharedAccounts.refetch()}
					retrying={sharedAccounts.isFetching}
				/>
			)}
			{sharedAccounts.data?.hasMore && (
				<Text as="p" role="caption" tone="secondary">
					Some shared accounts may be missing when you attach a resource.
				</Text>
			)}
			{resources.some(
				(resource) =>
					resource.status === "active" && resource.resourceType === "calendar",
			) && <WorkspaceCalendarCoordinator workspaceId={workspaceId} />}
			<WorkspaceSkillDraftPanel
				workspaceId={workspaceId}
				resources={(query.data?.items ?? []).filter(isWorkspaceSkillResource)}
			/>
			<ResourceList
				workspaceId={workspaceId}
				query={query}
				resources={resources}
				providers={providers}
				connections={connections}
				refresh={refresh}
				openRepositoryAction={openRepositoryAction}
			/>
			{repositoryWorkDialog}
			<Dialog
				open={calendarOpen}
				onOpenChange={(nextOpen) => {
					setCalendarOpen(nextOpen);
					if (!nextOpen) attachCalendar.reset();
				}}
			>
				<DialogContent size="base">
					<DialogHeader>
						<DialogTitle>Choose a calendar</DialogTitle>
						<DialogDescription>
							Select an account and a calendar it can actually read.
						</DialogDescription>
					</DialogHeader>
					<CalendarResourcePicker
						disabled={attachCalendar.isPending}
						onSelect={(choice) => attachCalendar.mutate(choice)}
					/>
					{attachCalendar.isError && (
						<Text as="p" tone="error">
							{errorMessage(
								attachCalendar.error,
								"Could not attach the calendar.",
							)}
						</Text>
					)}
				</DialogContent>
			</Dialog>
			<AddResourceDialog
				workspaceId={workspaceId}
				open={open}
				setOpen={setOpen}
				connections={connections}
				connectionsLoaded={
					sharedAccounts.isSuccess &&
					!sharedAccounts.data.hasMore &&
					personalAccounts.isSuccess &&
					!accountsTruncated
				}
				refresh={refresh}
			/>
		</section>
	);
}
