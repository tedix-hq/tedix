import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import type { ToolExecutionContext } from "./handler-types";
import { readToolConfigExtension } from "./tool-config-extensions";
import { collectReturnedOpaqueValues } from "./utils/secret-egress-returned-values";

const MAX_REFERENCE_OPERATIONS = 32;

type ReferenceContext = Pick<
	ToolExecutionContext<ToolConfig>,
	"app" | "config"
> &
	Partial<Pick<ToolExecutionContext<ToolConfig>, "env" | "callerIdentity">>;

async function referenceScope(ctx: ReferenceContext): Promise<string | null> {
	const caller = ctx.callerIdentity;
	if (
		!ctx.env?.AGGREGATE_CACHE ||
		!ctx.app.organizationId ||
		!caller?.skillRunId ||
		!caller.workflowCallId ||
		caller.workflowExecutionEpoch === undefined
	)
		return null;
	// These identities come from the authenticated service-binding rewrite,
	// never arguments or request metadata. Calls in another run or namespace
	// cannot borrow an exemption, even when they know the reference itself.
	return sha256Hex(
		JSON.stringify([
			ctx.app.organizationId,
			caller.tediId,
			caller.skillRunId,
			caller.workflowExecutionEpoch,
			ctx.app.id,
			readToolConfigExtension(ctx.config, "_aggregateNamespace") ?? null,
		]),
	);
}

async function referenceKey(scope: string, value: string): Promise<string> {
	return `workflow-returned-references/v1/${scope}/${await sha256Hex(value)}`;
}

function referenceCandidates(value: unknown): string[] {
	const candidates = new Set<string>();
	collectReturnedOpaqueValues(value, candidates);
	// Values outside the storage budget do not get an exemption from scanning.
	return [...candidates].slice(0, MAX_REFERENCE_OPERATIONS);
}

export async function readWorkflowReturnedReferences(
	input: unknown,
	ctx: ReferenceContext,
): Promise<ReadonlySet<string> | undefined> {
	const scope = await referenceScope(ctx);
	if (!scope) return undefined;
	const candidates = referenceCandidates(input);
	if (!candidates.length) return undefined;
	const returned = new Set<string>();
	await Promise.all(
		candidates.map(async (value) => {
			try {
				const key = await referenceKey(scope, value);
				if (await ctx.env!.AGGREGATE_CACHE.head(key)) returned.add(value);
			} catch {
				// An unavailable provenance record must never weaken the scan.
			}
		}),
	);
	return returned;
}

export async function recordWorkflowReturnedReferences(
	result: unknown,
	ctx: ReferenceContext,
): Promise<void> {
	const scope = await referenceScope(ctx);
	if (!scope) return;
	const returned = referenceCandidates(result);
	// Independent immutable markers preserve concurrent tool results. Only
	// hashes are stored; provider-shaped secrets are excluded by the collector.
	let failed = 0;
	for (const value of returned) {
		const key = await referenceKey(scope, value);
		try {
			await ctx.env!.AGGREGATE_CACHE.put(key, "1");
		} catch {
			// Keep the successful tool response. A missing marker grants no exemption.
			failed++;
		}
	}
	if (failed > 0) {
		console.warn("workflow_returned_reference_writes_failed", {
			failed,
			candidates: returned.length,
		});
	}
}
