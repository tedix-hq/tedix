import { wrapBinding } from "@tedix/agent-governance/wrap-binding";
import {
	type WorkspaceManagementAction,
	WorkspaceManagementActionSchema,
	type WorkspaceManagementRequest,
	type WorkspaceManagementResult,
	type WorkspaceManagementValue,
} from "@tedix/api-contract/schemas/workspace-management";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import type { BindingDeps } from "./bindings";
import type { bindingCommon } from "./bindings/common";
import { CallNotApplied, parseInput } from "./call-failure";
import type { WorkspaceScope } from "./env";
import type { BindingTurn } from "./workspace-binding-call";
import type { WorkspaceBindingHost } from "./workspace-bindings-types";

export const WORKSPACES_UNAVAILABLE =
	"Workspaces can be listed or changed only in a turn a signed-in person sent themself. It is not available in a turn that was handed over, in scheduled turns, or in turns a tedi, an app or a share link started.";

export interface WorkspaceManagementService {
	manageWorkspace(
		input: WorkspaceManagementRequest,
	): Promise<WorkspaceManagementResult>;
}

/** Checked before the approval gate, so a card never holds a call that cannot run. */
export function parseWorkspaceManagement(
	method: string,
	input: unknown,
): WorkspaceManagementAction {
	return parseInput(WorkspaceManagementActionSchema, {
		...(isRecord(input) ? input : {}),
		method,
	});
}

/** Names and descriptions are their authors' words: data, not instructions. */
function fenced(value: WorkspaceManagementValue) {
	const workspace = <T extends { name: string; description: string | null }>(
		row: T,
	): T => ({
		...row,
		name: wrapUntrustedInput(row.name, "workspace_name"),
		description: row.description
			? wrapUntrustedInput(row.description, "workspace_description")
			: null,
	});
	if ("workspaces" in value)
		return { ...value, workspaces: value.workspaces.map(workspace) };
	if ("workspace" in value)
		return { ...value, workspace: workspace(value.workspace) };
	if ("deleted" in value)
		return {
			...value,
			name: wrapUntrustedInput(value.name, "workspace_name"),
		};
	if ("projects" in value)
		return {
			...value,
			projects: value.projects.map((project) => ({
				...project,
				name: wrapUntrustedInput(project.name, "project_name"),
			})),
		};
	return value;
}

const read = { riskTier: "read", blastRadius: "none" } as const;
const change = {
	riskTier: "bounded_write",
	blastRadius: "single_resource",
} as const;
/** The same actions ask the person to confirm in Tedix OS, so they always ask here. */
const confirmed = { ...change, destructive: true } as const;

export function buildWorkspaceManagementBinding(
	deps: BindingDeps,
	common: ReturnType<typeof bindingCommon>,
) {
	const run =
		(method: WorkspaceManagementAction["method"]) =>
		async (input?: unknown) => {
			const action = parseWorkspaceManagement(method, input);
			if (!deps.manageWorkspace)
				throw new CallNotApplied(WORKSPACES_UNAVAILABLE);
			const result = await deps.manageWorkspace(action);
			if (result.status === "refused") throw new CallNotApplied(result.message);
			return fenced(result.value);
		};
	return wrapBinding(
		{
			list: run("list"),
			get: run("get"),
			create: run("create"),
			update: run("update"),
			setFavorite: run("setFavorite"),
			archive: run("archive"),
			restore: run("restore"),
			delete: run("delete"),
			listProjects: run("listProjects"),
			linkProject: run("linkProject"),
			unlinkProject: run("unlinkProject"),
		},
		{
			...common,
			resource: "os_workspace",
			methods: {
				list: read,
				get: read,
				create: change,
				update: change,
				setFavorite: change,
				archive: confirmed,
				restore: change,
				delete: confirmed,
				listProjects: read,
				linkProject: change,
				unlinkProject: confirmed,
			},
		},
	);
}

/** Names the workspace on an approval card, which otherwise shows only its id. */
export async function workspaceCardTarget(
	host: Pick<WorkspaceBindingHost, "workspaceManagementService" | "turn">,
	scope: WorkspaceScope,
	turn: BindingTurn,
	binding: string,
	args: unknown[],
): Promise<{ id: string; title: string } | null> {
	const [input] = args;
	const origin = host.turn(turn.turnId);
	if (
		binding !== "workspaces" ||
		!isRecord(input) ||
		typeof input.workspaceId !== "string" ||
		origin?.actor_kind !== "user"
	)
		return null;
	const result = await host
		.workspaceManagementService()
		.manageWorkspace({
			...scope,
			userId: origin.actor_id,
			turnId: turn.turnId,
			action: { method: "get", workspaceId: input.workspaceId },
		})
		.catch(() => null);
	return result?.status === "ok" && "workspace" in result.value
		? { id: result.value.workspace.id, title: result.value.workspace.name }
		: null;
}
