import { isRecord } from "./is-record";
import { parseSkillFrontmatter } from "./skill-frontmatter";
import {
	DEFAULT_GROUNDING_POLICY,
	type GroundingPolicy,
	validateGroundingPolicy,
} from "./skill-grounding";
import {
	readSkillSchedulePolicy,
	type SkillSchedulePolicy,
} from "./skill-schedule";
import type { ExpectedAnnotations, RationaleMode } from "./skill-tool-policy";

export type ExpectedWorkflowTerminalStatus =
	| "completed"
	| "failed"
	| "canceled";

/**
 * Run-outcome policy used by reliability views.
 *
 * The policy is pinned with every admitted run. A terminal run defaults to an
 * expected `completed` outcome; when `params[parameter]` selects a declared
 * override, an intentional failure/cancellation counts as a successful
 * outcome without hiding the raw completion/failure counters.
 */
export interface WorkflowReliabilityPolicy {
	parameter: string;
	expectedTerminalStatuses: Record<string, ExpectedWorkflowTerminalStatus>;
}

/** Aggregate gateway methods supplied by the workflow platform, not D1 apps. */
export const WORKFLOW_PLATFORM_MCP_METHODS = {
	cognitive: ["record_artifact"],
} as const;

/** Namespaces supplied by the platform app mounted on organization gateways. */
export const GATEWAY_PLATFORM_MCP_NAMESPACES = [
	"analytics",
	"audit",
	"cognitive",
	"control",
	"external",
	"kernel",
	"mcp",
	"organizations",
	"os",
	"projects",
	"skills",
	"work",
] as const;

/**
 * Ephemeral-reasoner policy for `env.REASON` (see
 * `apps/skill-runtime/src/reason.ts`).
 *
 * Declared rather than implicit because unbounded LLM fan-out inside a step
 * the engine will retry is a cost vector, not just a capability. `maxCalls` is
 * a per-run ceiling that the runtime clamps again on its own side — a manifest
 * can only ever ask for LESS than the platform ceiling.
 */
export interface ReasonPolicy {
	enabled: boolean;
	maxCalls: number | null;
}

/**
 * Parsed executable-skill capabilities. Skills declare them in SKILL.md
 * frontmatter; the runtime uses them to decide what skill code can call.
 */
export interface CapabilityManifest {
	mcp: Record<string, string[]>;
	network: boolean;
	rationale: { mode: RationaleMode };
	expectedAnnotations: ExpectedAnnotations;
	grounding: GroundingPolicy;
	schedule: SkillSchedulePolicy | null;
	reliability: WorkflowReliabilityPolicy | null;
	reason: ReasonPolicy;
}

/** Undeclared means unavailable: env.REASON fails closed like env.MCP. */
export const DEFAULT_REASON_POLICY: ReasonPolicy = {
	enabled: false,
	maxCalls: null,
};

/**
 * Read `capabilities.reason` from a frontmatter/pinned value.
 *
 * Accepts `true` (enabled, runtime default budget) or a mapping. Anything else
 * — absent, `false`, a malformed scalar — is disabled, because the safe reading
 * of an unparseable reasoning grant is "no grant".
 */
export function readReasonPolicy(value: unknown): ReasonPolicy {
	if (value === true) return { enabled: true, maxCalls: null };
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return { ...DEFAULT_REASON_POLICY };
	}
	const record = value as Record<string, unknown>;
	if (record.enabled === false) return { ...DEFAULT_REASON_POLICY };
	const declared = record.maxCalls;
	return {
		enabled: true,
		maxCalls:
			typeof declared === "number" && Number.isFinite(declared) && declared >= 0
				? Math.floor(declared)
				: null,
	};
}

export const EMPTY_MANIFEST: CapabilityManifest = {
	mcp: {},
	network: false,
	rationale: { mode: "important" },
	expectedAnnotations: { destructive: false, readOnly: false },
	grounding: { ...DEFAULT_GROUNDING_POLICY },
	schedule: null,
	reliability: null,
	reason: { ...DEFAULT_REASON_POLICY },
};

export interface ManifestIssue {
	code: string;
	message: string;
	path: string;
}

