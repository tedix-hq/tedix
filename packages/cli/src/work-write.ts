import { isRecord } from "@tedix/api-contract/utils/is-record";
import * as z from "zod";

const contracts = {
	skills: async () =>
		(await import("@tedix/api-contract/contracts/cognitive-skills"))
			.skillsContract,
	workItems: async () =>
		(await import("@tedix/api-contract/contracts/work-items"))
			.workItemsContract,
	workInteractions: async () =>
		(await import("@tedix/api-contract/contracts/work-interactions"))
			.workInteractionsContract,
	workApprovals: async () =>
		(await import("@tedix/api-contract/contracts/work-approvals"))
			.workApprovalsContract,
	workAgentSessions: async () =>
		(await import("@tedix/api-contract/contracts/work-agent-sessions"))
			.workAgentSessionsContract,
	dispatcherHealth: async () =>
		(await import("@tedix/api-contract/contracts/dispatcher-health"))
			.dispatcherHealthContract,
	decisionGraph: async () =>
		(await import("@tedix/api-contract/contracts/decision-graph"))
			.decisionGraphContract,
	attention: async () =>
		(await import("@tedix/api-contract/contracts/attention")).attentionContract,
	agentTurnTriage: async () =>
		(await import("@tedix/api-contract/contracts/agent-turn-triage"))
			.agentTurnTriageContract,
	machines: async () =>
		(await import("@tedix/api-contract/contracts/machines")).machinesContract,
	capabilities: async () =>
		(await import("@tedix/api-contract/contracts/capabilities"))
			.capabilitiesContract,
	memoryGraph: async () => {
		const { memoryGraphContract } =
			await import("@tedix/api-contract/contracts/memory-graph");
		return {
			listDomains: memoryGraphContract.listDomains,
			healthFindings: memoryGraphContract.healthFindings,
			"graph/similarDecisions": memoryGraphContract.graph.similarDecisions,
		};
	},
	workFleet: async () =>
		(await import("@tedix/api-contract/contracts/work-fleet"))
			.workFleetContract,
	workScheduler: async () =>
		(await import("@tedix/api-contract/contracts/work-scheduler"))
			.workSchedulerContract,
	providerEvents: async () =>
		(await import("@tedix/api-contract/contracts/provider-events"))
			.providerEventsContract,
	members: async () =>
		(await import("@tedix/api-contract/contracts/members")).membersContract,
	projects: async () => {
		const { projectsContract } =
			await import("@tedix/api-contract/contracts/projects");
		return { getPortfolio: projectsContract.getPortfolio };
	},
	rules: async () =>
		(await import("@tedix/api-contract/contracts/rules")).rulesContract,
	roleTemplates: async () =>
		(await import("@tedix/api-contract/contracts/role-templates"))
			.roleTemplatesContract,
	osWorkspaces: async () => {
		const { osWorkspacesContract } =
			await import("@tedix/api-contract/contracts/os-workspaces");
		return {
			"outputs/get": osWorkspacesContract.outputs.get,
			"outputs/history": osWorkspacesContract.outputs.history,
		};
	},
};

export class WorkWriteClientBug extends Error {
	readonly code = "WORK_WRITE_CLIENT_BUG";
	constructor(
		readonly field: string,
		detail: string,
	) {
		super(`CLI Work write client bug at ${field}: ${detail}`);
	}
}

/**
 * An endpoint whose name says it only reads. It has no text to bound, and
 * loading its contract to find that out takes longer than anything else a
 * small command does on this computer.
 */
export function isWorkRead(endpoint: string): boolean {
	return /^[^/]+\/(get|list)/.test(endpoint);
}

export async function workWriteSchemas(endpoint: string): Promise<z.ZodType[]> {
	const [namespace, ...path] = endpoint.split("/");
	const method = path.join("/");
	if (isWorkRead(endpoint)) return [];
	const contract =
		namespace && Object.hasOwn(contracts, namespace)
			? await contracts[namespace as keyof typeof contracts]()
			: undefined;
	const procedure =
		contract && Object.entries(contract).find(([key]) => key === method)?.[1];
	if (!procedure)
		throw new WorkWriteClientBug(endpoint, "missing api-contract procedure");
	if (procedure["~orpc"].meta["~openapi"]?.method === "GET") return [];
	return procedure["~orpc"].inputSchemas.filter(
		(schema: unknown): schema is z.ZodType => schema instanceof z.ZodType,
	);
}

