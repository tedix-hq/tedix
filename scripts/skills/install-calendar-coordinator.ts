/** Canonical asset installation only. Default execution is local and read-only. */
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type { getApiClient } from "@tedix/api-client/client";
import type { ApiContract } from "@tedix/api-contract/contracts/api";
import { OsBlueprintDefinitionSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import { personalResourceScopesCover } from "@tedix/api-contract/utils/personal-resource-tool-binding";
import {
	type InstallOptions,
	parseOptions,
} from "./calendar-coordinator-options";
import {
	type Assets,
	installPlan,
	METHOD,
	type OsBlueprintResourceRequirement,
	sourceHash,
} from "./calendar-coordinator-plan";

type ApiClient = ReturnType<typeof getApiClient<ApiContract>>;
export type InstallerClient = Pick<
	ApiClient,
	"tedis" | "connections" | "apps" | "skills" | "osWorkspaces"
>;
function verifyProviders(
	providers: Awaited<
		ReturnType<InstallerClient["connections"]["listProviders"]>
	>["data"],
	resources: OsBlueprintResourceRequirement[],
) {
	for (const resource of resources) {
		const provider = providers.find((row) => row.appId === resource.providerId);
		if (
			!provider?.enabled ||
			provider.connectionType !== "oauth" ||
			!provider.supportedScopes.includes("user")
		)
			throw new Error(
				`Personal OAuth provider is unavailable: ${resource.providerId}`,
			);
		if (!personalResourceScopesCover(provider.availableScopes, resource.scopes))
			throw new Error(
				`Provider catalog lacks required calendar scopes: ${resource.providerId}`,
			);
	}
}
export async function installAssets(
	options: InstallOptions,
	assets: Assets,
	client?: InstallerClient,
) {
	const plan = installPlan(options, assets);
	if (!options.apply) return plan;
	if (
		!options.reviewed ||
		options.reviewReason.length < 10 ||
		options.reviewReason.length > 500
	)
		throw new Error("Explicit operator review is required");
	if (!client)
		throw new Error("Authenticated canonical API client is required");
	const [worker, providers, existing, blueprints, app] = await Promise.all([
		client.tedis.get({ tediId: options.workerId }),
		client.connections.listProviders({}),
		client.skills.listByOrg({ query: options.slug, limit: 100, summary: true }),
		client.osWorkspaces.blueprints.list({ limit: 100 }),
		client.apps.getBySlugWithTools({ slug: "tedix", toolIds: [METHOD] }),
	]);
	if (
		worker.id !== options.workerId ||
		worker.organizationId !== options.organizationId ||
		worker.status !== "active" ||
		worker.retiredAt
	)
		throw new Error(
			"Selected worker is not active in the requested organization",
		);
	verifyProviders(providers.data, plan.resources);
	if (
		existing.total > existing.entries.length ||
		existing.entries.some((entry) => entry.slug === options.slug)
	)
		throw new Error(
			"Skill exists or catalog is incomplete; inspect it instead of overwriting",
		);
	if (
		blueprints.truncated ||
		blueprints.items.some((row) => row.name === plan.blueprintName)
	)
		throw new Error(
			"Blueprint exists or catalog is incomplete; inspect it instead of overwriting",
		);
	const tool = app.tools.find((row) => row.toolId === METHOD && row.enabled);
	if (
		!app.app ||
		app.app.slug !== "tedix" ||
		!tool ||
		tool.config?.endpoint !== "calendarCoordinator/reconcileSubscription"
	)
		throw new Error("Canonical reconciliation tool is not installed");
	const recorded = await client.skills.record({
		title: options.slug,
		description:
			"Private calendar blockers with reviewed accounts, provider notifications and safe readback",
		tediId: options.workerId,
		visibility: "org",
		content: assets.content,
		files: { "scripts/workflow.ts": assets.workflow },
		appId: app.app.id,
		toolIds: [tool.id],
		validate: "error",
	});
	const skillId = recorded.entry.id;
	if (
		recorded.entry.organizationId !== options.organizationId ||
		recorded.entry.tediId !== options.workerId ||
		recorded.entry.slug !== options.slug ||
		recorded.entry.lifecycleState !== "draft" ||
		recorded.entry.content !== assets.content ||
		recorded.entry.files?.["scripts/workflow.ts"] !== assets.workflow ||
		!recorded.entry.toolIds?.includes(tool.id)
	)
		throw new Error(
			`Created skill ${skillId} has unexpected ownership or lifecycle; stopped before activation`,
		);
	await client.skills.improve({
		id: skillId,
		title: `Calendar coordinator · ${worker.name}`,
		lifecycleState: "active",
		force: true,
		validate: "error",
		revisionReasoning: `Operator reviewed installation: ${options.reviewReason}`,
	});
	const { entry } = await client.skills.get({ id: skillId });
	if (
		!entry ||
		entry.id !== skillId ||
		entry.organizationId !== options.organizationId ||
		entry.tediId !== options.workerId ||
		entry.slug !== options.slug ||
		entry.lifecycleState !== "active" ||
		!Number.isSafeInteger(entry.revision) ||
		entry.revision < 1 ||
		entry.content !== assets.content ||
		entry.files?.["scripts/workflow.ts"] !== assets.workflow ||
		sourceHash(entry.files["scripts/workflow.ts"]) !== plan.workflowSha256 ||
		!entry.toolIds?.includes(tool.id)
	)
		throw new Error(
			`Skill ${skillId} readback differs from reviewed asset; stopped before Blueprint creation`,
		);
	const definition = OsBlueprintDefinitionSchema.parse({
		gadgets: [],
		requirements: {
			version: 1,
			skills: [
				{
					role: "flow",
					skillId,
					slug: options.slug,
					revision: entry.revision,
					workflowSha256: plan.workflowSha256,
				},
			],
			connections: [],
			resources: plan.resources,
			policies: [],
			runtime: null,
			layout: null,
			outputs: [],
		},
	});
	const { blueprint } = await client.osWorkspaces.blueprints.create({
		name: plan.blueprintName,
		description:
			"Connect selected calendars, review personal access, preview blockers and explicitly enable monitoring",
	});
	if (
		blueprint.organizationId !== options.organizationId ||
		blueprint.status !== "draft" ||
		blueprint.name !== plan.blueprintName
	)
		throw new Error(
			`Blueprint ${blueprint.id} has unexpected ownership; installation stopped`,
		);
	await client.osWorkspaces.blueprints.revise({
		blueprintId: blueprint.id,
		expectedRevision: 0,
		definition,
	});
	const published = await client.osWorkspaces.blueprints.publish({
		blueprintId: blueprint.id,
	});
	const current = await client.osWorkspaces.blueprints.get({
		blueprintId: blueprint.id,
	});
	if (
		current.blueprint.organizationId !== options.organizationId ||
		current.blueprint.status !== "published" ||
		current.currentRevision?.id !== published.revision.id ||
		!isDeepStrictEqual(current.currentRevision.definition, definition)
	)
		throw new Error(
			`Blueprint ${blueprint.id} readback differs from pinned definition; inspect installation`,
		);
	return {
		...plan,
		skillId,
		skillRevision: entry.revision,
		blueprintId: blueprint.id,
		blueprintRevisionId: published.revision.id,
		monitoring: "not_installed",
	};
}
export async function main(
	argv: string[],
	environment: Record<string, string | undefined> = process.env,
) {
	const options = parseOptions(argv);
	const [content, workflow] = await Promise.all([
		readFile(
			new URL(
				"../../apps/skill-runtime/examples/calendar-coordinator/SKILL.md",
				import.meta.url,
			),
			"utf8",
		),
		readFile(
			new URL(
				"../../apps/skill-runtime/examples/calendar-coordinator/scripts/workflow.ts",
				import.meta.url,
			),
			"utf8",
		),
	]);
	if (!options.apply) return installAssets(options, { content, workflow });
	const key = environment.TEDIX_API_KEY;
	if (!key?.startsWith("sk_"))
		throw new Error("Apply requires a scoped TEDIX_API_KEY in the environment");
	const [{ getApiClient }, { withApiKey }] = await Promise.all([
		import("@tedix/api-client/client"),
		import("@tedix/api-client/adapters"),
	]);
	const client = getApiClient<ApiContract>(options.apiUrl, {
		getHeaders: withApiKey(key),
		credentials: "omit",
		timeoutMs: 30_000,
	});
	return installAssets(options, { content, workflow }, client);
}
if (import.meta.main) {
	main(process.argv.slice(2))
		.then((result) => console.log(JSON.stringify(result, null, 2)))
		.catch(() => {
			// Transport errors can include request data. Never echo credential-bearing details.
			console.error(
				"Calendar coordinator installation stopped. Inspect created assets before retrying; check arguments, catalog, permissions and operator review.",
			);
			process.exitCode = 1;
		});
}
