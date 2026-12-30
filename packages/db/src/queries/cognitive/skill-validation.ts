import { skillInstructionBody } from "@tedix/api-contract/utils/skill-frontmatter";
import { validateSkillSchedulePolicy } from "@tedix/api-contract/utils/skill-schedule";
import { skillScheduleFiresDaily } from "@tedix/api-contract/utils/cron-schedule";
import { eq } from "drizzle-orm";
import { parse as parseYaml } from "yaml";
import { skillSlug } from "@tedix/api-contract/utils/skill-slug";
import type { FactoryRunContext } from "../factories/build-state";
import type { DbClient } from "../../client";
import { appTools } from "../../schema-pg/tables/apps";
import {
	lintCapabilityManifest,
	scanForSecretLiterals,
} from "./skill-capability-lint";
import { lintFactoryWorkflow } from "./skill-factory-validation";
import {
	parseSkillFrontmatterCapabilities,
	resolveToolSlugsForApp,
	validateSkillGroundingPolicy,
	validateSkillReliabilityPolicy,
} from "./skill-tool-metadata";
import {
	hasWorkflowEligibility,
	parseWorkflowModule,
	walkAst,
} from "./workflow-ast";
import { validateWorkflowSource } from "./workflow-source-validation";

// ============================================================================
// Skill Validation + Tool Slug Resolution
// ============================================================================

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface SkillValidationIssue {
	code: string;
	message: string;
	path?: string;
	missingTools?: string[];
}

export interface SkillValidationResult {
	valid: boolean;
	errors: SkillValidationIssue[];
	warnings: SkillValidationIssue[];
}

export interface SkillValidationInput {
	factory?: FactoryRunContext | null;
	title?: string;
	description?: string;
	summary?: string;
	content?: string;
	files?: Record<string, string> | null;
	toolSlugs?: string[];
	metadataToolSlugs?: string[];
	/** Improve only: the skill's stored namespace → appId bindings, so a namespace whose app was renamed still resolves. */
	mcpAppBindings?: unknown;
	/** Owning organization; a binding counts only for its own or a public app. */
	organizationId?: string;
	/** Stored skill slug; a factory workflow's FACTORY.slug must match it. */
	slug?: string | null;
	/** Stored owner tedi; a factory workflow's FACTORY.ownerTediId must match it. */
	ownerTediId?: string | null;
}

/**
 * Validate skill input shape (used by both contract validate endpoint and pre-mutation gate).
 * `appId` is optional — if provided, runs app-scoped checks (toolSlug resolution, stale upstream-without-tools).
 */
