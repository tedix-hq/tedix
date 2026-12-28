import {
	GATEWAY_PLATFORM_MCP_NAMESPACES,
	WORKFLOW_PLATFORM_MCP_METHODS,
} from "@tedix/api-contract/utils/skill-manifest";
import { eq, inArray } from "drizzle-orm";
import type { DbClient } from "../../client";
import { apps } from "../../schema-pg/tables/access";
import { appTools } from "../../schema-pg/tables/apps";
import { chunkForBoundParams } from "../../utils/batch";
import type { WorkflowCapabilities } from "./skill-tool-metadata";
import type { SkillValidationIssue } from "./skill-validation";

/**
 * Secret-shaped literal patterns that must never be persisted into durable D1
 * skill rows. Heuristic by design (a doc example can match), so hits surface
 * as `SKILL_SECRET_LITERAL` warnings rather than write rejections; wire real
 * credentials through connections/app secrets and reference them by label.
 */
const SECRET_LITERAL_PATTERNS: Array<{ kind: string; re: RegExp }> = [
	{ kind: "API key (sk_...)", re: /\bsk_[A-Za-z0-9]{16,}\b/ },
	{ kind: "private key block", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
	{ kind: "bearer token", re: /\bBearer\s+[A-Za-z0-9._-]{20,}\b/ },
	{ kind: "AWS access key id", re: /\bAKIA[0-9A-Z]{16}\b/ },
	{ kind: "Descope key (K2...)", re: /\bK2[A-Za-z0-9]{24,}\b/ },
];

/** Scan skill text columns for secret-looking literals. Never echoes the match. */
export function scanForSecretLiterals(
	content: string,
	files: Record<string, string> | null | undefined,
): SkillValidationIssue[] {
	const issues: SkillValidationIssue[] = [];
	const scan = (text: string, path: string) => {
		for (const { kind, re } of SECRET_LITERAL_PATTERNS) {
			if (re.test(text)) {
				issues.push({
					code: "SKILL_SECRET_LITERAL",
					message: `Possible ${kind} literal in ${path} — skills are durable D1 rows; replace the credential with a placeholder and wire secrets through connections or app secrets`,
					path,
				});
			}
		}
	};
	scan(content, "content");
	for (const [filePath, fileContent] of Object.entries(files ?? {})) {
		scan(fileContent, `files["${filePath}"]`);
	}
	return issues;
}

/**
 * Reserved aggregate namespaces always resolve at dispatch — see
 * `AGGREGATE_NAMESPACES` in apps/skill-runtime/src/mcp-bridge-utils.ts.
 */
const RESERVED_CAPABILITY_NAMESPACES = new Set([
	"home",
	"tedi",
	...GATEWAY_PLATFORM_MCP_NAMESPACES,
	// Platform gateway namespace injected by the aggregate runtime. It is not
	// represented by an apps row, but `cognitive__record_artifact` is resolved
	// live by the same aggregate bridge used at workflow dispatch.
	"cognitive",
	// Same category: a gateway-native control-plane namespace with no apps row.
	// `env.MCP.rationale.create_rationale_records` is the canonical way a skill
	// workflow writes its operating receipt and resolves fine at dispatch — the
	// executive daily loops record every cycle through it. Without this entry
	// the write-time lint warned UNKNOWN_NAMESPACE on every correct executive
	// skill, which trains authors to ignore capability warnings wholesale.
	"rationale",
]);
const RESERVED_CAPABILITY_METHODS: Record<string, ReadonlySet<string>> = {
	cognitive: new Set(WORKFLOW_PLATFORM_MCP_METHODS.cognitive),
};

/**
 * Apps a skill's stored bindings point at, keyed by namespace. Mirrors the
 * runtime: a binding counts only while its app exists and belongs to the
 * skill's organization or is public, so a renamed app still resolves.
 */
async function listBoundApps(
	db: DbClient,
	namespaces: string[],
	binding?: { mcpAppBindings?: unknown; organizationId?: string },
): Promise<
	Map<
		string,
		{
			id: string;
			slug: string;
			metadata: (typeof apps.$inferSelect)["metadata"];
		}
	>
> {
	const out = new Map<
		string,
		{
			id: string;
			slug: string;
			metadata: (typeof apps.$inferSelect)["metadata"];
		}
	>();
	const stored = binding?.mcpAppBindings;
	if (!binding?.organizationId || !stored || typeof stored !== "object")
		return out;
	const bound = namespaces.flatMap((namespace) => {
		const appId = (stored as Record<string, unknown>)[namespace];
		return typeof appId === "string" && appId
			? [[namespace, appId] as const]
			: [];
	});
	if (!bound.length) return out;
	const rows: Array<{
		id: string;
		slug: string;
		metadata: (typeof apps.$inferSelect)["metadata"];
		organizationId: string | null;
		visibility: (typeof apps.$inferSelect)["visibility"];
	}> = [];
	for (const chunk of chunkForBoundParams(
		[...new Set(bound.map(([, appId]) => appId))],
		50,
	)) {
		rows.push(
			...(await db
				.select({
					id: apps.id,
					slug: apps.slug,
					metadata: apps.metadata,
					organizationId: apps.organizationId,
					visibility: apps.visibility,
				})
				.from(apps)
				.where(inArray(apps.id, chunk))),
		);
	}
	const byId = new Map(rows.map((row) => [row.id, row]));
	for (const [namespace, appId] of bound) {
		const app = byId.get(appId);
		if (
			app &&
			(app.organizationId === binding.organizationId ||
				app.visibility === "public")
		)
			out.set(namespace, {
				id: app.id,
				slug: app.slug,
				metadata: app.metadata,
			});
	}
	return out;
}

/**
 * Write-time lint over the executable-skill capability manifest. Resolves each
 * declared `capabilities.mcp` namespace the same way the skill-runtime does at
 * dispatch (`resolveNamespaceSlugs`: exact app slug → `${ns}-tedix` →
 * underscore→dash), then checks declared methods against the resolved app's
 * materialized `app_tools` rows. Warn-only by design: a namespace may target a
 * surface this control plane cannot see, and upstream-proxy or zero-tool
 * (dynamic/code-mode) apps resolve their tools at execution time.
 */
export async function lintCapabilityManifest(
	db: DbClient,
	capabilities: WorkflowCapabilities,
	binding?: { mcpAppBindings?: unknown; organizationId?: string },
): Promise<SkillValidationIssue[]> {
	const issues: SkillValidationIssue[] = [];
	for (const [namespace, knownMethods] of Object.entries(
		RESERVED_CAPABILITY_METHODS,
	)) {
		const declared = capabilities.mcp[namespace] ?? [];
		const unknown = declared.filter((method) => !knownMethods.has(method));
		if (unknown.length > 0) {
			issues.push({
				code: "SKILL_CAPABILITY_UNKNOWN_METHOD",
				message: `capabilities.mcp.${namespace} declares methods not provided by the workflow runtime: ${unknown.join(", ")}`,
				path: `capabilities.mcp.${namespace}`,
			});
		}
	}
	const namespaces = Object.keys(capabilities.mcp).filter(
		(namespace) => !RESERVED_CAPABILITY_NAMESPACES.has(namespace),
	);
	if (!namespaces.length) return issues;

	const candidates = new Set<string>();
	for (const namespace of namespaces) {
		candidates.add(namespace);
		candidates.add(`${namespace}-tedix`);
		candidates.add(namespace.replace(/_/g, "-"));
	}
	const appRows: Array<{
		id: string;
		slug: string;
		metadata: (typeof apps.$inferSelect)["metadata"];
	}> = [];
	// D1 caps bound parameters at 100 per statement; chunk the slug IN() list.
	for (const chunk of chunkForBoundParams([...candidates], 50)) {
		appRows.push(
			...(await db
				.select({ id: apps.id, slug: apps.slug, metadata: apps.metadata })
				.from(apps)
				.where(inArray(apps.slug, chunk))),
		);
	}
	const bySlug = new Map(appRows.map((row) => [row.slug, row]));
	const boundById = await listBoundApps(db, namespaces, binding);

	for (const namespace of namespaces) {
		const path = `capabilities.mcp.${namespace}`;
		const resolved =
			boundById.get(namespace) ??
			bySlug.get(namespace) ??
			bySlug.get(`${namespace}-tedix`) ??
			bySlug.get(namespace.replace(/_/g, "-"));
		if (!resolved) {
			issues.push({
				code: "SKILL_CAPABILITY_UNKNOWN_NAMESPACE",
				message: `capabilities.mcp namespace "${namespace}" resolves to no app slug ("${namespace}", "${namespace}-tedix", "${namespace.replace(/_/g, "-")}") — env.MCP.${namespace}.* calls will fail at dispatch unless the namespace targets a surface outside this control plane`,
				path,
			});
			continue;
		}

		const methods = capabilities.mcp[namespace] ?? [];
		if (!methods.length) continue;
		const mcpConfig = (
			resolved.metadata as { mcpConfig?: Record<string, unknown> } | null
		)?.mcpConfig;
		// Proxy apps materialize no local rows; their tool inventory lives upstream.
		if (mcpConfig?.upstreamMcpUrl) continue;
		const toolRows = await db
			.select({ toolId: appTools.toolId })
			.from(appTools)
			.where(eq(appTools.appId, resolved.id));
		// Zero materialized tools = dynamic/code-mode surface — nothing to check.
		if (!toolRows.length) continue;
		const known = new Set(toolRows.map((row) => row.toolId));
		// `isMethodAllowed` also accepts a declared method head for dotted calls,
		// so a declared head that matches a real tool id stays clean.
		const unknown = methods.filter((method) => {
			if (known.has(method)) return false;
			const head = method.split(".")[0];
			return !(head && known.has(head));
		});
		if (unknown.length) {
			issues.push({
				code: "SKILL_CAPABILITY_UNKNOWN_METHOD",
				message: `capabilities.mcp.${namespace} declares methods with no matching app_tools.tool_id on app "${resolved.slug}": ${unknown.join(", ")}`,
				path,
			});
		}
	}
	return issues;
}
