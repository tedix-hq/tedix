import Mustache from "mustache";
import {
	type ExpertiseSummary,
	generateHeartbeatMd,
} from "./workspace-heartbeat";
import {
	type EvolutionStrategy,
	type PolicyPackDefinition,
	readCronTemplates,
} from "./workspace-policy-pack";
import {
	DEFAULT_AGENTS_TEMPLATE,
	DEFAULT_IDENTITY_TEMPLATE,
	DEFAULT_MEMORY_TEMPLATE,
	DEFAULT_SOUL_TEMPLATE,
	DEFAULT_TOOLS_TEMPLATE,
	DEFAULT_USER_TEMPLATE,
} from "./workspace-template-defaults";
import {
	buildTemplateView,
	type TediWorkspaceIdentity,
} from "./workspace-template-view";

// Disable HTML escaping — we're rendering markdown, not HTML.
// Mustache escapes `&`, `<`, `>`, `"` by default which breaks markdown content.
Mustache.escape = (text: string) => text;

export interface WorkspaceTemplateSetDefinition {
	files?: unknown;
	platformFiles?: unknown;
}

export interface ResolvedWorkspaceFiles {
	/** User-editable files (write-if-absent) */
	workspaceFiles: Record<string, string>;
	/** Platform-managed files (always overwrite) */
	platformFiles: Record<string, string>;
}

/**
 * Resolve the complete set of workspace files for a tedi.
 * A stored Mustache template overrides the built-in default if it renders successfully.
 */
export function resolveWorkspaceFiles(
	tedi: TediWorkspaceIdentity,
	templateOverrides?: WorkspaceTemplateSetDefinition | null,
	policyPackDef?: PolicyPackDefinition | null,
	compiledPatterns?: string[] | null,
	expertise?: ExpertiseSummary[] | null,
	evolutionStrategy?: EvolutionStrategy | null,
): ResolvedWorkspaceFiles {
	const view = buildTemplateView(tedi);

	const getOverride = (bag: unknown, key: string): string | undefined => {
		if (!bag || typeof bag !== "object") return undefined;
		const value = (bag as Record<string, unknown>)[key];
		return typeof value === "string" ? value : undefined;
	};

	const renderOverride = (key: string, template: string | undefined) => {
		if (template === undefined) return undefined;
		try {
			return Mustache.render(template, view);
		} catch {
			console.warn("workspace_template_override_render_failed", { key });
			return undefined;
		}
	};

	const files = templateOverrides?.files;
	const platformFiles = templateOverrides?.platformFiles;
	const renderWorkspaceFile = (key: string, defaultTemplate: string) =>
		renderOverride(key, getOverride(files, key)) ??
		Mustache.render(defaultTemplate, view);

	const soulContent = renderWorkspaceFile("soul", DEFAULT_SOUL_TEMPLATE);
	const identityContent = renderWorkspaceFile(
		"identity",
		DEFAULT_IDENTITY_TEMPLATE,
	);
	const userContent = renderWorkspaceFile("user", DEFAULT_USER_TEMPLATE);
	let agentsContent = renderWorkspaceFile("agents", DEFAULT_AGENTS_TEMPLATE);

	if (compiledPatterns && compiledPatterns.length > 0) {
		const unique = [...new Set(compiledPatterns)];
		const patternSection = [
			"\n\n## Compiled Patterns — Learned from Experience\n",
			"These patterns were automatically extracted from your successful decisions. Follow them as guidelines:\n",
			...unique.map((p) => `- ${p}`),
		].join("\n");
		agentsContent += patternSection;
	}

	const strategy = evolutionStrategy ?? "balanced";
	const evolutionSections: Record<EvolutionStrategy, string> = {
		balanced: `\n\n## Evolution Strategy: Balanced
Explore aggressively — use curiosity tools to fill knowledge gaps. Optimize existing workflows when patterns emerge. Repair broken patterns when detected.`,
		harden: `\n\n## Evolution Strategy: Hardened
Focus on optimizing existing capabilities. Use curiosity/exploration tools sparingly — only when directly relevant to current objectives. Prioritize reliability over discovery.`,
		"repair-only": `\n\n## Evolution Strategy: Repair Only
Focus exclusively on fixing broken patterns and recovering from failures. Do NOT explore new areas or optimize working systems. All energy goes to stability.`,
	};
	agentsContent += Object.hasOwn(evolutionSections, strategy)
		? evolutionSections[strategy]
		: evolutionSections.balanced;

	const toolsContent = renderWorkspaceFile("tools", DEFAULT_TOOLS_TEMPLATE);
	const memoryContent = renderWorkspaceFile("memory", DEFAULT_MEMORY_TEMPLATE);

	const heartbeatOverride = getOverride(platformFiles, "heartbeat");
	const heartbeatContent =
		renderOverride("heartbeat", heartbeatOverride || undefined) ??
		generateHeartbeatMd(
			readCronTemplates(policyPackDef?.cronPolicy),
			expertise,
		);

	return {
		workspaceFiles: {
			"SOUL.md": soulContent,
			"IDENTITY.md": identityContent,
			"USER.md": userContent,
			"AGENTS.md": agentsContent,
			"TOOLS.md": toolsContent,
			"MEMORY.md": memoryContent,
		},
		platformFiles: {
			"HEARTBEAT.md": heartbeatContent,
		},
	};
}
