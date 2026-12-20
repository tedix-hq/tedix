import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type * as z from "zod";
import { ExternalAgentWorkManagementGrantSchema } from "@tedix/api-contract/schemas/external-agent-identity";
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
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";

export {
	AgentDetailsSheet,
	AgentDisableDialog,
} from "./connected-agent-details";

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
