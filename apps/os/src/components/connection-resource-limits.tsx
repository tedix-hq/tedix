import { ConnectionAllowedResourcesSchema } from "@tedix/api-contract/schemas/connection-credentials";
import { type ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/kumo/button";
import { Skeleton } from "@/components/kumo/skeleton";
import { Switch } from "@/components/kumo/switch";
import { Textarea } from "@/components/kumo/textarea";
import { osQuery } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";

export function ConnectionResourceLimitsEditor({
	row,
	canManage,
}: {
	row: ConnectionInventoryRow;
	canManage: boolean;
}) {
	const queryClient = useQueryClient();
	const id = useId();
	const helpId = `${id}-help`;
	const errorId = `${id}-error`;
	const tasks =
		row.provider.appId === "google-tasks" ||
		/^Google Tasks$/i.test(row.provider.name) ||
		row.allowedResources?.some((r) => r.resourceType === "google_task_list");
	const noun = tasks ? "task lists" : "repositories";
	const supported =
		tasks ||
		/github/i.test(row.provider.name) ||
		row.allowedResources?.some((r) => r.resourceType === "github_repository");
	const input = {
		providerId: row.provider.appId,
		...(row.connectionInstanceId ? { id: row.connectionInstanceId } : {}),
	};
	const options = osQuery.connections.getAllowedResources.queryOptions({
		input,
	});
	const limits = useQuery({ ...options, enabled: Boolean(supported) });
	const [draft, setDraft] = useState<{
		source: typeof limits.data;
		limited: boolean;
		text: string;
	} | null>(null);
	const current = draft?.source === limits.data ? draft : null;
	const limited = current?.limited ?? limits.data?.allowedResources != null;
	const text =
		current?.text ??
		limits.data?.allowedResources?.map((r) => r.resourceId).join("\n") ??
		"";
	const parsed = ConnectionAllowedResourcesSchema.safeParse(
		text
			.split(/\r?\n/)
			.map((id) => id.trim())
			.filter(Boolean)
			.map((resourceId) => ({
				resourceType: tasks ? "google_task_list" : "github_repository",
				resourceId,
			})),
	);
	const save = useMutation({
		...osQuery.connections.setAllowedResources.mutationOptions(),
		onSuccess: async () => {
			await queryClient.invalidateQueries({ queryKey: options.queryKey });
			await queryClient.invalidateQueries({
				queryKey: osQuery.connections.getConnectionsOverview.key(),
			});
			setDraft(null);
		},
	});
	if (!supported) return null;
	const disabled =
		!canManage || save.isPending || !limits.isSuccess || limits.isFetching;
	const set = (change: { limited?: boolean; text?: string }) => {
		save.reset();
		setDraft({ source: limits.data, limited, text, ...change });
	};
	return (
		<div className="grid min-w-0 gap-3 border-t border-kumo-line pt-4">
			{limits.isPending ? (
				<div
					role="status"
					aria-label="Loading resource limits"
					className="flex items-center gap-3"
				>
					<Skeleton aria-hidden="true" className="h-6 w-11 rounded-full" />
					<Skeleton aria-hidden="true" className="h-4 w-48" />
				</div>
			) : limits.data ? (
				<div className="flex flex-wrap items-center gap-3">
					<Switch
						className="min-h-6 min-w-11"
						aria-label={`Limit ${noun} for ${row.accountLabel ?? row.provider.name}`}
						checked={limited}
						disabled={disabled}
						onCheckedChange={(checked) => set({ limited: checked })}
					/>
					<span>
						{limited
							? `Only these ${noun}`
							: `All ${noun} this account can access`}
					</span>
				</div>
			) : null}
			<p className="m-0 text-kumo-subtle">
				{row.connectionInstanceId
					? "Organization-wide limits still apply to this account."
					: "These limits apply to every organization account for this connection."}
			</p>
			{limited ? (
				<>
					<Textarea
						aria-label={`Allowed ${noun}`}
						aria-describedby={parsed.success ? helpId : `${helpId} ${errorId}`}
						aria-invalid={!parsed.success}
						placeholder={
							tasks ? "List_A\nList_B" : "example/repo-x\nexample/repo-z"
						}
						value={text}
						disabled={disabled}
						onChange={(e) => set({ text: e.target.value })}
					/>
					<p id={helpId} className="m-0 text-kumo-subtle">
						{tasks
							? "Enter one Google Tasks list ID per line. Copy the part after #list/ in the list link. Leave this blank to block all lists. Agents can read, add and edit tasks within the allowed lists only."
							: "One owner/repository per line. An empty list blocks every repository. Only supported operations can use a limited connection."}
					</p>
					{!parsed.success ? (
						<p id={errorId} role="alert">
							{tasks
								? "Use list IDs, not links or names."
								: "Enter repository names as owner/repository."}
						</p>
					) : null}
				</>
			) : null}
			{limits.isError ? (
				<p role="alert">
					Resource limits are unavailable.{" "}
					<Button onClick={() => void limits.refetch()}>
						Retry resource limits
					</Button>
				</p>
			) : null}
			{save.isError ? (
				<p role="alert">
					{errorMessage(save.error, "Resource limits could not be saved.")} Your
					changes are still here; try again.
				</p>
			) : null}
			{save.isSuccess ? <p role="status">Resource limits saved.</p> : null}
			{current && (
				<Button
					className="w-fit"
					disabled={disabled || (limited && !parsed.success)}
					onClick={() => {
						if (limited && !parsed.success) return;
						save.mutate({
							...input,
							allowedResources: limited && parsed.success ? parsed.data : null,
						});
					}}
				>
					{save.isPending ? "Saving…" : "Save resource limits"}
				</Button>
			)}
		</div>
	);
}