function stringLimits(
	issues: readonly z.core.$ZodIssue[],
): z.core.$ZodIssueTooBig[] {
	return issues.flatMap((issue) => {
		if (issue.code === "too_big" && issue.origin === "string") return [issue];
		if (issue.code === "invalid_union") {
			// Only use a branch whose shape matches; another union variant can
			// impose a different limit on the same field.
			const branch = issue.errors.find((errors) =>
				errors.every(
					(error) => error.code === "too_big" && error.origin === "string",
				),
			);
			return branch ? stringLimits(branch) : [];
		}
		return [];
	});
}

function cut(text: string, maximum: number, link = ""): string {
	let kept = maximum;
	let marker: string;
	do {
		marker = `... (cut, ${text.length - kept} chars)${link}`;
		const next = Math.max(0, maximum - marker.length);
		if (next === kept) break;
		kept = next;
	} while (true);
	if (marker.length > maximum)
		throw new WorkWriteClientBug(
			"text",
			"schema limit cannot fit the cut marker",
		);
	// Avoid splitting a UTF-16 surrogate pair at the cut.
	if (kept > 0 && /[\uD800-\uDBFF]/.test(text[kept - 1]!))
		return cut(text, maximum - 1, link);
	return text.slice(0, kept) + marker;
}

/** Bound the serialized wire input, preserving originals before any mutation. */
export async function boundedWorkWrite(
	schemas: readonly z.ZodType[],
	input: Record<string, unknown>,
	liveSchema: z.ZodType,
	preserve: (fields: Record<string, string>) => Promise<string>,
): Promise<void> {
	if (!schemas.length) return;
	const originals = new Map<
		string,
		{
			parent: Record<PropertyKey, unknown>;
			key: PropertyKey;
			text: string;
			maximum: number;
		}
	>();
	for (const schema of [...schemas, liveSchema]) {
		const parsed = schema.safeParse(input);
		if (parsed.success) continue;
		const limits = stringLimits(parsed.error.issues);
		if (!limits.length) continue;
		// A cut must not bypass refinements such as the card-secret refusal.
		const refusals = parsed.error.issues.filter(
			(issue) => issue.code === "custom",
		);
		if (refusals.length) throw new z.ZodError(refusals);
		for (const issue of limits) {
			let parent: unknown = input;
			for (const key of issue.path.slice(0, -1))
				parent =
					isRecord(parent) || Array.isArray(parent)
						? (parent as Record<PropertyKey, unknown>)[key]
						: undefined;
			const key = issue.path.at(-1);
			if (parent === null || typeof parent !== "object" || key === undefined)
				continue;
			const record = parent as Record<PropertyKey, unknown>;
			if (typeof record[key] !== "string") continue;
			const path = issue.path.join(".");
			const previous = originals.get(path);
			const maximum =
				Number(issue.maximum) - (issue.inclusive === false ? 1 : 0);
			const original = previous ?? {
				parent: record,
				key,
				text: record[key],
				maximum,
			};
			original.maximum = Math.min(original.maximum, maximum);
			originals.set(path, original);
			record[key] = cut(original.text, original.maximum);
		}
	}
	const fullText = Object.fromEntries(
		[...originals]
			.filter(([path]) => /(^|\.)(body|summary|note|report|text)$/.test(path))
			.map(([path, value]) => [path, value.text]),
	);
	if (Object.keys(fullText).length) {
		const uri = await preserve(fullText);
		for (const [path, value] of originals) {
			if (path in fullText)
				value.parent[value.key] = cut(
					value.text,
					value.maximum,
					`\nFull text: ${uri}`,
				);
		}
	}
}

/** Handle both thrown oRPC errors and gateway envelopes containing JSON text. */
export function workWriteLengthBug(
	value: unknown,
): WorkWriteClientBug | undefined {
	if (value instanceof WorkWriteClientBug) return value;
	if (value instanceof Error)
		return workWriteLengthBug({ ...value, message: value.message });
	if (typeof value === "string") {
		try {
			return workWriteLengthBug(JSON.parse(value));
		} catch {
			const start = value.indexOf("[");
			const end = value.lastIndexOf("]");
			if (start < 0 || end < start) return undefined;
			try {
				return workWriteLengthBug(JSON.parse(value.slice(start, end + 1)));
			} catch {
				return undefined;
			}
		}
	}
	if (Array.isArray(value)) {
		for (const entry of value) {
			const bug = workWriteLengthBug(entry);
			if (bug) return bug;
		}
	} else if (isRecord(value)) {
		if (
			value.code === "too_big" &&
			(value.origin === "string" || value.type === "string")
		)
			return new WorkWriteClientBug(
				Array.isArray(value.path) ? value.path.join(".") : "input",
				"API refused a field length after bounding",
			);
		for (const entry of Object.values(value)) {
			const bug = workWriteLengthBug(entry);
			if (bug) return bug;
		}
	}
	return undefined;
}
