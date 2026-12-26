import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Collection, SettingsSection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { LoadingArea } from "@/components/loading-area";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime } from "@/lib/time";

type ConnectedAgent = Awaited<
	ReturnType<typeof osApi.poppyAgent.listConnected>
>["items"][number];

export const personalAgentsQueryOptions = () =>
	osQuery.poppyAgent.listConnected.queryOptions();

export function PersonalAgentsSection() {
	const [target, setTarget] = useState<ConnectedAgent | null>(null);
	const [open, setOpen] = useState(false);
	const queryClient = useQueryClient();
	const query = useQuery(personalAgentsQueryOptions());
	const disconnect = useMutation({
		mutationFn: ({ organizationId, clientId }: ConnectedAgent) =>
			osApi.poppyAgent.disconnect({ organizationId, clientId }),
		onSuccess: async (_result, agent) => {
			setOpen(false);
			toast.success(`Disconnected ${agent.clientName}`);
			await queryClient.invalidateQueries({
				queryKey: osQuery.poppyAgent.listConnected.key(),
			});
		},
	});
	return (
		<SettingsSection
			heading="Personal agents"
			headingId="personal-agents"
			description="Personal agents you allowed to use your account with an organization. The name comes from the agent, so check its domain."
		>
			{query.isPending ? <LoadingArea label="Loading personal agents" /> : null}
			{query.isError ? (
				<LoadError
					title="Could not load your personal agents"
					error={query.error}
					onRetry={() => void query.refetch()}
					retrying={query.isFetching}
				/>
			) : null}
			{query.data?.items.length === 0 ? (
				<Text tone="secondary">No personal agents are connected.</Text>
			) : null}
			{query.data?.items.length ? (
				<Collection
					aria-label="Personal agents"
					className="[&>li]:px-4 [&>li]:py-3"
				>
					{query.data.items.map((agent) => (
						<li key={`${agent.organizationId}:${agent.clientId}`}>
							<div className="grid gap-2">
								<div className="flex flex-wrap items-start justify-between gap-3">
									<div className="grid min-w-0 gap-0.5">
										<Text weight="medium" className="break-words">
											{agent.clientName}
										</Text>
										<Text
											role="caption"
											tone="secondary"
											className="break-words"
										>
											{agent.domain} · {agent.organizationName} · Last used{" "}
											{absoluteTime(agent.lastUsedAt)}
										</Text>
									</div>
									<Button
										size="sm"
										variant="secondary"
										disabled={disconnect.isPending}
										aria-label={`Disconnect ${agent.clientName} from ${agent.organizationName}`}
										onClick={() => {
											disconnect.reset();
											setTarget(agent);
											setOpen(true);
										}}
									>
										Disconnect
									</Button>
								</div>
								<div>
									<Text role="caption" tone="secondary">
										It can:
									</Text>
									<ul className="type-tedix-caption list-disc pl-5">
										{agent.permissions.map((permission) => (
											<li key={permission}>{permission}</li>
										))}
									</ul>
								</div>
							</div>
						</li>
					))}
				</Collection>
			) : null}
			<ConfirmDialog
				open={open}
				onOpenChange={setOpen}
				title={`Disconnect ${target?.clientName ?? "this agent"}?`}
				description={`${target?.clientName ?? "This agent"} (${target?.domain ?? ""}) can no longer use your ${target?.organizationName ?? ""} account. To use it again, sign in from the agent.`}
				confirmLabel="Disconnect agent"
				pendingLabel="Disconnecting…"
				retryLabel="Try again"
				destructive
				isPending={disconnect.isPending}
				error={disconnect.error}
				onConfirm={() => target && disconnect.mutate(target)}
			/>
		</SettingsSection>
	);
}
