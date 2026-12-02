import { LoadingArea } from "@/components/loading-area";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type * as z from "zod";
import { ExternalAgentWorkManagementGrantSchema } from "@tedix/api-contract/schemas/external-agent-identity";
import { Button } from "@/components/kumo/button";
import { Badge } from "@/components/kumo/badge";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { osApi } from "@/lib/api";
import {
	osQuery,
	workExternalPrincipalsQueryOptions,
	projectListQueryOptions,
} from "@/lib/os-query-options";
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
		<section aria-label="Agent Work permissions" className="grid gap-3">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Agent Work permissions</SectionTitle>
					<SectionDescription>
						Let a named agent edit or cancel Work in this organization or one
						project. Organization grants also allow moving Work between
						projects. Active Attempts stay protected. Payments, sign-ins,
						outgoing messages and deletes need their existing permissions.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{(principals.error || projects.error) && (
				<Text as="p" aria-live="assertive" tone="error">
					{(principals.error || projects.error)?.message}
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
		</section>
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
							["assignment", "Assign executor"],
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
			{change.isPending && (
				<Text as="p" aria-live="polite" tone="secondary">
					Saving…
				</Text>
			)}
			{change.error && (
				<Text as="p" aria-live="assertive" tone="error">
					{change.error.message}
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
