import { CallNotApplied } from "./call-failure";
import { getOsWorkspaceProject } from "@tedix/db/queries/os-workspaces/projects";
import {
	getProjectByIdForOrganization,
	listActiveProjectsForOrganization,
} from "@tedix/db/queries/projects/crud";
import type { Project } from "@tedix/db/schema/projects";
import { getMemberAccessByUserId } from "@tedix/db/queries/member-reads";
import { canOperateProjectWork } from "@tedix/api-contract/schemas/work-specification-policy";
import type { WorkspaceSnapshot } from "./data-port";
import type { TenantDataPortDeps } from "./data-port-tenant";

export const OPERATOR_REFUSAL =
	"Accepting a task in that project needs an organization owner or admin, or a member the project names as an operator";

export const WHICH_PROJECT = "Which project is this for?";

/** The refusal when a project must be named: up to 10 candidates. */
export function whichProject(candidates: Project[]) {
	const listed = candidates
		.slice(0, 10)
		.map((project) => `${project.key} ${project.name} (${project.id})`)
		.join("; ");
	return candidates.length
		? `${WHICH_PROJECT} Ask the person and pass its projectId. Candidates${candidates.length > 10 ? ` (10 of ${candidates.length})` : ""}: ${listed}`
		: `${WHICH_PROJECT} Ask the person; env.work.listProjects() lists the projects they may use.`;
}

export async function requireActiveWorkMember(
	deps: Pick<TenantDataPortDeps, "core" | "organizationId">,
	userId: string,
	refusal: string,
) {
	const member = await getMemberAccessByUserId(
		deps.core,
		deps.organizationId,
		userId,
	);
	if (member?.status !== "active") throw new CallNotApplied(refusal);
	return member;
}

/**
 * The projects this turn's Work reaches: null for every project of the
 * organization. That needs a turn the person sent in a workspace only
 * they can open, and an active membership: the API's rule for reading
 * the board. Otherwise only the workspace's linked projects.
 */
export async function workReadScope(host: {
	workspace: () => Promise<WorkspaceSnapshot>;
	deps: Pick<
		TenantDataPortDeps,
		| "actingUserId"
		| "core"
		| "excludedWorkProject"
		| "organizationId"
		| "personScope"
	>;
}) {
	const { projectIds } = await host.workspace();
	const { actingUserId, excludedWorkProject, personScope } = host.deps;
	const member = actingUserId
		? await requireActiveWorkMember(
				host.deps,
				actingUserId,
				"Work reads require an active organization membership",
			)
		: undefined;
	const privateViewerRole = personScope ? member?.role : undefined;
	const excludeProjectId = await excludedWorkProject?.(
		privateViewerRole ?? "member",
	);
	return {
		projectIds: privateViewerRole
			? null
			: projectIds.filter((id) => id !== excludeProjectId),
		excludeProjectId,
	};
}

/** Active projects the answering tedi leads; none when no tedi answers. */
export function ledProjects(
	host: { deps: Pick<TenantDataPortDeps, "answeringTediId"> },
	projects: Project[],
) {
	const tediId = host.deps.answeringTediId;
	return tediId
		? projects.filter((project) => project.leadTediId === tediId)
		: [];
}

export async function workProject(
	host: {
		scope: Pick<TenantDataPortDeps, "organizationId" | "workspaceId">;
		workspace: () => Promise<WorkspaceSnapshot>;
		deps: Pick<TenantDataPortDeps, "core" | "organizationId">;
	},
	requestedProjectId?: string,
) {
	let projectId = requestedProjectId;
	if (projectId !== undefined) {
		const link = await getOsWorkspaceProject(host.deps.core, {
			...host.scope,
			projectId,
		});
		if (link?.status !== "active")
			throw new CallNotApplied("That project is not linked to this workspace");
	} else {
		const { projectIds } = await host.workspace();
		if (projectIds.length === 0)
			throw new CallNotApplied(
				"This workspace is not linked to a project yet, so no item was opened. Link a project under Work in this workspace, then ask again.",
			);
		if (projectIds.length > 1) {
			const projects = await listActiveProjectsForOrganization(
				host.deps.core,
				host.deps.organizationId,
			);
			throw new CallNotApplied(
				whichProject(
					projects.filter((project) => projectIds.includes(project.id)),
				),
			);
		}
		projectId = projectIds[0]!;
	}
	const project = await getProjectByIdForOrganization(
		host.deps.core,
		host.deps.organizationId,
		projectId,
	);
	if (!project) throw new CallNotApplied("Project not found");
	return project;
}

/**
 * Whether this person may take a Work action in the organization's
 * projects: the rule the API applies to a person who accepts a task, or
 * who completes one or steers its run. An owner or admin may in every
 * project; a member only where the project names them as an operator for
 * that action.
 */
export async function operatesIn(
	host: { deps: Pick<TenantDataPortDeps, "core" | "organizationId"> },
	userId: string,
	action: "acceptance" | "completion",
) {
	const member = await getMemberAccessByUserId(
		host.deps.core,
		host.deps.organizationId,
		userId,
	);
	return (project: Project) => canOperateProjectWork(member, project, action);
}
