/**
 * Blueprint dependency preflight: read-only resolution of one pinned blueprint
 * revision's typed requirements against the CALLER's organization.
 *
 * It never mints authority, never provisions, and never reads a credential
 * value — the connection check asks only whether a token satisfying the
 * declared scopes exists, never what it contains.
 *
 * It emits the platform's single preflight vocabulary
 * (`WorkItemExecutionPreflightDecision`), the same shape Work Item dispatch
 * preflight and governed gadget dispatch already produce. The board's
 * per-dependency states map onto its verdicts one-for-one: `available` is
 * `allowed`, and `missing` / `denied` / `consent_required` / `incompatible`
 * keep their names.
 *
 * A decision is emitted only for a requirement the revision actually DECLARES.
 * An absent kind means "nothing was declared" — never "nothing was checked" —
 * and `resolvedPin` is populated only from a row that was really read.
 */

import type { OsBlueprintRequirements } from "@tedix/api-contract/schemas/os-blueprint-requirements";
import type {
	OsBlueprintDefinition,
	OsBlueprintPreflight,
} from "@tedix/api-contract/schemas/os-blueprint-definition";
import type { OsBlueprintResourceBinding } from "@tedix/api-contract/schemas/os-workspace-resources";
import type { WorkItemExecutionPreflightDecision } from "@tedix/api-contract/schemas/work-execution";
import type { DbClient } from "@tedix/db/client";
import {
	resolveConnectionDecisions,
	resolveLayoutDecisions,
	resolveOutputDecisions,
	resolveResourceDecisions,
} from "./blueprint-layout-decisions";
import { resolveRuntimeDecision } from "./blueprint-runtime-decisions";
import {
	resolveSkillAssetDecisions,
	resolveSkillDecisions,
} from "./blueprint-skill-decisions";
import {
	resolvePolicyDecisions,
	resolveStewardDecision,
} from "./blueprint-steward-decisions";

export type Decision = WorkItemExecutionPreflightDecision;

/**
 * Kinds whose failure refuses instantiation. These are the dependencies
 * instantiation REPRODUCES: if a pinned skill, policy pack, model, layout, or
 * output declaration cannot resolve to its exact pin, the workspace that would
 * be created is not the workspace the blueprint describes.
 *
 * `connection` is deliberately absent: connections are runtime credentials,
 * instantiation never copies one, and a workspace whose connections are not yet
 * consented is a normal, recoverable state.
 */
const DEFINITIONAL_KINDS = new Set<Decision["kind"]>([
	"skill",
	"policy_pack",
	"model",
	"layout",
	"output",
]);

export interface OsBlueprintPreflightInput {
	db: DbClient;
	env: CloudflareEnv;
	/** The CALLER's organization — never the organization that authored the blueprint. */
	organizationId: string;
	blueprintId: string;
	revisionId: string;
	revision: number;
	definition: OsBlueprintDefinition;
	/** Target tedi for model/runtime compatibility; defaults to the steward, else that kind resolves `missing`. */
	tediId?: string | null;
	/** An existing tedi of the caller's organization to steward the instance in place of the declared slug. */
	stewardTediId?: string | null;
	/** User identity a user-scoped connection could belong to. */
	ownerUserId?: string | null;
	resourceBindings?: OsBlueprintResourceBinding[];
	now?: string;
}

export async function resolveOsBlueprintPreflight(
	input: OsBlueprintPreflightInput,
): Promise<OsBlueprintPreflight> {
	const resolvedAt = input.now ?? new Date().toISOString();
	const declaredRequirements = input.definition.requirements;
	if (
		!declaredRequirements &&
		!input.definition.skills?.length &&
		!input.stewardTediId
	) {
		return {
			blueprintId: input.blueprintId,
			revisionId: input.revisionId,
			revision: input.revision,
			status: "not_configured",
			instantiateAllowed: true,
			targetTediId: input.tediId ?? null,
			requirements: null,
			decisions: [],
			blockingReasons: [],
			consentReasons: [],
			configurationReasons: [],
			resolvedAt,
		};
	}
	// Carried skills resolve even on a revision that declares no requirements.
	const requirements: OsBlueprintRequirements = declaredRequirements ?? {
		version: 1,
		skills: [],
		connections: [],
		policies: [],
		runtime: null,
		layout: null,
		outputs: [],
	};

	const steward = await resolveStewardDecision({
		db: input.db,
		organizationId: input.organizationId,
		requirements,
		stewardTediId: input.stewardTediId ?? null,
		callerUserId: input.ownerUserId ?? null,
	});
	const targetTediId = input.tediId ?? steward?.tediId ?? null;
	const [
		skillDecisions,
		skillAssetDecisions,
		policyDecisions,
		runtimeDecision,
		connectionDecisions,
	] = await Promise.all([
		resolveSkillDecisions({
			db: input.db,
			organizationId: input.organizationId,
			requirements,
		}),
		resolveSkillAssetDecisions({
			db: input.db,
			organizationId: input.organizationId,
			definition: input.definition,
		}),
		resolvePolicyDecisions({
			db: input.db,
			organizationId: input.organizationId,
			requirements,
		}),
		resolveRuntimeDecision({
			db: input.db,
			organizationId: input.organizationId,
			requirements,
			tediId: targetTediId,
			stewardWillBeCreated: steward?.willCreate ?? false,
		}),
		resolveConnectionDecisions({
			db: input.db,
			env: input.env,
			organizationId: input.organizationId,
			ownerUserId: input.ownerUserId ?? null,
			requirements,
		}),
	]);

	const decisions: Decision[] = [
		...(steward ? [steward.decision] : []),
		...skillDecisions,
		...skillAssetDecisions,
		...policyDecisions,
		...(runtimeDecision ? [runtimeDecision] : []),
		...resolveLayoutDecisions({
			definition: input.definition,
			requirements,
		}),
		...resolveOutputDecisions({ definition: input.definition, requirements }),
		...connectionDecisions,
		...resolveResourceDecisions({
			requirements,
			bindings: input.resourceBindings ?? [],
		}),
	];

	const blockingReasons = [
		...new Set(
			decisions
				.filter(
					(decision) =>
						DEFINITIONAL_KINDS.has(decision.kind) &&
						decision.verdict !== "allowed",
				)
				.map((decision) => decision.reason),
		),
	];
	const consentReasons = [
		...new Set(
			decisions
				.filter(
					(decision) =>
						decision.kind === "connection" && decision.verdict !== "allowed",
				)
				.map((decision) => decision.reason),
		),
	];
	const configurationReasons = [
		...new Set(
			decisions
				.filter(
					(decision) =>
						(decision.kind === "workspace_resource" ||
							decision.kind === "assignment") &&
						decision.verdict !== "allowed",
				)
				.map((decision) => decision.reason),
		),
	];
	const status =
		blockingReasons.length > 0
			? "blocked"
			: configurationReasons.length > 0
				? "needs_configuration"
				: consentReasons.length > 0
					? "needs_consent"
					: "ready";
	return {
		blueprintId: input.blueprintId,
		revisionId: input.revisionId,
		revision: input.revision,
		status,
		instantiateAllowed:
			status !== "blocked" && status !== "needs_configuration",
		targetTediId,
		requirements: declaredRequirements,
		decisions,
		blockingReasons,
		consentReasons,
		configurationReasons,
		resolvedAt,
	};
}
