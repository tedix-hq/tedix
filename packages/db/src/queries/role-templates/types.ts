import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { RoleTemplateStandingObjective } from "../../schema/role-templates";
import type { McpCapabilityProfile } from "../../schema/tedi-status";

/** Typed failures when applying a role template to an existing tedi. */
export class RoleTemplateError extends Error {
	readonly reason:
		| "template_not_found"
		| "tedi_not_found"
		| "tedi_out_of_scope";

	constructor(
		reason: "template_not_found" | "tedi_not_found" | "tedi_out_of_scope",
		message: string,
	) {
		super(message);
		this.name = "RoleTemplateError";
		this.reason = reason;
	}
}

export interface CreateRoleTemplateParams {
	id?: string;
	/** Owning org, or null for a platform-wide template. */
	orgId?: string | null;
	key: string;
	name: string;
	description?: string | null;
	persona: string;
	standingObjectives?: RoleTemplateStandingObjective[];
	tags?: string[];
	capabilityProfile?: McpCapabilityProfile;
	cronTemplateNames?: string[];
	metadata?: Record<string, JsonValue>;
	createdAt?: string;
}

export interface ListRoleTemplatesOptions {
	/** Returns this org's templates PLUS platform-wide (orgId null) templates. */
	orgId?: string | null;
	includeArchived?: boolean;
	limit?: number;
	offset?: number;
}

export interface UpdateRoleTemplateParams {
	name?: string;
	description?: string | null;
	persona?: string;
	standingObjectives?: RoleTemplateStandingObjective[];
	tags?: string[];
	capabilityProfile?: McpCapabilityProfile;
	cronTemplateNames?: string[];
	metadata?: Record<string, JsonValue>;
	updatedAt?: string;
}

export interface ApplyRoleTemplateParams {
	tediId: string;
	templateKey: string;
	orgId: string;
}

export interface ApplyRoleTemplateSummary {
	templateId: string;
	templateKey: string;
	tediId: string;
	/** persona written to `tedis.personality`. */
	personaSet: boolean;
	/** Template request retained for review; applying a role never grants it. */
	requestedCapabilityProfile: McpCapabilityProfile;
	capabilityProfileChange: "not_applied_role_does_not_grant_authority";
	careerStage:
		| "shadow"
		| "apprentice"
		| "operator"
		| "specialist"
		| "lead"
		| "executive";
	/** Tags newly added (union delta) onto `tedis.tags`. */
	tagsAdded: string[];
	/** Full tag set after the union. */
	tagsAfter: string[];
	/** Standing-objective titles created this run. */
	objectivesCreated: string[];
	/** Existing standing objectives whose stale content/policy was reconciled. */
	objectivesUpdated: string[];
	/** Standing-objective titles already equal to the template. */
	objectivesSkipped: string[];
	/**
	 * Managed app-assignment reconcile (FGA) is NOT run here. Setting
	 * `tedis.tags` is the trigger; run tag-based assignment reconcile separately.
	 */
	assignmentReconcile: "not_run_setting_tags_is_the_trigger";
}
