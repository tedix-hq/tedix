import { ExecutionCapabilitySchema } from "@tedix/api-contract/schemas/execution-requirement";
import {
	offeredInChat,
	parseModelRef,
} from "@tedix/api-contract/schemas/model-catalog";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import {
	gatewayForModelRef,
	organizationModelCatalog,
} from "@tedix/api-contract/utils/runner-providers";
import {
	orderedProviders,
	tedixCreditsOff,
} from "@tedix/api-contract/utils/runner-provider-order";
import type { DbClient } from "@tedix/db/client";
import { getSkillEntryBySlug } from "@tedix/db/queries/cognitive/skill-lookups";
import { getRuntimeProfileById } from "@tedix/db/queries/control-plane/definitions";
import { getPublishedModelCatalog } from "@tedix/db/queries/model-catalog";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import type { SkillEntry } from "@tedix/db/schema/cognitive";
import type { ModelPolicy } from "@tedix/db/schema/control-plane";
import { resolveBillingSettlementMode } from "../lib/billing-settlement-mode";
import { authorizeRuntimeBudget } from "./runtime-budget-admission";
import type { ExecutionPreflightSubject } from "./work-item-execution-preflight";

const SKILL_SLUG_SHAPE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface GadgetSkillExecutable {
	skill: SkillEntry;
	slug: string;
	workflowSource: string;
	skillDoc: string;
}

function gadgetSkillSlug(manifest: OsGadgetManifest): string | null {
	if (manifest.skillSlug) return manifest.skillSlug;
	if (manifest.entry.length <= 200 && SKILL_SLUG_SHAPE.test(manifest.entry)) {
		return manifest.entry;
	}
	return null;
}

export async function resolveGadgetExecutable(
	context: { db: DbClient },
	organizationId: string,
	manifest: OsGadgetManifest,
): Promise<GadgetSkillExecutable | string> {
	const slug = gadgetSkillSlug(manifest);
	if (!slug) {
		return "gadget_not_executable: the manifest declares no skillSlug and entry is not a skill slug";
	}
	const skill = await getSkillEntryBySlug(context.db, organizationId, slug);
	if (!skill) return `gadget_not_executable: no skill exists for slug ${slug}`;
	const files = (skill.files ?? null) as Record<string, string> | null;
	const workflowSource = files?.["scripts/workflow.ts"];
	if (!workflowSource) {
		return `gadget_not_executable: skill ${slug} has no files['scripts/workflow.ts']`;
	}
	return {
		skill,
		slug,
		workflowSource,
		skillDoc: files?.["SKILL.md"] ?? (skill.content as string | null) ?? "",
	};
}

async function resolveGadgetFallbackModel(db: DbClient, orgId: string) {
	const [published, policy] = await Promise.all([
		getPublishedModelCatalog(db),
		getOrganizationRunnerPolicy(db, orgId),
	]);
	const providers = effectiveProviders(policy);
	const sources = orderedProviders(providers, policy?.sourceOrder);
	const catalog = organizationModelCatalog(
		published,
		Object.fromEntries(sources),
		policy,
	);
	const pinnedRef = policy?.backgroundModelRef;
	const entries = catalog.entries.filter(
		(entry) =>
			offeredInChat(entry) &&
			entry.governance.routingMode === "fixed" &&
			(!pinnedRef || entry.ref === pinnedRef),
	);

	for (const [id, source] of sources) {
		if (!source.enabled) continue;
		const tedix = source.kind === "tedix_included";
		if (tedix && tedixCreditsOff(policy)) continue;
		const candidates = entries.filter((entry) => {
			if (source.kind === "gateway") {
				return gatewayForModelRef(providers, entry.ref)?.id === id;
			}
			return (
				(tedix || source.kind === "api_key") &&
				source.chatProviders?.includes(entry.provider)
			);
		});
		const entry =
			candidates.find(
				(candidate) => candidate.ref === catalog.defaults?.kernelRouteModelRef,
			) ?? candidates[0];
		if (entry) {
			return {
				provider: entry.provider,
				modelId: entry.modelId,
				tenantPaid: !tedix,
			};
		}
	}
	return null;
}

export async function authorizeGadgetInference(
	context: { db: DbClient; env: CloudflareEnv },
	params: {
		orgId: string;
		tediId: string;
		runtimeProfileId: string | null;
		executionId: string;
		idempotencyKey?: string;
	},
): Promise<
	| { allowed: true; reservationId: string | null }
	| { allowed: false; code: string }
> {
	const profile = params.runtimeProfileId
		? await getRuntimeProfileById(context.db, params.runtimeProfileId)
		: null;
	const modelPolicy = profile?.config?.modelPolicy as ModelPolicy | undefined;
	const ref =
		typeof modelPolicy?.chatModelRef === "string"
			? parseModelRef(modelPolicy.chatModelRef)
			: null;
	const fallback = ref
		? null
		: await resolveGadgetFallbackModel(context.db, params.orgId);
	const model = ref ?? fallback;
	if (!model) return { allowed: false, code: "model_route_unavailable" };
	const decision = await authorizeRuntimeBudget({
		preflightOnly: true,
		tenantPaid: fallback?.tenantPaid,
		db: context.db,
		env: context.env,
		request: {
			organizationId: params.orgId,
			tediId: params.tediId,
			settlementMode: resolveBillingSettlementMode(context.env),
			source: "gadget",
			provider: model.provider,
			model: model.modelId,
			estimatedInputTokens: 1,
			estimatedOutputTokens: 4_096,
			runId: params.executionId,
			idempotencyKey:
				params.idempotencyKey ?? `gadget-inference:${crypto.randomUUID()}`,
			metadata: { source: "gadget", executionId: params.executionId },
		},
	});
	if (!decision.allowed) return { allowed: false, code: decision.code };
	return { allowed: true, reservationId: decision.reservationId };
}

export function gadgetPreflightSubject(params: {
	subjectId: string;
	orgId: string;
	tediId: string;
	requestedCapabilities: string[];
}): ExecutionPreflightSubject {
	const requiredCapabilities = [
		...new Set(params.requestedCapabilities),
	].filter(
		(capability) => ExecutionCapabilitySchema.safeParse(capability).success,
	);
	return {
		id: params.subjectId,
		orgId: params.orgId,
		metadata: {
			capabilityBundle: {
				version: 1,
				targetTediId: params.tediId,
				requiredCapabilities,
			},
		},
		accountableOwnerType: "tedi",
		accountableOwnerId: params.tediId,
	};
}
