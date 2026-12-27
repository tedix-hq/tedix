import {
	type ExecutionCapability,
	type ExecutionRequirement,
	ExecutionRequirementSchema,
} from "@tedix/api-contract/schemas/execution-requirement";
import {
	INTERACTIVE_WORKSTATION_EXECUTION_CAPABILITIES,
	MANAGED_JOB_EXECUTION_CAPABILITIES,
} from "@tedix/api-contract/utils/execution-requirement";
import {
	delegationRequestContent,
	isOwnMachineRequest,
	isWorkspaceAppRequest,
} from "./delegation-request-classifiers";
import type { KernelRouteDecision } from "./route-schema";

const NATIVE_ONLY_SIGNAL =
	/\b(without (?:requesting |using )?(?:a )?workstation|no workstation|native (?:repository |workspace )?tools? only|(?:do not|don't|don’t|never) (?:use|request) (?:a )?workstation)\b/i;

const NEGATED_CAPABILITY_CLAUSE =
	/\b(?:without|do not|don't|must not|never)\b[^.!?;]{0,180}?(?=,\s*(?:then\s+)?(?:run|use|poll|return|perform|execute|read|inspect|check|validate)\b|\s+but\s+|[.!?;]|$)/gi;

const MANAGED_JOB_TOOL = /(?:^|[.:])(?:exec|read_execution|cancel_execution)$/;
/** Capabilities a workspace app edit never needs: its code is not a checkout. */
const CHECKOUT_CAPABILITIES = new Set<ExecutionCapability>([
	"repository_edit",
	"repository_read",
	"filesystem_transform",
	"process",
]);

const CAPABILITY_SIGNALS: ReadonlyArray<{
	capability: ExecutionCapability;
	pattern: RegExp;
}> = [
	{
		capability: "dependency_install",
		pattern: /\b(?:install|update) (?:dependencies|packages?|toolchain)\b/i,
	},
	{ capability: "typecheck", pattern: /\b(?:type-?check|tsc)\b/i },
	{
		capability: "tests",
		pattern:
			/\b(?:test (?:suite|run|command|file)|tests|(?:unit|integration|regression|e2e|smoke|browser) test|vitest|pytest|jest)\b|\b(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?test\b/i,
	},
	{ capability: "lint", pattern: /\b(?:lint|biome)\b/i },
	{
		capability: "build",
		// "Build a GTM plan" is ordinary tedi work, not a software build job.
		pattern:
			/\b(?:build|compile|bundle)\s+(?:(?:the|a|an|our|my)\s+)?(?:app|application|package|project|repo|repository|code|worker|site|website|frontend|backend|client|server|binary|assets?)\b|\b(?:run|execute)\s+(?:(?:the|a|an)\s+)?(?:production\s+)?build\b|\b(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?build\b/i,
	},
	{ capability: "deploy", pattern: /\b(?:deploy|release|ship)\b/i },
	{ capability: "notebook", pattern: /\b(?:notebook|jupyter)\b/i },
	{
		capability: "data",
		pattern:
			/\b(?:dataset|data processing|data transformation|statistics|statistical analysis|etl)\b/i,
	},
	{
		capability: "browser_session",
		pattern: /\b(?:browser session|chrome devtools|playwright)\b/i,
	},
	{
		capability: "dev_server",
		pattern: /\b(?:dev server|localhost|preview server)\b/i,
	},
	{
		capability: "git_network",
		pattern:
			/\b(?:git (?:pull|fetch)|rebase|bisect|merge conflict|origin\/main)\b/i,
	},
	{
		capability: "process",
		pattern:
			/\b(?:shell|bash|command line|(?:in|open|use) (?:the )?terminal|terminal (?:command|session|shell)|start (?:a )?process|docker|(?:run|invoke|delegate to) (?:codex|claude code))\b/i,
	},
	{
		capability: "filesystem_transform",
		pattern:
			/\b(?:workspace edit|multi-file|replace in files|transform files)\b/i,
	},
	{
		capability: "repository_edit",
		pattern:
			/\b(?:edit|change|implement|fix|refactor)\b|\b(?:write|update|create)\b[^.!?;\n]{0,60}\b(?:docs?|documentation|readme|files?|code)\b/i,
	},
	{
		capability: "repository_read",
		pattern:
			/\b(?:repository|repo|source code|codebase|readme(?:\.md)?|package\.json)\b|\b(?:read|review|inspect|explain|summari[sz]e)\b[^.!?;]{0,60}\b(?:files?|code|implementation)\b/i,
	},
	{
		capability: "live_verify",
		pattern: /\b(?:live verify|production proof|validate live)\b/i,
	},
];

function classifyCapabilities(
	content: string,
	route: KernelRouteDecision,
	pushDeclared: boolean,
): ExecutionCapability[] {
	const capabilities = new Set<ExecutionCapability>();
	const requestedContent = content
		.replace(NEGATED_CAPABILITY_CLAUSE, " ")
		.replace(/https?:\/\/\S+/gi, " ");
	const noRepositoryResearch =
		/\b(?:no\s+(?:repo(?:sitory)?|codebase|source code)\s+(?:research|lookup|inspection)(?:\s+(?:is\s+)?(?:needed|required)\b|(?=[.!?;]|$))|(?:repo(?:sitory)?|codebase|source code)\s+(?:research|lookup|inspection)\s+(?:is\s+)?not\s+(?:needed|required)\b|(?:do not|don't|never)\s+(?:research|inspect|read)\s+(?:the\s+)?(?:repo(?:sitory)?|codebase|source code)\b)/i.test(
			content,
		);
	const appEdit = isWorkspaceAppRequest(content, route);
	if (pushDeclared) capabilities.add("git_push");
	for (const signal of CAPABILITY_SIGNALS) {
		// Supplied source excerpts do not require a checkout when lookup is excluded.
		if (signal.capability === "repository_read" && noRepositoryResearch)
			continue;
		if (appEdit && CHECKOUT_CAPABILITIES.has(signal.capability)) continue;
		if (signal.pattern.test(requestedContent))
			capabilities.add(signal.capability);
	}
	for (const toolId of route.plannedToolIds) {
		const value = toolId.toLowerCase();
		if (
			value.includes("browser") &&
			!["browser_markdown", "browser_read_result"].includes(value)
		)
			capabilities.add("browser_session");
		if (value.includes("deploy")) capabilities.add("deploy");
		if (appEdit) continue;
		if (MANAGED_JOB_TOOL.test(value)) capabilities.add("data");
		if (/(?:^|[.:])(?:open_computer|close_computer)$/.test(value))
			capabilities.add("process");
	}
	return [...capabilities];
}

/**
 * Parse request/tool intent into typed capabilities, then select a surface from
 * a capability lattice. Detection never chooses the surface directly:
 * interactive OS capabilities dominate managed jobs, which dominate native
 * repository work.
 */
export function deriveExecutionRequirement(
	content: string,
	route: KernelRouteDecision,
	/** Set from the caller's or the Work Item's declaration, never from wording. */
	pushDeclared = false,
): ExecutionRequirement {
	const requestContent = delegationRequestContent(content);
	const requiredCapabilities = classifyCapabilities(
		requestContent,
		route,
		pushDeclared,
	);
	const nativeOnly = NATIVE_ONLY_SIGNAL.test(requestContent);
	const prohibitedSurfaces: ExecutionRequirement["prohibitedSurfaces"] =
		nativeOnly ? ["managed_job", "workstation"] : [];
	const nativeOnlyConflict =
		nativeOnly &&
		requiredCapabilities.some(
			(capability) =>
				MANAGED_JOB_EXECUTION_CAPABILITIES.has(capability) ||
				INTERACTIVE_WORKSTATION_EXECUTION_CAPABILITIES.has(capability),
		);
	if (nativeOnly) {
		return {
			surface: "native",
			requiredCapabilities,
			reason: nativeOnlyConflict
				? "the requested capabilities cannot be satisfied while the operator prohibits managed-job and workstation surfaces"
				: "the operator explicitly requested the Agent-runtime tool surface",
			fallbackSurface: null,
			prohibitedSurfaces,
			satisfiable: !nativeOnlyConflict,
		};
	}
	if (isOwnMachineRequest(requestContent)) {
		return {
			surface: "native",
			requiredCapabilities,
			reason:
				"the request names the person's own computer, which the machine command tools reach",
			fallbackSurface: null,
			prohibitedSurfaces,
			satisfiable: true,
		};
	}
	if (
		requiredCapabilities.some((capability) =>
			INTERACTIVE_WORKSTATION_EXECUTION_CAPABILITIES.has(capability),
		)
	) {
		return {
			surface: "workstation",
			requiredCapabilities,
			reason:
				"the typed capability set requires an interactive OS, process, browser, dev-server, or Git-network session",
			fallbackSurface: null,
			prohibitedSurfaces,
			satisfiable: true,
		};
	}
	if (
		requiredCapabilities.some((capability) =>
			MANAGED_JOB_EXECUTION_CAPABILITIES.has(capability),
		)
	) {
		return {
			surface: "managed_job",
			requiredCapabilities,
			reason:
				"the typed capability set requires a bounded durable job with a terminal receipt",
			fallbackSurface: "workstation",
			prohibitedSurfaces,
			satisfiable: true,
		};
	}
	if (
		route.effortClass === "embodied" &&
		!isWorkspaceAppRequest(requestContent, route) &&
		!(requiredCapabilities.length === 0 && /https?:\/\//i.test(requestContent))
	) {
		return {
			surface: "workstation",
			requiredCapabilities,
			reason:
				"the planner requested an embodied budget and no bounded managed-job path was identified",
			fallbackSurface: null,
			prohibitedSurfaces,
			satisfiable: true,
		};
	}
	return {
		surface: "native",
		requiredCapabilities,
		reason: "the typed capability set fits Agent-runtime tools",
		fallbackSurface: "workstation",
		prohibitedSurfaces,
		satisfiable: true,
	};
}

export function requiresWorkstation(
	requirement: ExecutionRequirement,
): boolean {
	return requirement.surface === "workstation";
}

export function requiresWorkstationLease(
	requirement: ExecutionRequirement,
): boolean {
	// A managed job has its own bounded execution receipt; only the interactive
	// workstation surface needs a workstation lease on the target tedi.
	return requirement.surface === "workstation";
}

/** A Work Item declares a push in its execution requirement, not in its text. */
export function workDeclaresPush(
	workItem: { metadata?: Record<string, unknown> | null } | null,
): boolean {
	const declared = ExecutionRequirementSchema.safeParse(
		workItem?.metadata?.executionRequirement,
	);
	return (
		declared.success && declared.data.requiredCapabilities.includes("git_push")
	);
}
