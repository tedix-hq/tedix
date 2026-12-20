import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { AgentTrackRecord } from "@/components/agent-track-record";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Collection } from "@/components/kumo/page";
import {
	CopyableId,
	DetailFact,
	DetailFacts,
} from "@/components/kumo/page-shell";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "@/components/kumo/sheet";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { ListSkeleton } from "@/components/list-skeleton";
import { osQuery } from "@/lib/os-query-options";
import {
	disableExternalAgentPrincipalMutationOptions,
	externalAgentSessionsQueryOptions,
} from "@/lib/query-options/admin";
import { absoluteTime } from "@/lib/time";
import type { ConnectedAgent } from "./connected-agent-dialogs";

/** Quick details of one agent beside the list: key, track record, sessions. */
export function AgentDetailsSheet({
	organizationId,
	agent,
	statusLabel,
	workSummary,
	canManage,
	onOpenChange,
}: {
	organizationId: string;
	agent: ConnectedAgent | null;
	statusLabel: string;
	workSummary: string | null;
	canManage: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	return (
		<Sheet open={agent !== null} onOpenChange={onOpenChange}>
			<SheetContent size="lg" className="overflow-y-auto">
				{agent ? (
					<>
						<SheetHeader className="border-b border-kumo-line pe-16 sm:pe-16">
							<SheetTitle className="wrap-anywhere">
								{agent.displayName}
							</SheetTitle>
							<SheetDescription>{statusLabel}</SheetDescription>
						</SheetHeader>
						<div className="grid gap-5 px-4 py-4 sm:px-6 sm:py-5">
							<DetailFacts className="max-lg:grid-cols-1">
								<DetailFact label="Agent key">
									<CopyableId value={agent.key} label="Agent key" />
								</DetailFact>
								{workSummary !== null ? (
									<DetailFact label="Work permissions">
										{workSummary}
									</DetailFact>
								) : null}
								<DetailFact label="Track record">
									<AgentTrackRecord
										organizationId={organizationId}
										principalId={agent.id}
									/>
								</DetailFact>
							</DetailFacts>
							{canManage ? (
								<AgentSessions organizationId={organizationId} agent={agent} />
							) : null}
						</div>
					</>
				) : null}
			</SheetContent>
		</Sheet>
	);
}

function AgentSessions({
	organizationId,
	agent,
}: {
	organizationId: string;
	agent: ConnectedAgent;
}) {
	const sessions = useQuery(
		externalAgentSessionsQueryOptions(organizationId, agent.id),
	);
	return (
		<section
			aria-label={`Sessions for ${agent.displayName}`}
			className="grid gap-2"
		>
			<Text as="h3" role="section" weight="semibold">
				Sessions
			</Text>
			{sessions.isPending ? (
				<ListSkeleton rows={2} />
			) : sessions.isError ? (
				<LoadError
					title="Sessions could not be loaded"
					error={sessions.error}
					onRetry={() => void sessions.refetch()}
					retrying={sessions.isFetching}
				/>
			) : sessions.data.length === 0 ? (
				<Text as="p" tone="secondary">
					No sessions recorded.
				</Text>
			) : (
				<Collection aria-label={`Sessions for ${agent.displayName}`}>
					{sessions.data.map((session) => (
						<li key={session.id} className="grid gap-1 px-3 py-2">
							<div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
								<Text as="p" weight="medium" className="min-w-0 break-words">
									{session.harness} {session.harnessVersion} · {session.modelId}
								</Text>
								<Badge
									variant={session.status === "active" ? "success" : "outline"}
								>
									{session.status === "active" ? "Active" : "Ended"}
								</Badge>
							</div>
							<Text as="p" role="label" tone="secondary">
								Started {absoluteTime(session.startedAt)} · Last seen{" "}
								{absoluteTime(session.lastSeenAt)}
							</Text>
						</li>
					))}
				</Collection>
			)}
		</section>
	);
}

/** Disabling stops the agent and its credentials at once and needs a reason. */
export function AgentDisableDialog({
	organizationId,
	agent,
	onOpenChange,
}: {
	organizationId: string;
	agent: ConnectedAgent | null;
	onOpenChange: (open: boolean) => void;
}) {
	const cache = useQueryClient();
	const [reason, setReason] = useState("");
	const disable = useMutation({
		...disableExternalAgentPrincipalMutationOptions(),
		onSuccess: async () => {
			onOpenChange(false);
			setReason("");
			await cache.invalidateQueries({
				queryKey: osQuery.externalAgentIdentity.key(),
			});
		},
	});
	return (
		<ConfirmDialog
			open={agent !== null}
			onOpenChange={(open) => {
				onOpenChange(open);
				if (!open) {
					setReason("");
					disable.reset();
				}
			}}
			title={agent ? `Disable ${agent.displayName}?` : ""}
			description="The agent and its credentials stop working right away. Its history stays visible."
			confirmLabel="Disable agent"
			pendingLabel="Disabling…"
			retryLabel="Try again"
			destructive
			isPending={disable.isPending}
			confirmDisabled={reason.trim().length === 0}
			error={disable.error}
			onConfirm={() => {
				if (agent)
					disable.mutate({
						organizationId,
						principalId: agent.id,
						reason: reason.trim(),
					});
			}}
		>
			<Textarea
				aria-label="Reason for disabling"
				placeholder="Why is this agent being disabled?"
				maxLength={1000}
				value={reason}
				onChange={(event) => setReason(event.target.value)}
			/>
		</ConfirmDialog>
	);
}
