/**
 * Who depends on a row before it is archived, retired or deleted.
 *
 * Same shape as `cognitive/skill-users.ts`: every dependent is something that
 * wrote a reference to the row itself — a workspace default, a project lead, a
 * provider installation, organization stewardship, Work assignments, schedules,
 * share links — never a guess from history. `blocksArchive` marks the
 * dependents whose use would actually stop; the rest are shown so the owner
 * sees the whole picture. `rowDependentsBlocking` applies the owner override:
 * every blocking dependent must be named in `acknowledged`.
 */

import type { DbQueryClient } from "../query-client";
import {
	listGadgetDependents,
	listOutputDependents,
	listWorkspaceDependents,
} from "./output-workspace-dependents";
import {
	listPolicyPackDependents,
	listProjectDependents,
	listRuntimeProfileDependents,
	listWorkspaceTemplateSetDependents,
} from "./project-dependents";
import { listTediDependents } from "./tedi-dependents";

/** A row lifecycle operation that consults dependents before it runs. */
export type RowDependentTargetKind =
	| "tedi"
	| "project"
	| "policy_pack"
	| "runtime_profile"
	| "workspace_template_set"
	| "output"
	| "workspace"
	| "gadget";

export interface RowDependentTarget {
	kind: RowDependentTargetKind;
	id: string;
	/**
	 * Owning organization. Null only for system-scoped rows (a system policy
	 * pack); dependents that need tenant scope are skipped without it.
	 */
	orgId?: string | null;
}

export interface RowDependent {
	/** Stable name of this use, quoted back to acknowledge it when retiring. */
	key: string;
	kind:
		| "workspace"
		| "project"
		| "tedi"
		| "installation"
		| "organization"
		| "work_item"
		| "attempt"
		| "execution"
		| "schedule"
		| "skill"
		| "share_link"
		| "proposal"
		| "factory"
		| "session"
		| "review_batch"
		| "source"
		| "output"
		| "gadget";
	/** One plain sentence, such as "Answers chat by default in Workspace \"Ops\"". */
	label: string;
	lastSeenAt: string | null;
	/** Retiring or archiving would stop this user from working. */
	blocksArchive: boolean;
}

/**
 * Everything that points at the row, grouped by what would stop if it were
 * archived, retired or deleted. An empty list means nothing depends on it.
 */
export async function listRowDependents(
	db: DbQueryClient,
	target: RowDependentTarget,
	gadgetSkillReadGrantCount?: number,
): Promise<RowDependent[]> {
	switch (target.kind) {
		case "tedi": {
			if (!target.orgId) return [];
			return listTediDependents(db, target.orgId, target.id);
		}
		case "project": {
			if (!target.orgId) return [];
			return listProjectDependents(db, target.orgId, target.id);
		}
		case "policy_pack":
			return listPolicyPackDependents(db, target.id);
		case "runtime_profile":
			return listRuntimeProfileDependents(db, target.id);
		case "workspace_template_set":
			return listWorkspaceTemplateSetDependents(db, target.id);
		case "output": {
			if (!target.orgId) return [];
			return listOutputDependents(db, target.orgId, target.id);
		}
		case "workspace": {
			if (!target.orgId) return [];
			return listWorkspaceDependents(db, target.orgId, target.id);
		}
		case "gadget": {
			if (!target.orgId) return [];
			return listGadgetDependents(
				db,
				target.orgId,
				target.id,
				gadgetSkillReadGrantCount,
			);
		}
	}
}

/**
 * The dependents that stop the operation: every one that would break and was
 * not named in `acknowledged`.
 */
export function rowDependentsBlocking(
	dependents: readonly RowDependent[],
	acknowledged: readonly string[] = [],
): RowDependent[] {
	return dependents.filter(
		(dependent) =>
			dependent.blocksArchive && !acknowledged.includes(dependent.key),
	);
}