export async function validateSkillInput(
	db: DbClient,
	input: SkillValidationInput,
	appId?: string | null,
): Promise<SkillValidationResult> {
	const errors: SkillValidationIssue[] = [];
	const warnings: SkillValidationIssue[] = [];

	const description = input.description?.trim() ?? "";
	const summary = input.summary?.trim() ?? "";
	const title = input.title?.trim() ?? "";
	const content = input.content ?? "";

	// MISSING_DESCRIPTION
	if (!description && !summary && !title) {
		errors.push({
			code: "MISSING_DESCRIPTION",
			message: "One of description, summary, or title is required",
			path: "description",
		});
	}

	// INVALID_NAME — slug derived from title must match pattern
	if (title) {
		const slug = skillSlug(title);
		if (!slug || slug.length < 1 || slug.length > 64 || !SLUG_RE.test(slug)) {
			errors.push({
				code: "INVALID_NAME",
				message: `Slug derived from title is invalid: "${slug}". Must match ^[a-z0-9]+(?:-[a-z0-9]+)*$ and be 1-64 chars.`,
				path: "title",
			});
		}
	}

	// EMPTY_BODY
	if (content.trim().length === 0) {
		errors.push({
			code: "EMPTY_BODY",
			message:
				"content must not be empty (canonical skill body lives in content)",
			path: "content",
		});
	}

	// File-related errors
	if (input.files) {
		for (const filePath of Object.keys(input.files)) {
			if (filePath === "SKILL.md") {
				errors.push({
					code: "FILES_HAS_SKILL_MD",
					message:
						"files['SKILL.md'] is reserved — canonical body lives in `content`",
					path: `files["${filePath}"]`,
				});
				continue;
			}
			if (
				filePath.includes("..") ||
				filePath.startsWith("/") ||
				filePath.includes("\\") ||
				/^\w+:/.test(filePath)
			) {
				errors.push({
					code: "FILE_PATH_TRAVERSAL",
					message: `File path "${filePath}" is unsafe (path traversal, absolute, or URL/scheme prefix)`,
					path: `files["${filePath}"]`,
				});
			}
			if (filePath.endsWith("/SKILL.md")) {
				errors.push({
					code: "FILE_PATH_NESTED_SKILL_MD",
					message: `Nested "${filePath}" not allowed — skills don't nest`,
					path: `files["${filePath}"]`,
				});
			}
		}

		// Workflow validation gates the only executable skill path. The runner
		// loads TypeScript snapshots from files["scripts/workflow.ts"]. Reject
		// executable-lookalike paths so callers don't ship dead code that looks
		// runnable; supporting scripts under other paths remain allowed.
		for (const lookalike of [
			"scripts/workflow.js",
			"scripts/workflow.mjs",
			"scripts/workflow.cjs",
		]) {
			if (lookalike in input.files) {
				errors.push({
					code: "UNSUPPORTED_WORKFLOW_JS",
					message: `Executable skill workflows must use files['scripts/workflow.ts']; ${lookalike} is not supported by run_skill_workflow`,
					path: `files["${lookalike}"]`,
				});
			}
		}
		const workflowKey = "scripts/workflow.ts";
		if (workflowKey in input.files) {
			const source = input.files[workflowKey] ?? "";
			// Capability manifest comes from SKILL.md frontmatter (in `content`).
			const capabilities = parseSkillFrontmatterCapabilities(content);
			const workflowIssues = validateWorkflowSource(
				source,
				workflowKey,
				capabilities,
			);
			errors.push(...workflowIssues);
			const factory = lintFactoryWorkflow({
				source,
				content,
				skillSlug: input.slug,
				ownerTediId: input.ownerTediId,
			});
			errors.push(...factory.errors);
			warnings.push(...factory.warnings);
		}
	}

	// SKILL_GROUNDING_INVALID — a malformed grounding policy is an ERROR, not a
	// warning. Accepting it would ship a skill that believes it declared a
	// standard of proof while the runtime reads "none required".
	errors.push(...validateSkillGroundingPolicy(content));

	// Warnings
	if (description && description.length < 20) {
		warnings.push({
			code: "SHORT_DESCRIPTION",
			message: `description is very short (${description.length} chars) — aim for >=20 chars for discoverability`,
			path: "description",
		});
	}

	if (content.length > 8000) {
		warnings.push({
			code: "LONG_BODY",
			message: `content is large (${content.length} chars) — consider moving reference material to files["references/..."]`,
			path: "content",
		});
	}

	if (!summary) {
		warnings.push({
			code: "MISSING_SUMMARY",
			message:
				"no summary provided — adding one improves progressive-disclosure UX",
			path: "summary",
		});
	}

	const declaredToolSlugs = [
		...new Set([
			...(input.toolSlugs ?? []),
			...(input.metadataToolSlugs ?? []),
		]),
	].filter(Boolean);
	const workflowCapabilities = input.files?.["scripts/workflow.ts"]
		? parseSkillFrontmatterCapabilities(content)
		: null;
	const hasWorkflowMcpCapabilities = Object.values(
		workflowCapabilities?.mcp ?? {},
	).some((methods) => methods.length > 0);
	if (declaredToolSlugs.length === 0 && !hasWorkflowMcpCapabilities) {
		warnings.push({
			code: "MISSING_TOOL_ASSOCIATION",
			message:
				"no tool association declared — add toolSlugs, metadata.io.modelcontextprotocol/tools, or executable-workflow capabilities.mcp so tools can be audited as skill-covered",
			path: "metadata.io.modelcontextprotocol/tools",
		});
	}
	if (input.metadataToolSlugs?.length && !appId) {
		warnings.push({
			code: "MCP_TOOL_METADATA_UNSCOPED",
			message:
				"metadata.io.modelcontextprotocol/tools is present but no appId/appSlug scope was provided, so tool names cannot be resolved to app_tools.id values",
			path: "metadata.io.modelcontextprotocol/tools",
		});
	}

	if (input.factory && input.files?.["scripts/workflow.ts"]) {
		warnings.push(
			...warnFactoryIdLiterals(
				input.files["scripts/workflow.ts"],
				input.factory,
			),
		);
	}

	// SKILL_SECRET_LITERAL — heuristic secret scan over the durable text columns.
	warnings.push(...scanForSecretLiterals(content, input.files));

	// SKILL_CAPABILITY_UNKNOWN_NAMESPACE / SKILL_CAPABILITY_UNKNOWN_METHOD —
	// resolve capability-manifest refs against real apps/app_tools rows so a
	// typo'd namespace or method is caught at record/improve time instead of
	// failing at dispatch via `isMethodAllowed`.
	const manifestCapabilities =
		workflowCapabilities ?? parseSkillFrontmatterCapabilities(content);
	errors.push(...validateSkillReliabilityPolicy(content));
	// SKILL_SCHEDULE_INVALID — the same parser the API scheduler fires from, so
	// a cron it cannot schedule is an error here rather than a vanished row.
	const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
	if (frontmatter !== undefined) {
		try {
			parseYaml(frontmatter);
		} catch (error) {
			warnings.push({
				code: "SKILL_FRONTMATTER_INVALID_YAML",
				message: `SKILL.md frontmatter is not valid YAML, so its capabilities manifest is ignored: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}. Quote values that contain ": " or start with a special character.`,
				path: "content",
			});
		}
	}
	const scheduleCheck = validateSkillSchedulePolicy(content);
	for (const issue of scheduleCheck.issues) {
		errors.push({
			code: issue.code,
			message: `${issue.message}. Supported cron syntax: five UTC fields (minute hour day-of-month month day-of-week), each a number, a-b range, * wildcard, an optional /step, or a comma list (for example 0-59/5, */15, 0 9 * * 1-5); names such as MON are not supported.`,
			path: issue.path,
		});
	}
	if (scheduleCheck.schedule) {
		if (scheduleCheck.schedule.followInstructions) {
			if (input.files?.["scripts/workflow.ts"] !== undefined) {
				errors.push({
					code: "SKILL_SCHEDULE_INVALID",
					message: "Remove the instructions schedule before adding a workflow.",
					path: "capabilities.schedule.followInstructions",
				});
			} else if (!skillInstructionBody(content)) {
				errors.push({
					code: "SKILL_SCHEDULE_INVALID",
					message:
						"Write instructions for the tedi before scheduling this skill.",
					path: "content",
				});
			}
		} else if (
			scheduleCheck.schedule.executionKind === "inference" &&
			hasWorkflowEligibility(input.files?.["scripts/workflow.ts"] ?? "") ===
				false
		) {
			errors.push({
				code: "BACKGROUND_ELIGIBILITY_REQUIRED",
				message:
					"Inference schedules must export eligibility(event, step, env) on the default workflow object. Return status (eligible, no_work or unavailable), a non-empty inputWatermark and non-empty evidenceRefs; run must return backgroundOutcome after eligible work.",
				path: 'files["scripts/workflow.ts"]',
			});
		}
		if (!skillScheduleFiresDaily(scheduleCheck.schedule.cron))
			warnings.push({
				code: "SKILL_SCHEDULE_LESS_THAN_DAILY",
				message: `capabilities.schedule cron "${scheduleCheck.schedule.cron}" skips whole days. Factories run at least daily: use a daily cron (for example 0 7 * * *) and let eligibility return no_work on days with nothing to do.`,
				path: "capabilities.schedule.cron",
			});
		warnings.push({
			code: "SKILL_SCHEDULE_PROJECTED_WHEN_ACTIVE",
			message:
				"capabilities.schedule only creates a skill_schedules row once the skill is active (not draft, stale or archived) and has an owning tediId; check skill_schedules after publishing.",
			path: "capabilities.schedule",
		});
	}
	if (Object.keys(manifestCapabilities.mcp).length) {
		warnings.push(
			...(await lintCapabilityManifest(db, manifestCapabilities, input)),
		);
	}

	// App-scoped checks
	if (appId) {
		// UNRESOLVED_TOOL_SLUGS
		if (declaredToolSlugs.length) {
			const { unresolved } = await resolveToolSlugsForApp(
				db,
				appId,
				declaredToolSlugs,
			);
			if (unresolved.length) {
				warnings.push({
					code: "UNRESOLVED_TOOL_SLUGS",
					message: `toolSlugs not found in app_tools for appId ${appId}: ${unresolved.join(", ")}`,
					path: "metadata.io.modelcontextprotocol/tools",
					missingTools: unresolved,
				});
			}
		}

		// APP_STALE_UPSTREAM_NO_TOOLS — stale upstreamMcpUrl with 0 D1 tools
		const app = await db.query.apps.findFirst({ where: { id: appId } });
		if (app) {
			const mcpConfig = app.metadata?.mcpConfig as
				| Record<string, unknown>
				| undefined;
			if (mcpConfig?.upstreamMcpUrl) {
				const toolRows = await db
					.select({ id: appTools.id })
					.from(appTools)
					.where(eq(appTools.appId, appId))
					.limit(1);
				if (toolRows.length === 0) {
					warnings.push({
						code: "APP_STALE_UPSTREAM_NO_TOOLS",
						message: `App ${appId} has stale upstreamMcpUrl config with 0 D1 tools — materialize upstream tools before binding skills`,
						path: "appId",
					});
				}
			}
		}
	}

	return {
		valid: errors.length === 0,
		errors,
		warnings,
	};
}

/** Literal IDs belonging to this binding make otherwise reusable workflows drift. */
export function warnFactoryIdLiterals(
	source: string,
	factory: FactoryRunContext,
): SkillValidationIssue[] {
	const ids = new Set(
		[
			...Object.values(factory),
			factory.output?.id,
			...Object.values(factory.resourceIds ?? {}),
		]
			.filter((value): value is string => typeof value === "string")
			.map((value) => value.toLowerCase()),
	);
	const found = new Set<string>();
	for (const stmt of parseWorkflowModule(source).body)
		walkAst(stmt, (node) => {
			const value =
				node.type === "StringLiteral"
					? node.value
					: node.type === "TemplateElement"
						? (node.value as { raw?: string })?.raw
						: null;
			if (typeof value !== "string") return;
			for (const id of value.match(
				/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
			) ?? []) {
				if (ids.has(id.toLowerCase())) found.add(id);
			}
		});
	return [...found].map((id) => ({
		code: "FACTORY_ID_LITERAL",
		path: 'files["scripts/workflow.ts"]',
		message: `Literal ${id} matches the bound factory. Read env.__RUN_CONTEXT__.factory instead so new runs follow the current binding and Workspace Blueprint pin.`,
	}));
}
