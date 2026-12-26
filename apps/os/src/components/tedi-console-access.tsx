import { SettingsRow } from "@/components/kumo/settings-row";
import { Label } from "@/components/kumo/label";
import { LoadError, Alert, AlertDescription } from "@/components/kumo/alert";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { osQuery } from "@/lib/os-query-options";
import { activeWorkspacesQueryOptions } from "@/lib/query-options/workspaces";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import {
	SectionHeader,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import { Switch } from "@/components/kumo/switch";
import { Checkbox } from "@/components/kumo/checkbox";
import { Button } from "@/components/kumo/button";
import { Skeleton } from "@/components/kumo/skeleton";
import { ListSkeleton } from "@/components/list-skeleton";
import { toast } from "@/components/kumo/toast";
export function TediConsoleAccess({ tediId }: { tediId: string }) {
	const context = useOsOperationalContext();
	const admin =
		context.isSuccess &&
		context.data?.authority.authType === "user" &&
		["owner", "admin", "tenant-admin"].includes(
			context.data.authority.role ?? "",
		);
	if (!admin) return null;
	return <ConsoleAccessForm key={tediId} tediId={tediId} />;
}

function ConsoleAccessForm({ tediId }: { tediId: string }) {
	const queryClient = useQueryClient();
	const options = osQuery.tediConsole.getGrant.queryOptions({
		input: { tediId },
	});
	const grant = useQuery(options);
	const workspaces = useQuery(activeWorkspacesQueryOptions());
	const [draft, setDraft] = useState<{
		source: typeof grant.data;
		enabled: boolean;
		workspaceIds: string[];
	} | null>(null);
	const current = draft?.source === grant.data ? draft : grant.data;
	const enabled = current?.enabled ?? false;
	const workspaceIds = (current?.workspaceIds ?? []).filter((id) =>
		workspaces.data?.items.some((workspace) => workspace.id === id),
	);
	const readsReady =
		grant.isSuccess &&
		!grant.isFetching &&
		!grant.isPlaceholderData &&
		workspaces.isSuccess &&
		!workspaces.isFetching &&
		!workspaces.isPlaceholderData;
	const save = useMutation({
		...osQuery.tediConsole.setGrant.mutationOptions(),
		onSuccess: async () => {
			await queryClient.invalidateQueries({ queryKey: options.queryKey });
			toast.success("Console access saved; previous sessions revoked");
		},
		onError: () => toast.error("Console access could not be saved"),
	});
	const disabled = !readsReady || save.isPending;
	const canSave = !disabled && (!enabled || workspaceIds.length > 0);
	return (
		<SettingsSection>
			<SectionHeader>
				<SectionTitle>Console access</SectionTitle>
			</SectionHeader>
			<SettingsSectionContent className="space-y-4">
				{grant.isError ? (
					<LoadError
						title="Console access settings are unavailable"
						help="Try again before saving."
						error={grant.error}
						onRetry={() => void grant.refetch()}
						retrying={grant.isFetching}
					/>
				) : null}
				{grant.isPending ? (
					<Skeleton className="h-14" aria-hidden />
				) : (
					<SettingsRow
						title={
							<Label htmlFor="console-access-enabled">
								Allow console access (read-only)
							</Label>
						}
						description="The tedi signs in as itself. Choose the Workspaces it may read. Console sessions cannot write or approve changes."
					>
						<Switch
							id="console-access-enabled"
							checked={enabled}
							disabled={disabled}
							onCheckedChange={(value) =>
								setDraft({ source: grant.data, enabled: value, workspaceIds })
							}
						/>
					</SettingsRow>
				)}
				{workspaces.isPending ? (
					<ListSkeleton rows={2} rowClassName="h-11" />
				) : null}
				{workspaces.isError ? (
					<LoadError
						title="Workspaces are unavailable"
						help="Try again before saving."
						error={workspaces.error}
						onRetry={() => void workspaces.refetch()}
						retrying={workspaces.isFetching}
					/>
				) : null}
				{workspaces.isSuccess && !workspaces.data.items.length ? (
					<p className="m-0 text-kumo-subtle type-tedix-body">
						No active Workspaces are available. Console access needs at least
						one Workspace when enabled.
					</p>
				) : null}
				<div className="grid justify-items-start gap-1 [&_label]:min-h-11! [&_label]:min-w-0 [&_label]:break-words">
					{workspaces.data?.items.map((workspace) => (
						<Checkbox
							key={workspace.id}
							label={workspace.name}
							checked={workspaceIds.includes(workspace.id)}
							disabled={!enabled || disabled}
							onCheckedChange={(checked) =>
								setDraft({
									source: grant.data,
									enabled,
									workspaceIds: checked
										? [...workspaceIds, workspace.id]
										: workspaceIds.filter((id) => id !== workspace.id),
								})
							}
						/>
					))}
				</div>
				{save.isError ? (
					<Alert variant="destructive">
						<AlertDescription>
							Console access could not be saved. Your selections are kept; try
							saving again.
						</AlertDescription>
					</Alert>
				) : null}
				<Button
					disabled={!canSave}
					onClick={() => {
						if (canSave) save.mutate({ tediId, enabled, workspaceIds });
					}}
				>
					Save console access
				</Button>
			</SettingsSectionContent>
		</SettingsSection>
	);
}
