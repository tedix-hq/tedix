import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";
import { Alert, LoadError } from "@/components/kumo/alert";
import { LoadingArea } from "@/components/loading-area";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import { Input } from "@/components/kumo/input";
import { SensitiveInput } from "@/components/kumo/sensitive-input";
import { isAuthorizationError } from "@/lib/orpc-error";
import { Collection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { Switch } from "@/components/kumo/switch";
import type { AppRuntimeTrigger } from "@tedix/api-contract/schemas/os-app-runtime";
import { absoluteTime, relativeTime } from "@/lib/time";
import { nextSkillScheduleFireAt } from "@tedix/api-contract/utils/cron-schedule";
import { SectionEyebrow } from "@/components/section-eyebrow";
import { availabilityLabel } from "@/components/workspace-resource-labels";
import { WorkspaceListRow } from "@/components/workspace-list-row";
import { osApi } from "@/lib/api";
import { canvasGadgetDetailQueryOptions } from "@/lib/query-options/workspace-apps";
import { osQuery } from "@/lib/os-query-options";
import { workspaceResourcesQueryOptions } from "@/lib/query-options/workspaces";

/** One resource an app declares, joined to what the workspace attached for it. */
export type AppConnectionRow = {
	slot: string;
	label: string;
	operations: readonly string[];
	resource: OsWorkspaceResource | null;
	status: "connected" | "needs_connection" | "not_attached";
};

function slotLabel(slot: string): string {
	const words = slot.replace(/_+/g, " ").trim();
	return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * The app's declared resources (`resourceGrants`), each matched to the active
 * workspace resource filling the same slot. The app can reach only these, and
 * only with the listed operations.
 */
export function appConnectionRows(
	manifest: OsGadgetManifest | null | undefined,
	resources: readonly OsWorkspaceResource[],
): AppConnectionRow[] {
	return (manifest?.resourceGrants ?? []).map((grant) => {
		const resource =
			resources.find(
				(candidate) =>
					candidate.slot === grant.slot && candidate.status === "active",
			) ?? null;
		return {
			slot: grant.slot,
			label: resource?.name ?? slotLabel(grant.slot),
			operations: grant.operations,
			resource,
			status: !resource
				? "not_attached"
				: !resource.availability || resource.availability.status === "available"
					? "connected"
					: "needs_connection",
		};
	});
}

const STATUS_BADGE: Record<
	AppConnectionRow["status"],
	{ variant: "secondary" | "error" | "outline" }
> = {
	connected: { variant: "secondary" },
	needs_connection: { variant: "error" },
	not_attached: { variant: "outline" },
};

function statusLabel(row: AppConnectionRow): string {
	if (row.status === "not_attached") return "Nothing attached";
	return availabilityLabel(row.resource?.availability?.status);
}

/**
 * The name to save for a renamed connection: trimmed, or null when there is
 * nothing to save (empty, unchanged, or longer than a name may be).
 */
function connectionRenameName(current: string, draft: string): string | null {
	const name = draft.trim();
	return name && name !== current && name.length <= 120 ? name : null;
}

/**
 * What a workspace app uses, in plain words: one row per declared resource
 * with how the code refers to it, what it may do, and whether it is ready.
 * Connect opens the workspace's connected-apps list, where the account
 * behind a resource is connected or reconnected. Rename changes the name
 * the workspace shows for a resource; Remove takes it out of the workspace,
 * for every app that used it, and leaves the connected account alone.
 */
export function WorkspaceAppConnections({
	workspaceId,
	gadgetId,
	onConnect,
}: {
	workspaceId: string;
	gadgetId: string;
	onConnect: () => void;
}) {
	const detail = useQuery(
		canvasGadgetDetailQueryOptions(workspaceId, gadgetId),
	);
	const resources = useQuery(workspaceResourcesQueryOptions(workspaceId));
	const manifest = detail.data?.currentRevision?.manifest;
	const rows = appConnectionRows(manifest, resources.data?.items ?? []);
	const loadError = detail.isError || resources.isError;
	const loading = !loadError && (detail.isPending || resources.isPending);
	const capabilities = manifest?.capabilities ?? [];
	const queryClient = useQueryClient();
	const [editing, setEditing] = useState<{
		slot: string;
		action: "rename" | "remove";
	} | null>(null);
	const [draft, setDraft] = useState("");
	const refresh = () =>
		queryClient.invalidateQueries({
			queryKey: workspaceResourcesQueryOptions(workspaceId).queryKey,
		});
	const rename = useMutation({
		mutationFn: (input: {
			resourceId: string;
			name: string;
			expectedUpdatedAt: string;
		}) => osApi.osWorkspaces.resources.rename({ workspaceId, ...input }),
		onSuccess: () => setEditing(null),
		onSettled: refresh,
	});
	const remove = useMutation({
		mutationFn: (input: { resourceId: string; expectedUpdatedAt: string }) =>
			osApi.osWorkspaces.resources.remove({ workspaceId, ...input }),
		onSuccess: () => setEditing(null),
		onSettled: refresh,
	});
	const busy = rename.isPending || remove.isPending;
	const start = (row: AppConnectionRow, action: "rename" | "remove") => {
		rename.reset();
		remove.reset();
		setDraft(row.label);
		setEditing({ slot: row.slot, action });
	};
	return (
		<section className="grid gap-3" data-app-connections>
			<WorkspaceAppTriggers workspaceId={workspaceId} gadgetId={gadgetId} />
			<SectionEyebrow
				title="Used by this app"
				count={detail.data ? rows.length : undefined}
				actions={
					<Button size="sm" variant="outline" onClick={onConnect}>
						Connect an app
					</Button>
				}
			/>
			{loadError ? (
				<LoadError
					error={detail.error ?? resources.error}
					onRetry={() => Promise.all([detail.refetch(), resources.refetch()])}
					retrying={detail.isFetching || resources.isFetching}
					title="What this app uses could not be loaded"
				/>
			) : loading ? (
				<LoadingArea className="h-16" label="Loading what this app uses" />
			) : null}
			{!loadError && !loading && detail.data && rows.length === 0 ? (
				<Text as="p" role="body" tone="secondary" className="m-0">
					This app uses no external resources. Declare one under{" "}
					<code>resourceGrants</code> in manifest.json.
				</Text>
			) : null}
			{rows.length > 0 ? (
				<Collection aria-label="Resources this app uses">
					{rows.map((row) => {
						const resource = row.resource;
						const action = editing?.slot === row.slot ? editing.action : null;
						const newName = connectionRenameName(row.label, draft);
						return (
							<WorkspaceListRow
								key={row.slot}
								data-app-connection={row.slot}
								className="flex-col items-stretch gap-2 sm:flex-row sm:items-center sm:justify-between"
							>
								<div className="min-w-0 flex-1">
									{resource && action === "rename" ? (
										<form
											className="flex flex-wrap items-center gap-1.5"
											onSubmit={(event) => {
												event.preventDefault();
												if (!newName) return;
												rename.mutate({
													resourceId: resource.id,
													name: newName,
													expectedUpdatedAt: resource.updatedAt,
												});
											}}
										>
											<Input
												autoFocus
												size="sm"
												aria-label={`New name for ${row.label}`}
												className="min-w-40 flex-1"
												maxLength={120}
												value={draft}
												onChange={(event) => setDraft(event.target.value)}
											/>
											<Button
												type="submit"
												size="sm"
												disabled={busy || !newName}
											>
												Save
											</Button>
											<Button
												type="button"
												size="sm"
												variant="ghost"
												onClick={() => setEditing(null)}
											>
												Cancel
											</Button>
										</form>
									) : (
										<Text as="p" role="body" className="m-0 truncate">
											{row.label}
										</Text>
									)}
									<Text
										as="p"
										role="label"
										tone="secondary"
										className="m-0 truncate"
									>
										Referenced in code as <code>{row.slot}</code> · Can{" "}
										{row.operations.join(", ")}
									</Text>
									{resource?.availability?.reason &&
									row.status === "needs_connection" ? (
										<Text
											as="p"
											role="label"
											tone="error"
											className="mt-1 mb-0 leading-relaxed"
										>
											{resource.availability.reason}
										</Text>
									) : null}
									{action === "remove" ? (
										<Text
											as="p"
											role="label"
											tone="secondary"
											className="mt-1 mb-0 leading-relaxed"
										>
											Remove {row.label} from this workspace? Apps here stop
											reaching it. The connected account stays connected.
										</Text>
									) : null}
								</div>
								<div className="flex shrink-0 flex-wrap items-center gap-1.5 sm:justify-end">
									<Badge variant={STATUS_BADGE[row.status].variant}>
										{statusLabel(row)}
									</Badge>
									{row.status === "needs_connection" ? (
										<Button size="sm" variant="secondary" onClick={onConnect}>
											Connect
										</Button>
									) : null}
									{resource && action === "remove" ? (
										<>
											<Button
												size="sm"
												variant="destructive"
												disabled={busy}
												onClick={() =>
													remove.mutate({
														resourceId: resource.id,
														expectedUpdatedAt: resource.updatedAt,
													})
												}
											>
												Remove
											</Button>
											<Button
												size="sm"
												variant="ghost"
												onClick={() => setEditing(null)}
											>
												Keep
											</Button>
										</>
									) : null}
									{resource && !action ? (
										<>
											<Button
												size="sm"
												variant="ghost"
												aria-label={`Rename ${row.label}`}
												disabled={busy}
												onClick={() => start(row, "rename")}
											>
												Rename
											</Button>
											<Button
												size="sm"
												variant="ghost"
												aria-label={`Remove ${row.label}`}
												disabled={busy}
												onClick={() => start(row, "remove")}
											>
												Remove
											</Button>
										</>
									) : null}
								</div>
							</WorkspaceListRow>
						);
					})}
				</Collection>
			) : null}
			{rename.isError || remove.isError ? (
				<Alert
					variant="destructive"
					description={
						rename.isError
							? "The connection could not be renamed. It may have changed since you opened this page. Try again."
							: "The connection could not be removed. It may have changed since you opened this page. Try again."
					}
				/>
			) : null}
			{capabilities.length > 0 ? (
				<Text as="p" role="label" tone="secondary" className="m-0">
					It also calls these Tedix tools:{" "}
					{capabilities.map((capability, index) => (
						<span key={capability}>
							{index > 0 ? ", " : null}
							<code>{capability}</code>
						</span>
					))}
					.
				</Text>
			) : null}
		</section>
	);
}

function automaticRunWhen(trigger: AppRuntimeTrigger): string {
	switch (trigger.kind) {
		case "schedule":
			return `On a schedule · next scheduled time ${absoluteTime(nextSkillScheduleFireAt(trigger.cron, new Date()))}`;
		case "webhook":
			return "When a webhook arrives";
		case "interaction":
			return "When someone uses the app";
		case "skill":
			return "When the linked skill finishes";
		case "work":
			return "When Work in the linked project needs attention";
	}
}

export function RegisteredAppSchedule({
	workspaceId,
	gadgetId,
	triggerId,
	name,
}: {
	workspaceId: string;
	gadgetId: string;
	triggerId: string;
	name: string;
}) {
	return (
		<div>
			<Text role="label">
				The agent registered a schedule for {name}. It starts off until you turn
				it on.
			</Text>
			<WorkspaceAppTriggers
				workspaceId={workspaceId}
				gadgetId={gadgetId}
				triggerId={triggerId}
			/>
		</div>
	);
}

export function WorkspaceAppTriggers({
	workspaceId,
	gadgetId,
	triggerId,
}: {
	workspaceId: string;
	gadgetId: string;
	triggerId?: string;
}) {
	const input = { workspaceId, gadgetId };
	const query = useQuery({
		...osQuery.osAppRuntime.listTriggers.queryOptions({ input }),
		retry: false,
	});
	const client = useQueryClient();
	const toggle = useMutation({
		mutationFn: (choice: { triggerId: string; enabled: boolean }) =>
			osApi.osAppRuntime.setTriggerEnabled({ ...input, ...choice }),
		onSuccess: () =>
			client.invalidateQueries({
				queryKey: osQuery.osAppRuntime.listTriggers.key(),
			}),
	});
	const items = query.data?.items.filter(
		(item) => !triggerId || item.trigger.id === triggerId,
	);
	if (!triggerId && isAuthorizationError(query.error))
		return (
			<section aria-label="Automatic runs" className="grid gap-3">
				<SectionEyebrow title="Automatic runs" />
				<Text as="p" role="body" tone="secondary" className="m-0">
					Automatic runs and webhook addresses are for builders only. Ask a
					builder of this workspace if you need one.
				</Text>
			</section>
		);
	if (!items?.length) return null;
	return (
		<section aria-label="Automatic runs" className="grid gap-3">
			<SectionEyebrow title="Automatic runs" count={items.length} />
			<Collection aria-label="Automatic runs for this app">
				{items.map(({ trigger, enabled, lastRunAt }, index) => (
					<WorkspaceListRow
						key={trigger.id}
						className="items-center justify-between gap-3"
					>
						<div className="min-w-0 flex-1">
							<Text as="p" role="body" className="m-0">
								{automaticRunWhen(trigger)}
							</Text>
							<Text as="p" role="label" tone="secondary" className="m-0">
								{lastRunAt ? (
									<time dateTime={lastRunAt} title={absoluteTime(lastRunAt)}>
										Last ran {relativeTime(lastRunAt)}
									</time>
								) : (
									"Has not run yet"
								)}
							</Text>
							{trigger.kind === "webhook" ? (
								<WebhookAddress
									workspaceId={workspaceId}
									gadgetId={gadgetId}
									triggerId={trigger.id}
								/>
							) : null}
							{trigger.kind === "schedule" && !enabled ? (
								<Text as="p" role="label" tone="secondary" className="m-0">
									Off until you turn it on.
								</Text>
							) : null}
						</div>
						<Switch
							aria-label={`Automatic run ${index + 1}: ${automaticRunWhen(trigger)}`}
							checked={enabled}
							disabled={toggle.isPending}
							onCheckedChange={(checked) =>
								toggle.mutate({ triggerId: trigger.id, enabled: checked })
							}
						/>
					</WorkspaceListRow>
				))}
			</Collection>
			{toggle.isError ? (
				<Alert
					variant="destructive"
					description="The automatic run could not be changed. Refresh and try again."
				/>
			) : null}
		</section>
	);
}

/** The address a webhook sender posts to, and the secret that signs the request. */
export function WebhookAddress({
	workspaceId,
	gadgetId,
	triggerId,
}: {
	workspaceId: string;
	gadgetId: string;
	triggerId: string;
}) {
	const [revealed, setRevealed] = useState(false);
	const webhook = useQuery({
		...osQuery.osAppRuntime.triggerWebhook.queryOptions({
			input: { workspaceId, gadgetId, triggerId },
		}),
		retry: false,
		staleTime: Number.POSITIVE_INFINITY,
	});
	if (webhook.isError)
		return (
			<Text as="p" role="label" tone="error" className="m-0">
				{isAuthorizationError(webhook.error)
					? "The webhook address is for builders only."
					: "The webhook address could not be loaded."}
			</Text>
		);
	if (!webhook.data) return null;
	return (
		<div className="mt-2 grid gap-2" data-webhook-address={triggerId}>
			<Text as="p" role="label" className="m-0">
				Webhook address
			</Text>
			<ClipboardText
				text={webhook.data.url}
				size="sm"
				aria-label="Webhook address"
			/>
			{revealed ? (
				<>
					<SensitiveInput
						size="sm"
						readOnly
						aria-label="Signing secret"
						value={webhook.data.secret}
					/>
					<Text as="p" role="label" tone="secondary" className="m-0">
						Sign <code>{"<timestamp>.<raw body>"}</code> with HMAC-SHA256 and
						this secret, as hex. Send the Unix-seconds timestamp in{" "}
						<code>X-Tedix-Timestamp</code> and the result in{" "}
						<code>X-Tedix-Signature: sha256=&lt;hex&gt;</code>. Renaming the
						trigger changes the secret, so update the sender after a rename.
					</Text>
				</>
			) : (
				<div>
					<Button size="sm" variant="outline" onClick={() => setRevealed(true)}>
						Reveal signing secret
					</Button>
				</div>
			)}
		</div>
	);
}