export function validateWorkflowReliabilityPolicy(raw: unknown): {
	policy: WorkflowReliabilityPolicy | null;
	issues: ManifestIssue[];
} {
	const issues: ManifestIssue[] = [];
	if (raw === undefined || raw === null) return { policy: null, issues };
	if (!isRecord(raw)) {
		return {
			policy: null,
			issues: [
				{
					code: "SKILL_RELIABILITY_INVALID",
					message:
						"capabilities.reliability must be a mapping with `parameter` and `expectedTerminalStatuses`",
					path: "capabilities.reliability",
				},
			],
		};
	}
	for (const key of Object.keys(raw)) {
		if (key !== "parameter" && key !== "expectedTerminalStatuses") {
			issues.push({
				code: "SKILL_RELIABILITY_INVALID",
				message: `capabilities.reliability.${key} is not a known reliability option`,
				path: `capabilities.reliability.${key}`,
			});
		}
	}
	const parameter = raw.parameter;
	if (typeof parameter !== "string" || !parameter.trim()) {
		issues.push({
			code: "SKILL_RELIABILITY_INVALID",
			message:
				"capabilities.reliability.parameter must be a non-empty run parameter name",
			path: "capabilities.reliability.parameter",
		});
	}
	const expected = raw.expectedTerminalStatuses;
	const expectedTerminalStatuses: Record<
		string,
		ExpectedWorkflowTerminalStatus
	> = {};
	if (!isRecord(expected) || Object.keys(expected).length === 0) {
		issues.push({
			code: "SKILL_RELIABILITY_INVALID",
			message:
				"capabilities.reliability.expectedTerminalStatuses must be a non-empty mapping",
			path: "capabilities.reliability.expectedTerminalStatuses",
		});
	} else {
		for (const [selector, status] of Object.entries(expected)) {
			if (!selector.trim()) {
				issues.push({
					code: "SKILL_RELIABILITY_INVALID",
					message: "Reliability outcome selectors must be non-empty",
					path: "capabilities.reliability.expectedTerminalStatuses",
				});
				continue;
			}
			if (
				status !== "completed" &&
				status !== "failed" &&
				status !== "canceled"
			) {
				issues.push({
					code: "SKILL_RELIABILITY_INVALID",
					message: `Expected terminal status for ${JSON.stringify(selector)} must be "completed", "failed", or "canceled"`,
					path: `capabilities.reliability.expectedTerminalStatuses.${selector}`,
				});
				continue;
			}
			Object.defineProperty(expectedTerminalStatuses, selector, {
				value: status,
				enumerable: true,
				writable: true,
				configurable: true,
			});
		}
	}
	return {
		policy:
			issues.length === 0 && typeof parameter === "string"
				? {
						parameter: parameter.trim(),
						expectedTerminalStatuses,
					}
				: null,
		issues,
	};
}

function readPinnedSchedule(value: unknown): SkillSchedulePolicy | null {
	if (value === null || value === undefined) return null;
	if (
		!isRecord(value) ||
		typeof value.cron !== "string" ||
		!isRecord(value.params) ||
		typeof value.enabled !== "boolean"
	) {
		return null;
	}
	return {
		cron: value.cron,
		params: value.params,
		enabled: value.enabled,
		executionKind:
			value.executionKind === "inference" ? "inference" : "deterministic",
		...(value.followInstructions === true ? { followInstructions: true } : {}),
	};
}

/**
 * Validate a run-pinned capability snapshot without applying today's parser
 * defaults. This snapshot is the execution authority across hibernation and
 * deploys; reparsing SKILL.md is only an integrity/drift signal.
 */
export function readPinnedCapabilityManifest(
	value: unknown,
): CapabilityManifest | null {
	if (!isRecord(value) || !isRecord(value.mcp)) return null;
	const mcp: Record<string, string[]> = {};
	for (const [namespace, methods] of Object.entries(value.mcp)) {
		if (
			!namespace ||
			!Array.isArray(methods) ||
			methods.some((method) => typeof method !== "string" || !method)
		) {
			return null;
		}
		mcp[namespace] = [...methods];
	}
	if (typeof value.network !== "boolean") return null;
	if (!isRecord(value.rationale)) return null;
	const mode = value.rationale.mode;
	if (mode !== "off" && mode !== "important" && mode !== "all") return null;
	if (!isRecord(value.expectedAnnotations)) return null;
	const destructive = value.expectedAnnotations.destructive;
	const readOnly = value.expectedAnnotations.readOnly;
	if (
		(destructive !== undefined && typeof destructive !== "boolean") ||
		(readOnly !== undefined && typeof readOnly !== "boolean")
	) {
		return null;
	}
	const schedule = readPinnedSchedule(value.schedule);
	if (value.schedule !== undefined && value.schedule !== null && !schedule) {
		return null;
	}
	const reliability = validateWorkflowReliabilityPolicy(value.reliability);
	if (reliability.issues.length > 0) return null;
	// `grounding` post-dates the first pinned snapshots. A run admitted before
	// the policy existed is valid and simply has no grounding requirement — only
	// a snapshot that carries a MALFORMED policy is rejected, because that one
	// would silently execute under a weaker standard of proof than it declared.
	if (value.grounding !== undefined) {
		const grounding = validateGroundingPolicy(value.grounding);
		if (grounding.issues.length > 0) return null;
		return {
			mcp,
			network: value.network,
			rationale: { mode },
			expectedAnnotations: {
				...(typeof destructive === "boolean" ? { destructive } : {}),
				...(typeof readOnly === "boolean" ? { readOnly } : {}),
			},
			grounding: grounding.policy,
			schedule,
			reliability: reliability.policy,
			// Pre-dates the pinned snapshots that carry it; absent means no grant.
			reason: readReasonPolicy(value.reason),
		};
	}
	return {
		mcp,
		network: value.network,
		rationale: { mode },
		expectedAnnotations: {
			...(typeof destructive === "boolean" ? { destructive } : {}),
			...(typeof readOnly === "boolean" ? { readOnly } : {}),
		},
		grounding: { ...DEFAULT_GROUNDING_POLICY },
		schedule,
		reliability: reliability.policy,
		reason: readReasonPolicy(value.reason),
	};
}

