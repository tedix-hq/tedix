#!/usr/bin/env bun

import { readFileSync } from "node:fs";
import { ModelCatalogConfigSchema } from "@tedix/api-contract/schemas/model-catalog-config";
import {
	localModelConfig,
	localModelRef,
} from "@tedix/api-contract/schemas/local-model";
import {
	RUNNER_RULES_SLUG,
	RunnerRulesSchema,
} from "@tedix/api-contract/schemas/runner-rules";
import { WorkOnboardingSchema } from "@tedix/api-contract/schemas/work-onboarding";
import blueprint from "../apps/os/dev/demo-pack/work-blueprint.json";
import { LOCAL_WORKERS_AI_MODEL } from "./lib/local-workers-ai-model";
import {
	LOCAL_CORE_DATABASE_URL_ENV,
	localCoreDatabaseUrl,
} from "./lib/local-core-postgres";
import { runLocalPostgresSql } from "@tedix/db/test/local-postgres";

export const LOCAL_WORKERS_AI_MODEL_REF = `workers-ai/${LOCAL_WORKERS_AI_MODEL}`;

/**
 * A small catalog, so local chat can route and answer through Workers AI and
 * workspace chat can compare a second model.
 */
export function localModelCatalog(
	ids: readonly string[] = [],
	visionIds: readonly string[] = [],
) {
	if (ids.length) {
		const defaultRef = localModelRef(ids[0]!);
		return ModelCatalogConfigSchema.parse({
			version: 1,
			entries: ids.map((id) => ({
				ref: localModelRef(id),
				provider: "local-openai",
				modelId: id,
				label: id.slice(0, 200),
				reasoning: false,
				tier: "balanced",
				imageInput: visionIds.includes(id) ? "supported" : "unsupported",
				governance: {
					weightAccess: "mixed",
					residencyControl: "customer-provider",
					routingMode: "fixed",
				},
				lifecycle: "active",
				maxOutputTokens: 8_192,
			})),
			fallback: { version: 1, maxTransitions: 0, ladder: {} },
			defaults: {
				kernelRouteModelRef: defaultRef,
				personChatModelRef: defaultRef,
			},
		});
	}
	return ModelCatalogConfigSchema.parse({
		version: 1,
		entries: [
			{
				ref: LOCAL_WORKERS_AI_MODEL_REF,
				provider: "workers-ai",
				modelId: LOCAL_WORKERS_AI_MODEL,
				label: "GLM 5.3",
				reasoning: true,
				tier: "balanced",
				imageInput: "unsupported",
				governance: {
					weightAccess: "open-weights",
					residencyControl: "cloudflare-network",
					routingMode: "fixed",
				},
				lifecycle: "active",
				maxOutputTokens: 128_000,
				reasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
			},
			{
				ref: "workers-ai/@cf/openai/gpt-oss-120b",
				provider: "workers-ai",
				modelId: "@cf/openai/gpt-oss-120b",
				label: "GPT OSS 120B",
				reasoning: true,
				tier: "balanced",
				imageInput: "unsupported",
				governance: {
					weightAccess: "open-weights",
					residencyControl: "cloudflare-network",
					routingMode: "fixed",
				},
				lifecycle: "active",
				reasoningEfforts: ["low", "medium", "high"],
			},
		],
		fallback: { version: 1, maxTransitions: 0, ladder: {} },
		defaults: {
			kernelRouteModelRef: LOCAL_WORKERS_AI_MODEL_REF,
			workersAiModelRef: LOCAL_WORKERS_AI_MODEL_REF,
		},
	});
}

/** What every local runner tells a run before its first turn. */
const LOCAL_RUNNER_RULES = `## Runner ownership
The runner reads these rules from Tedix before each launch. Your session has its own verified agent identity and an admitted Work Attempt before its first model turn. Keep the supplied Work and Attempt identity. The runner owns heartbeats, telemetry and Attempt settlement; do not start, settle or complete a second Attempt.

Never automate human consent, MFA, user presence, or impersonation. A task note does not override provider permissions or admission. A bounded owner delegation can authorize only its stated action. Keep the final result and evidence in the matching Tedix OS Work; local files are working buffers.`;

