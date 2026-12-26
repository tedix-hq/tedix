import { isRecord } from "@tedix/api-contract/utils/is-record";
import { agentTraits } from "./agent-traits";
import { parseObjectArgument } from "./option-values";
import type { WorkContext } from "./work";
import {
	STRUCTURED_FACTORY_VERBS,
	type StructuredFactoryVerb,
} from "./work-factory-verbs";
import { mutationCallable } from "./work-identity";
import { quoteArgument } from "./work-ledger-queries";
import { resolveWorkItemId } from "./work-item-id";
import { boardCall } from "./work-native";
import { fail, ok } from "./work-output";
import { renderWorkItemReadError } from "./work-item-read";
import { renderWorkGet, renderWorkWait } from "./work-query-render";

function structuredFactoryInput(
	ctx: WorkContext,
	verb: string,
	spec: StructuredFactoryVerb,
	callable: string,
	pathId: string,
): Record<string, unknown> {
	const raw = ctx.work.input?.trim();
	if (!raw) {
		const defaults = spec.defaultInput?.(ctx);
		if (defaults) {
			const withPath =
				spec.pathField && pathId
					? { ...defaults, [spec.pathField]: pathId }
					: defaults;
			return spec.transform?.(withPath, ctx) ?? withPath;
		}
		throw new Error(
			`work ${verb} requires --input <json|@path>. ${spec.example ? `Example: ${spec.example}` : `Inspect the input with: tedix code 'async () => await discover.describe("${callable}")'`}`,
		);
	}
	const parsed = parseObjectArgument(raw, "--input");
	const input =
		spec.pathField && pathId ? { ...parsed, [spec.pathField]: pathId } : parsed;
	return spec.transform?.(input, ctx) ?? input;
}

export async function workStructuredFactory(
	ctx: WorkContext,
	verb: string,
	pathId: string,
): Promise<number> {
	const spec = STRUCTURED_FACTORY_VERBS[verb];
	if (!spec) throw new Error(`Unknown structured Work factory verb ${verb}`);
	const callable = `${spec.namespace ?? "work"}.${spec.tool}`;
	if (spec.write) mutationCallable(ctx.work.as?.trim(), callable);
	else if (ctx.work.as?.trim())
		throw new Error(
			`work ${verb} does not expose a tedi-scoped callable; remove --as and use the credential-scoped canonical read`,
		);
	if (ctx.work.executorTedi && verb !== "clusters")
		throw new Error("--executor-tedi is only valid with work clusters");
	let input = structuredFactoryInput(ctx, verb, spec, callable, pathId);
	if (spec.pathField === "id" && pathId)
		input = { ...input, id: await resolveWorkItemId(ctx, pathId) };
	if (verb === "clusters") {
		const embeddedExecutor = isRecord(input.executor)
			? input.executor
			: undefined;
		const embedded =
			typeof embeddedExecutor?.type === "string" &&
			agentTraits(embeddedExecutor.type).executorIdIsTedi &&
			typeof embeddedExecutor.id === "string"
				? embeddedExecutor.id
				: undefined;
		if (ctx.work.executorTedi && embedded && ctx.work.executorTedi !== embedded)
			throw new Error("--executor-tedi conflicts with executor.id in --input");
		const selected = ctx.work.executorTedi ?? embedded;
		if (ctx.authSource?.startsWith("stored-login") && !selected)
			throw new Error(
				"Operator cluster planning requires --executor-tedi <uuid>",
			);
		if (ctx.work.executorTedi)
			input = {
				...input,
				executor: { type: "tedi", id: ctx.work.executorTedi },
			};
	}
	const call = await boardCall(ctx, callable, input);
	if (call.error) {
		const message = `Could not run work ${verb}: ${call.error.message}`;
		if (verb === "get")
			return renderWorkItemReadError(
				ctx,
				input.id,
				call.error,
				message,
				(value) => renderWorkGet(ctx, value),
			);
		return fail(ctx, call.error, message);
	}
	return ok(ctx, call.value, () => {
		if (verb === "get") return renderWorkGet(ctx, call.value);
		if (verb === "wait") return renderWorkWait(ctx, input, call.value);
		console.log(JSON.stringify(call.value, null, 2));
		if (
			verb === "recovery" &&
			isRecord(call.value) &&
			call.value.hasMore === true &&
			call.value.nextCursor
		) {
			const cursor = call.value.nextCursor;
			const project = input.projectId ? ` --project ${input.projectId}` : "";
			const next = ctx.work.input?.trim()
				? ` --input ${quoteArgument(JSON.stringify({ ...input, cursor }))}`
				: `${project} --limit ${input.limit} --cursor ${quoteArgument(JSON.stringify(cursor))}`;
			console.log(`More: tedix work recovery${next}`);
		}
	});
}