function cloneEmptyManifest(): CapabilityManifest {
	return {
		mcp: {},
		network: EMPTY_MANIFEST.network,
		rationale: { ...EMPTY_MANIFEST.rationale },
		expectedAnnotations: { ...EMPTY_MANIFEST.expectedAnnotations },
		grounding: { ...EMPTY_MANIFEST.grounding },
		schedule: null,
		reliability: null,
		reason: { ...EMPTY_MANIFEST.reason },
	};
}

export function parseCapabilityManifest(source: string): CapabilityManifest {
	const caps = parseSkillFrontmatter(source)?.capabilities;
	if (!caps || typeof caps !== "object") return cloneEmptyManifest();

	const schedule = readSkillSchedulePolicy(source);
	if (schedule?.followInstructions) {
		return {
			...cloneEmptyManifest(),
			schedule,
			reason: { enabled: true, maxCalls: 1 },
		};
	}
	const capsObj = caps as Record<string, unknown>;
	const mcpRaw = capsObj.mcp;
	const mcp: Record<string, string[]> = {};
	if (mcpRaw && typeof mcpRaw === "object" && !Array.isArray(mcpRaw)) {
		for (const [namespace, methods] of Object.entries(
			mcpRaw as Record<string, unknown>,
		)) {
			if (Array.isArray(methods)) {
				mcp[namespace] = methods.filter(
					(method): method is string => typeof method === "string",
				);
			}
		}
	}

	const network = capsObj.network === true;

	let rationaleMode: RationaleMode = "important";
	const rationaleRaw = capsObj.rationale;
	if (rationaleRaw && typeof rationaleRaw === "object") {
		const mode = (rationaleRaw as Record<string, unknown>).mode;
		if (mode === "off" || mode === "important" || mode === "all") {
			rationaleMode = mode;
		} else if (mode === false) {
			rationaleMode = "off";
		} else if (typeof mode === "string") {
			const normalized = mode.toLowerCase();
			if (
				normalized === "off" ||
				normalized === "important" ||
				normalized === "all"
			) {
				rationaleMode = normalized;
			}
		}
	}

	const expectedAnnotations: ExpectedAnnotations = {
		destructive: false,
		readOnly: false,
	};
	const expectedRaw = capsObj.expectedAnnotations;
	if (expectedRaw && typeof expectedRaw === "object") {
		const e = expectedRaw as Record<string, unknown>;
		if (typeof e.destructive === "boolean") {
			expectedAnnotations.destructive = e.destructive;
		}
		if (typeof e.readOnly === "boolean") {
			expectedAnnotations.readOnly = e.readOnly;
		}
	}

	return {
		mcp,
		network,
		rationale: { mode: rationaleMode },
		expectedAnnotations,
		grounding: validateGroundingPolicy(capsObj.grounding).policy,
		schedule,
		reliability: validateWorkflowReliabilityPolicy(capsObj.reliability).policy,
		reason: readReasonPolicy(capsObj.reason),
	};
}

export function isMethodAllowed(
	manifest: CapabilityManifest,
	namespace: string,
	method: string,
): boolean {
	const allowed = manifest.mcp[namespace];
	if (!allowed) return false;
	if (allowed.includes(method)) return true;
	const head = method.split(".")[0];
	return head ? allowed.includes(head) : false;
}

/**
 * Whether a new version of a skill can do more than the version before it:
 * call another tool, reach the network, or change things it only read.
 */
export function needsMoreAccess(before: string, after: string): boolean {
	const had = parseCapabilityManifest(before);
	const wants = parseCapabilityManifest(after);
	return (
		(wants.network && !had.network) ||
		(wants.expectedAnnotations.destructive &&
			!had.expectedAnnotations.destructive) ||
		Object.entries(wants.mcp).some(([namespace, tools]) =>
			tools.some((tool) => !isMethodAllowed(had, namespace, tool)),
		)
	);
}