const q = (value: string) => `'${value.replaceAll("'", "''")}'`;

function systemPack(slug: string, name: string, definition: unknown) {
	return `INSERT INTO policy_packs (id,organization_id,name,slug,scope,target,status,version,published_at,published_by,definition)
 SELECT ${q(crypto.randomUUID())},NULL,${q(name)},${q(slug)},'system','shared','active',1,${q(new Date().toISOString())},'local-development',${q(JSON.stringify(definition))}
 WHERE NOT EXISTS (SELECT 1 FROM policy_packs WHERE scope='system' AND slug=${q(slug)});\n`;
}

/**
 * Local installation setup only; never replaces an operator's existing
 * publication. Publish an empty catalog when inference is off so model reads
 * work without making any models available.
 */
export function localInstallationSeedSql(
	options: {
		workersAi?: boolean;
		localModelIds?: readonly string[];
		localVisionModelIds?: readonly string[];
	} = {},
) {
	const workOnboarding = WorkOnboardingSchema.parse({
		version: 1,
		definition: blueprint,
	});
	const modelCatalog =
		options.workersAi || options.localModelIds?.length
			? localModelCatalog(options.localModelIds, options.localVisionModelIds)
			: ModelCatalogConfigSchema.parse({
					version: 1,
					entries: [],
					fallback: { version: 1, maxTransitions: 0, ladder: {} },
				});
	return (
		systemPack("work-onboarding", "Local Work onboarding", { workOnboarding }) +
		systemPack(RUNNER_RULES_SLUG, "Local runner rules", {
			runnerRules: RunnerRulesSchema.parse({ content: LOCAL_RUNNER_RULES }),
		}) +
		systemPack("model-catalog", "Local model catalog", { modelCatalog }) +
		// Keep the launcher's catalog in sync when switching inference modes.
		`UPDATE policy_packs SET definition=${q(JSON.stringify({ modelCatalog }))}
 WHERE scope='system' AND slug='model-catalog' AND published_by='local-development' AND name='Local model catalog';\n`
	);
}

if (import.meta.main) {
	const seedOptions = {
		workersAi: process.env.TEDIX_LOCAL_INFERENCE_BACKEND === "workers-ai",
		localVisionModelIds: process.env.TEDIX_LOCAL_MODEL_VISION_IDS?.split(
			",",
		).map((id) => id.trim()),
		localModelIds:
			process.env.TEDIX_LOCAL_INFERENCE_BACKEND === "local"
				? localModelConfig({
						ENVIRONMENT: "development",
						TEDIX_LOCAL_DEMO_ENABLED: "true",
						TEDIX_LOCAL_INFERENCE_BACKEND: "local",
						TEDIX_LOCAL_MODEL_BASE_URL: process.env.TEDIX_LOCAL_MODEL_BASE_URL,
						TEDIX_LOCAL_MODEL_IDS: process.env.TEDIX_LOCAL_MODEL_IDS,
					})?.ids
				: undefined,
	};
	const url = localCoreDatabaseUrl();
	if (!url)
		throw new Error(`Local seeding needs ${LOCAL_CORE_DATABASE_URL_ENV}`);
	const seedFile = (name: string) =>
		readFileSync(new URL(name, import.meta.url), "utf8");
	// Each call is one batch. App catalog tables live in their own schema.
	await runLocalPostgresSql(
		url,
		`SET search_path TO public, catalog;\n${seedFile("./local-reference-data.sql")}\n${seedFile("./local-app-catalog.generated.sql")}`,
	);
	await runLocalPostgresSql(url, localInstallationSeedSql(seedOptions));
}
