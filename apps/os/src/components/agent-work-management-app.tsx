import { LoadingArea } from "@/components/loading-area";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type * as z from "zod";
import { ExternalAgentWorkManagementGrantSchema } from "@tedix/api-contract/schemas/external-agent-identity";
import { Button } from "@/components/kumo/button";
import { Badge } from "@/components/kumo/badge";
import { Checkbox } from "@/components/kumo/checkbox";
import { SettingsSection } from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Textarea } from "@/components/kumo/textarea";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Text } from "@/components/kumo/text";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { absoluteTime } from "@/lib/time";
import {
	disableExternalAgentPrincipalMutationOptions,
	externalAgentSessionsQueryOptions,
	workExternalPrincipalsQueryOptions,
} from "@/lib/query-options/admin";
import { osQuery } from "@/lib/os-query-options";
import { projectListQueryOptions } from "@/lib/query-options/projects";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

type Grant = z.infer<typeof ExternalAgentWorkManagementGrantSchema>;

export function AgentWorkManagementApp({
	organizationId,
}: {
	organizationId: string;
}) {
	const context = useOsOperationalContext();
	const authorized =
		context.data?.organization.id === organizationId &&
		["owner", "admin"].includes(context.data.authority.role ?? "");
	const principals = useQuery({
		...workExternalPrincipalsQueryOptions(organizationId),
		enabled: authorized,
	});
	const projects = useQuery({
		...projectListQueryOptions(100),
		enabled: authorized,
	});
	if (!authorized)
		return (
			<Text as="p" tone="secondary">
				Only an organization owner or admin can grant Work management rights.
			</Text>
		);
	return (
		<SettingsSection
			heading="Agent Work permissions"
			description="Let a named agent edit or cancel Work in this organization or one project. Organization grants also allow moving Work between projects. Work already in progress stays protected. Payments, sign-ins, outgoing messages and deletes need their existing permissions."
			aria-label="Agent Work permissions"
		>
			{(principals.error || projects.error) && (
				<Text as="p" aria-live="assertive" tone="error">
					{errorMessage(
						principals.error || projects.error,
						"Agents and projects could not be loaded.",
					)}{" "}
					<Button
						size="sm"
						variant="secondary"
						onClick={() => {
							if (principals.error) void principals.refetch();
							if (projects.error) void projects.refetch();
						}}
					>
						Retry
					</Button>
				</Text>
			)}
			{principals.isPending && <LoadingArea label="Loading agents" />}
			{principals.data?.length === 0 && (
				<Text as="p" tone="secondary">
					No connected agents.
				</Text>
			)}
			{principals.data?.map((principal) => (
				<GrantControl
					key={`${principal.id}:${principal.updatedAt}`}
					organizationId={organizationId}
					principalId={principal.id}
					name={principal.displayName}
					agentKey={principal.key}
					status={principal.status}
					current={principal.metadata.workManagement}
					projects={projects.data?.data ?? []}
				/>
			))}
		</SettingsSection>
	);
}

