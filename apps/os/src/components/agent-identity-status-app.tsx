import {
	useInfiniteQuery,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import { useContext, useState } from "react";
import type * as z from "zod";
import type { ExternalAgentPrincipalStatusSchema } from "@tedix/api-contract/schemas/external-agent-identity";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { SettingsSection } from "@/components/kumo/page";
import { SettingsRow, SettingsRows } from "@/components/kumo/settings-row";
import { Text } from "@/components/kumo/text";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { AgentTrackRecord } from "@/components/agent-track-record";
import { LoadingArea } from "@/components/loading-area";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { errorMessage } from "@/lib/orpc-error";
import {
	externalAgentPrincipalStatusPagesQueryOptions,
	setExternalAgentPrincipalStatusMutationOptions,
} from "@/lib/query-options/admin";
import { osQuery } from "@/lib/os-query-options";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

type Status = z.infer<typeof ExternalAgentPrincipalStatusSchema>;

const CHANGES = {
	suspended: {
		label: "Suspend",
		pending: "Suspending…",
		description:
			"The agent stops working and its open sessions end. You can reactivate it later.",
	},
	retired: {
		label: "Retire",
		pending: "Retiring…",
		description:
			"Use this when the agent is no longer in use. Its open sessions end and its history stays visible. You can reactivate it later.",
	},
	active: {
		label: "Reactivate",
		pending: "Reactivating…",
		description:
			"The agent can start new sessions again with the permissions it had before.",
	},
} as const satisfies Record<
	Status,
	{ label: string; pending: string; description: string }
>;

const STATUS_LABEL: Record<Status, string> = {
	active: "Active",
	suspended: "Suspended",
	retired: "Retired",
};

/** Owner/admin control to suspend, retire or reactivate each agent identity. */
export function AgentIdentityStatusApp({
	organizationId,
}: {
	organizationId: string;
}) {
	const context = useOsOperationalContext();
	const identity = useContext(OsIdentityContext);
	// The OS Worker gives an agent session only the verification fixtures.
	const authorized = identity?.agentSession
		? identity.agentOrganizationId === organizationId
		: context.data?.organization.id === organizationId &&
			["owner", "admin"].includes(context.data.authority.role ?? "");
	const principals = useInfiniteQuery({
		...externalAgentPrincipalStatusPagesQueryOptions(organizationId),
		enabled: authorized,
	});
	const cache = useQueryClient();
	const [pending, setPending] = useState<{
		id: string;
		name: string;
		status: Status;
	} | null>(null);
	const change = useMutation({
		...setExternalAgentPrincipalStatusMutationOptions(),
		onSuccess: async () => {
			setPending(null);
			await cache.invalidateQueries({
				queryKey: osQuery.externalAgentIdentity.key(),
			});
		},
	});
	if (!authorized) return null;
	const confirm = pending ? CHANGES[pending.status] : null;
	const rows = principals.data?.pages.flatMap((page) => page.items) ?? [];
	return (
		<SettingsSection
			heading="Agent status"
			description="Suspend an agent to stop it for now, retire one you no longer use, or reactivate either. Suspending or retiring ends the agent's open sessions."
			aria-label="Agent status"
		>
			{principals.error && (
				<Text as="p" aria-live="assertive" tone="error">
					{errorMessage(principals.error, "Agents could not be loaded.")}{" "}
					<Button
						size="sm"
						variant="secondary"
						disabled={principals.isFetching}
						onClick={() =>
							void (principals.isFetchNextPageError
								? principals.fetchNextPage()
								: principals.refetch())
						}
					>
						Retry
					</Button>
				</Text>
			)}
			{principals.isPending && <LoadingArea label="Loading agents" />}
			{principals.data && !principals.error && rows.length === 0 && (
				<Text as="p" tone="secondary">
					No connected agents.
				</Text>
			)}
			{rows.length > 0 && (
				<SettingsRows>
					{rows.map((principal) => {
						const actions: Status[] =
							principal.status === "active"
								? ["suspended", "retired"]
								: ["active"];
						return (
							<SettingsRow
								key={principal.id}
								title={principal.displayName}
								description={
									<>
										<span className="font-mono">{principal.key}</span>
										<AgentTrackRecord
											organizationId={organizationId}
											principalId={principal.id}
										/>
									</>
								}
							>
								<div className="flex flex-wrap items-center justify-end gap-2">
									<Badge
										variant={
											principal.status === "active" ? "success" : "outline"
										}
									>
										{STATUS_LABEL[principal.status]}
									</Badge>
									{actions.map((status) => (
										<Button
											key={status}
											size="sm"
											variant={status === "active" ? "secondary" : "outline"}
											aria-label={`${CHANGES[status].label} ${principal.displayName}`}
											onClick={() => {
												change.reset();
												setPending({
													id: principal.id,
													name: principal.displayName,
													status,
												});
											}}
										>
											{CHANGES[status].label}
										</Button>
									))}
								</div>
							</SettingsRow>
						);
					})}
				</SettingsRows>
			)}
			{principals.hasNextPage && !principals.isFetchNextPageError && (
				<div>
					<Button
						variant="secondary"
						disabled={principals.isFetching}
						onClick={() => void principals.fetchNextPage()}
					>
						{principals.isFetchingNextPage
							? "Loading agents…"
							: "Load more agents"}
					</Button>
				</div>
			)}
			<ConfirmDialog
				open={pending !== null}
				onOpenChange={(open) => {
					if (!open) {
						setPending(null);
						change.reset();
					}
				}}
				title={pending && confirm ? `${confirm.label} ${pending.name}?` : ""}
				description={confirm?.description ?? ""}
				confirmLabel={confirm?.label ?? ""}
				pendingLabel={confirm?.pending ?? ""}
				retryLabel="Try again"
				destructive={pending?.status !== "active"}
				isPending={change.isPending}
				error={change.error}
				onConfirm={() => {
					if (pending)
						change.mutate({
							organizationId,
							principalId: pending.id,
							status: pending.status,
						});
				}}
			/>
		</SettingsSection>
	);
}
