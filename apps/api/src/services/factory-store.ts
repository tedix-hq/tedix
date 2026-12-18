import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type {
	CreateFactoryResult,
	FactoryOutputKind,
} from "@tedix/api-contract/schemas/factories";
import type { WorkspaceSkillRunsAt } from "@tedix/api-contract/schemas/os-workspace-schedules";
import type { FactoryBinding } from "@tedix/db/queries/factories/binding";
import type { FactoryBuildState } from "@tedix/db/queries/factories/build-state";
import { FactoryBuildError } from "./factory-build-error";
import type { RenderedFactoryLane } from "./factory-lane-template";
import type { FactoryOwnerCandidate } from "./factory-owner";

/** The writes and lookups a build needs; the router binds them to D1. */
export interface FactoryStore {
	/** A signed-in human or operator key may activate the lane skill. */
	canActivate: boolean;
	load(params: {
		slug: string;
		projectKey: string;
	}): Promise<FactoryBuildState>;
	/** The calling tedi, when a tedi (not a human) calls. */
	callerTediId: string | null;
	/** The organization's active (unretired) tedis. */
	listOwnerCandidates(): Promise<FactoryOwnerCandidate[]>;
	workspaceExists(workspaceId: string): Promise<boolean>;
	/** Link the project to the Workspace's Work view; created is false when already linked. */
	linkWorkspaceProject(params: {
		workspaceId: string;
		projectId: string;
	}): Promise<{ created: boolean }>;
	/** List the lane skill in the Workspace's "Skills and schedules"; created is false when already listed. */
	linkWorkspaceSkill(params: {
		workspaceId: string;
		skillId: string;
		name: string;
		runsAt?: WorkspaceSkillRunsAt;
	}): Promise<{ created: boolean; updated?: boolean }>;
	/** An active Output of this organization, by id. */
	findOutputById(outputId: string): Promise<FactoryOutputRef | null>;
	/** The newest active Output of this kind and title in the Workspace. */
	findOutputByTitle(params: {
		workspaceId: string;
		title: string;
		kind: FactoryOutputKind;
	}): Promise<FactoryOutputRef | null>;
	createObjective(params: {
		ownerTediId: string;
		title: string;
		goal: string;
	}): Promise<string>;
	createProject(params: {
		key: string;
		name: string;
		goal: string;
		ownerTediId: string;
		objectiveId: string;
		metadata: Record<string, JsonValue>;
	}): Promise<{ id: string; key: string }>;
	/** Merge the binding into project metadata; link the objective if unset. */
	bindProject(params: {
		projectId: string;
		metadata: Record<string, JsonValue>;
		objectiveId: string | null;
	}): Promise<void>;
	createHealthItem(params: {
		title: string;
		description: string;
		projectId: string;
		objectiveId: string;
		ownerTediId: string;
		sourceIntentId: string;
		slug: string;
	}): Promise<string>;
	createLaneSkill(
		params: RenderedFactoryLane & { slug: string; ownerTediId: string },
	): Promise<{ id: string; lifecycleState: string | null }>;
	/**
	 * Activate a draft lane, which starts its schedule. `refused` carries the
	 * lifecycle gate's reason when the organization's pace-layer policy keeps
	 * it a draft until a passing certification run.
	 */
	activateLaneSkill(skillId: string): Promise<{
		lifecycleState: string | null;
		nextFireAt: string | null;
		refused?: string;
	}>;
}

export interface FactoryOutputRef {
	id: string;
	title: string;
	kind: string;
}

const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Resolve `output`: an id must name an active document or sheet of this
 * organization; a title reuses the newest match in the Workspace, else the
 * first run creates it there.
 */
export async function resolveFactoryOutput(
	store: FactoryStore,
	params: {
		ref: string;
		kind: FactoryOutputKind;
		workspaceId: string | null;
	},
): Promise<{
	output: NonNullable<FactoryBinding["output"]>;
	step: CreateFactoryResult["steps"][number];
}> {
	if (UUID_RE.test(params.ref)) {
		const found = await store.findOutputById(params.ref);
		if (!found) {
			throw new FactoryBuildError(
				"BAD_REQUEST",
				`Output ${params.ref} is not an active Output in this organization.`,
			);
		}
		if (found.kind !== "document" && found.kind !== "sheet") {
			throw new FactoryBuildError(
				"BAD_REQUEST",
				`Output ${params.ref} is a ${found.kind}; a factory writes into a document or a sheet.`,
			);
		}
		return {
			output: { id: found.id, title: found.title, kind: found.kind },
			step: { resource: "output", action: "reused", id: found.id },
		};
	}
	if (!params.workspaceId) {
		throw new FactoryBuildError(
			"BAD_REQUEST",
			"An output named by title needs workspaceId (CLI --workspace-id), the Workspace to find or create it in. Or pass the Output id.",
		);
	}
	const found = await store.findOutputByTitle({
		workspaceId: params.workspaceId,
		title: params.ref,
		kind: params.kind,
	});
	if (found) {
		return {
			output: { id: found.id, title: found.title, kind: params.kind },
			step: { resource: "output", action: "reused", id: found.id },
		};
	}
	return {
		output: { id: null, title: params.ref, kind: params.kind },
		step: {
			resource: "output",
			action: "would_create",
			id: null,
			note: `the first run creates ${params.kind} "${params.ref}"`,
		},
	};
}