function GrantControl({
	organizationId,
	principalId,
	name,
	agentKey,
	status,
	current,
	projects,
}: {
	organizationId: string;
	principalId: string;
	name: string;
	agentKey: string;
	status: string;
	current: unknown;
	projects: { id: string; name: string }[];
}) {
	const parsed = ExternalAgentWorkManagementGrantSchema.safeParse(current);
	const grant = parsed.success ? parsed.data : null;
	const [scope, setScope] = useState(
		grant && "scope" in grant && grant.scope === "project"
			? grant.projectId
			: "organization",
	);
	const [actions, setActions] = useState<Grant["actions"]>(
		grant?.actions ?? ["specification", "cancellation"],
	);
	const cache = useQueryClient();
	const [showSessions, setShowSessions] = useState(false);
	const [confirmingDisable, setConfirmingDisable] = useState(false);
	const [reason, setReason] = useState("");
	const sessions = useQuery({
		...externalAgentSessionsQueryOptions(organizationId, principalId),
		enabled: showSessions,
	});
	const disable = useMutation({
		...disableExternalAgentPrincipalMutationOptions(),
		onSuccess: async () => {
			setConfirmingDisable(false);
			setReason("");
			await cache.invalidateQueries({
				queryKey: osQuery.externalAgentIdentity.key(),
			});
		},
	});
	const change = useMutation({
		mutationFn: (next: Grant | null) =>
			osApi.externalAgentIdentity.setWorkManagement({
				organizationId,
				principalId,
				grant: next,
			}),
		onSuccess: () =>
			cache.invalidateQueries({
				queryKey: osQuery.externalAgentIdentity.listPrincipals.key(),
			}),
	});
	return (
		<Surface
			tier="panel"
			className="grid gap-3 p-4"
			aria-label={`Work permissions for ${name} (${agentKey})`}
		>
			<div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
				<div className="min-w-0">
					<Text as="p" weight="medium">
						{name}
					</Text>
					<Text as="p" role="label" tone="mono-secondary">
						{agentKey}
					</Text>
				</div>
				<Badge variant={status === "active" ? "success" : "outline"}>
					{status}
				</Badge>
			</div>
			<Text as="p" role="label" tone="secondary">
				{grant
					? "scope" in grant
						? grant.scope === "organization"
							? "Granted for all Work"
							: "Granted for one project"
						: "Granted for source prefixes"
					: "No Work management grant"}
			</Text>
			<div className="grid gap-x-6 gap-y-2 border-kumo-line border-t pt-3 sm:grid-cols-[10rem_minmax(0,1fr)] sm:items-center">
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
						aria-label={`Work scope for ${name}`}
						className="w-full sm:w-72"
						size="sm"
					>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="organization">
							All Work in organization
						</SelectItem>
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
					className="sm:self-start sm:pt-2"
				>
					Allowed actions
				</Text>
				<div
					aria-label={`Allowed actions for ${name}`}
					className="flex flex-wrap gap-x-5 gap-y-2 rounded-lg border border-kumo-line bg-kumo-recessed px-3 py-2"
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
			<div className="flex flex-wrap items-center justify-end gap-2 border-kumo-line border-t pt-3">
				<Button
					size="sm"
					variant="outline"
					disabled={change.isPending || current === undefined}
					onClick={() => change.mutate(null)}
				>
					Revoke grant
				</Button>
				<Button
					size="sm"
					disabled={
						change.isPending || status !== "active" || actions.length === 0
					}
					onClick={() =>
						change.mutate(
							scope === "organization"
								? { scope, actions }
								: { scope: "project", projectId: scope, actions },
						)
					}
				>
					Save grant
				</Button>
			</div>
			<div className="grid gap-2 border-kumo-line border-t pt-3">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<Button
						size="sm"
						variant="outline"
						aria-expanded={showSessions}
						onClick={() => setShowSessions(!showSessions)}
					>
						{showSessions ? "Hide sessions" : "Show sessions"}
					</Button>
					{status === "active" && (
						<Button
							size="sm"
							variant="destructive"
							onClick={() => setConfirmingDisable(true)}
						>
							Disable agent
						</Button>
					)}
				</div>
				{showSessions && (
					<div aria-label={`Sessions for ${name}`} className="grid gap-2">
						{sessions.isPending && <LoadingArea label="Loading sessions" />}
						{sessions.error && (
							<Text as="p" aria-live="assertive" tone="error">
								{errorMessage(sessions.error, "Sessions could not be loaded.")}{" "}
								<Button
									size="sm"
									variant="secondary"
									onClick={() => void sessions.refetch()}
								>
									Retry
								</Button>
							</Text>
						)}
						{sessions.data?.length === 0 && (
							<Text as="p" tone="secondary">
								No sessions recorded.
							</Text>
						)}
						{sessions.data?.map((session) => (
							<div
								key={session.id}
								className="grid gap-x-4 gap-y-1 rounded-lg border border-kumo-line bg-kumo-recessed px-3 py-2 sm:grid-cols-2"
							>
								<Text as="p" weight="medium">
									{session.harness} {session.harnessVersion} · {session.modelId}
								</Text>
								<div>
									<Badge
										variant={
											session.status === "active" ? "success" : "outline"
										}
									>
										{session.status}
									</Badge>
								</div>
								<Text as="p" role="label" tone="secondary">
									Started {absoluteTime(session.startedAt)}
								</Text>
								<Text as="p" role="label" tone="secondary">
									Last seen {absoluteTime(session.lastSeenAt)}
								</Text>
							</div>
						))}
					</div>
				)}
			</div>
			<ConfirmDialog
				open={confirmingDisable}
				onOpenChange={(open) => {
					setConfirmingDisable(open);
					if (!open) disable.reset();
				}}
				title={`Disable ${name}?`}
				description="The agent and its credentials stop working right away. Its history stays visible."
				confirmLabel="Disable agent"
				pendingLabel="Disabling…"
				retryLabel="Try again"
				destructive
				isPending={disable.isPending}
				confirmDisabled={reason.trim().length === 0}
				error={disable.error}
				onConfirm={() =>
					disable.mutate({
						organizationId,
						principalId,
						reason: reason.trim(),
					})
				}
			>
				<Textarea
					aria-label="Reason for disabling"
					placeholder="Why is this agent being disabled?"
					maxLength={1000}
					value={reason}
					onChange={(event) => setReason(event.target.value)}
				/>
			</ConfirmDialog>
			{change.isPending && (
				<Text as="p" aria-live="polite" tone="secondary">
					Saving…
				</Text>
			)}
			{change.error && (
				<Text as="p" aria-live="assertive" tone="error">
					{errorMessage(
						change.error,
						"The change could not be saved. Try again.",
					)}
				</Text>
			)}
			{change.isSuccess && (
				<Text as="p" aria-live="polite" tone="success">
					Work permissions saved.
				</Text>
			)}
		</Surface>
	);
}
