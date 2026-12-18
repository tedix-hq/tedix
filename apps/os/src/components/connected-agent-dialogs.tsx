import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type * as z from "zod";
import { ExternalAgentWorkManagementGrantSchema } from "@tedix/api-contract/schemas/external-agent-identity";
import { AgentTrackRecord } from "@/components/agent-track-record";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Collection } from "@/components/kumo/page";
import {
	CopyableId,
	DetailFact,
	DetailFacts,
} from "@/components/kumo/page-shell";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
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
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import {
	disableExternalAgentPrincipalMutationOptions,
	externalAgentSessionsQueryOptions,
} from "@/lib/query-options/admin";
import { absoluteTime } from "@/lib/time";

type Grant = z.infer<typeof ExternalAgentWorkManagementGrantSchema>;

/** The agent a row menu opened a dialog or panel for. */
export type ConnectedAgent = {
	id: string;
	key: string;
	displayName: string;
	status: string;
	/** `metadata.workManagement`; undefined when the caller cannot read it. */
	workManagement?: unknown;
};

function parseGrant(current: unknown): Grant | null {
	const parsed = ExternalAgentWorkManagementGrantSchema.safeParse(current);
	return parsed.success ? parsed.data : null;
}

/** What an agent may do with Work, in a few words, for its row. */
export function workGrantSummary(
	current: unknown,
	projects: readonly { id: string; name: string }[],
): string {
	const grant = parseGrant(current);
	if (!grant) return "None";
	if (!("scope" in grant)) return "Source prefixes";
	if (grant.scope === "organization") return "All Work";
	const project = projects.find((entry) => entry.id === grant.projectId);
	return project ? `Project: ${project.name}` : "One project";
}

/** Owner/admin form for what a named agent may do with Work. */
export function AgentWorkPermissionsDialog({
	organizationId,
	agent,
	projects,
	onOpenChange,
}: {
	organizationId: string;
	agent: ConnectedAgent | null;
	projects: readonly { id: string; name: string }[];
	onOpenChange: (open: boolean) => void;
}) {
	return (
		<Dialog open={agent !== null} onOpenChange={onOpenChange}>
			<DialogContent size="base">
				{agent ? (
					<WorkPermissionsForm
						key={agent.id}
						organizationId={organizationId}
						agent={agent}
						projects={projects}
						onDone={() => onOpenChange(false)}
					/>
				) : null}
			</DialogContent>
		</Dialog>
	);
}

function WorkPermissionsForm({
	organizationId,
	agent,
	projects,
	onDone,
}: {
	organizationId: string;
	agent: ConnectedAgent;
	projects: readonly { id: string; name: string }[];
	onDone: () => void;
}) {
	const grant = parseGrant(agent.workManagement);
	const grantedProjectId =
		grant && "scope" in grant && grant.scope === "project"
			? grant.projectId
			: null;
	const [scope, setScope] = useState(grantedProjectId ?? "organization");
	const missingGrantedProject =
		grantedProjectId !== null &&
		!projects.some((project) => project.id === grantedProjectId);
	const [actions, setActions] = useState<Grant["actions"]>(
		grant?.actions ?? ["specification", "cancellation"],
	);
	const cache = useQueryClient();
	const change = useMutation({
		mutationFn: (next: Grant | null) =>
			osApi.externalAgentIdentity.setWorkManagement({
				organizationId,
				principalId: agent.id,
				grant: next,
			}),
		onSuccess: async () => {
			await cache.invalidateQueries({
				queryKey: osQuery.externalAgentIdentity.listPrincipals.key(),
			});
			onDone();
		},
	});
	return (
		<>
			<DialogHeader>
				<DialogTitle>Work permissions for {agent.displayName}</DialogTitle>
				<DialogDescription>
					Let this agent edit or cancel Work in this organization or one
					project. Organization grants also allow moving Work between projects.
					Work already in progress stays protected.
				</DialogDescription>
			</DialogHeader>
			<div className="grid gap-x-6 gap-y-3 sm:grid-cols-[9rem_minmax(0,1fr)] sm:items-center">
				<Text as="p" role="label" weight="medium">
					Applies to
				</Text>
				<Select
					value={scope}
					onValueChange={(value) => {
						if (value !== null) setScope(value);
					}}
				>
					<SelectTrigger
						aria-label={`Work scope for ${agent.displayName}`}
						className="w-full"
						size="sm"
					>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="organization">
							All Work in organization
						</SelectItem>
						{missingGrantedProject && (
							<SelectItem value={grantedProjectId}>
								Project no longer available
							</SelectItem>
						)}
						{projects.map((project) => (
							<SelectItem key={project.id} value={project.id}>
								{project.name}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				<Text
					as="p"
					role="label"
					weight="medium"
					className="sm:self-start sm:pt-1"
				>
					Allowed actions
				</Text>
				<div
					aria-label={`Allowed actions for ${agent.displayName}`}
					className="grid gap-2"
					role="group"
				>
					{(
						[
							["specification", "Edit and re-file"],
							["cancellation", "Cancel"],
							["assignment", "Choose who does the task"],
						] as const
					).map(([action, label]) => (
						<Checkbox
							key={action}
							checked={actions.includes(action)}
							label={label}
							onCheckedChange={(checked) =>
								setActions(
									checked
										? [...new Set([...actions, action])]
										: actions.filter((entry) => entry !== action),
								)
							}
						/>
					))}
				</div>
			</div>
			<Text as="p" role="label" tone="secondary">
				Payments, sign-ins, outgoing messages and deletes still need their own
				permissions.
			</Text>
			{change.error ? (
				<Text as="p" aria-live="assertive" tone="error">
					{errorMessage(
						change.error,
						"The change could not be saved. Try again.",
					)}
				</Text>
			) : null}
			<DialogFooter>
				<Button
					variant="outline"
					disabled={change.isPending || grant === null}
					onClick={() => change.mutate(null)}
				>
					Revoke grant
				</Button>
				<Button
					disabled={
						change.isPending ||
						agent.status !== "active" ||
						actions.length === 0
					}
					onClick={() =>
						change.mutate(
							scope === "organization"
								? { scope, actions }
								: { scope: "project", projectId: scope, actions },
						)
					}
				>
					{change.isPending ? "Saving…" : "Save grant"}
				</Button>
			</DialogFooter>
		</>
	);
}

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
