import { isRecord } from "@tedix/api-contract/utils/is-record";
import * as z from "zod";
import { normalizeCodeResult } from "./code-result";
import { OUTPUT_READ_RESPONSE_BYTES } from "./home-client-native-scope";
import { parseServerResponse } from "./server-response";
import type { NativeToolContext, WorkContext } from "./work";
import {
	assignmentIdentityError,
	type BoardError,
	type BoardResult,
	cachedAttemptId,
	workMutationRefusal,
} from "./work-identity";
import {
	invalidateNativeResolution,
	nativeBootstrap,
	nativeCommands,
	nativeOptions,
	recordNativeTool,
	resolveNativeTool,
} from "./work-native-catalog";
import {
	CLI_PROJECTION_SCHEMAS,
	WORK_NATIVE_ENDPOINTS,
} from "./work-native-endpoints";
import {
	boardErrorFromException,
	boardErrorFromValue,
	isNativeSchemaError,
} from "./work-native-errors";
import {
	boundedWorkWrite,
	isWorkRead,
	WorkWriteClientBug,
	workWriteLengthBug,
	workWriteSchemas,
} from "./work-write";

/** Refuse an input the live tool schema rejects, naming each field. */
function validateNativeInput(
	callable: string,
	schema: z.ZodType,
	input: Record<string, unknown>,
): void {
	const result = schema.safeParse(input);
	if (result.success) return;
	let contractDiffers = false;
	const problems = result.error.issues.map((issue) => {
		const path = issue.path.join(".");
		if (issue.code === "unrecognized_keys") {
			contractDiffers = true;
			const fields = issue.keys.map((key) => (path ? `${path}.${key}` : key));
			return `the server does not accept ${fields.join(", ")}`;
		}
		const sent = issue.path.reduce<unknown>(
			(value, key) =>
				typeof value === "object" && value !== null
					? (value as Record<PropertyKey, unknown>)[key]
					: undefined,
			input,
		);
		if (issue.code === "invalid_type" && path && sent === undefined) {
			contractDiffers = true;
			return `the server requires ${path}`;
		}
		return `${path || "input"}: ${issue.message}`;
	});
	throw new Error(
		`Native Work schema validation failed for ${callable}: ${problems.join("; ")}${contractDiffers ? ". The server's tool may be newer than this CLI; run `tedix update` and retry." : ""}`,
	);
}

/** Resolve an exact configured callable; the catalog's native name is the wire identity. */
export async function boardCall(
	ctx: NativeToolContext,
	callable: string,
	args: Record<string, unknown>,
	destructiveApprovalReason?: string,
	sendDeadline?: () => number,
): Promise<BoardResult> {
	const input = JSON.parse(JSON.stringify(args)) as Record<string, unknown>;
	const expectedEndpoint =
		WORK_NATIVE_ENDPOINTS[callable.slice(callable.indexOf(".") + 1)];
	if (
		(expectedEndpoint === "workItems/updateSpecification" ||
			expectedEndpoint === "workItems/create") &&
		["executorReference", "accountableOwnerId", "accountableOwnerType"].some(
			(field) => Object.hasOwn(input, field),
		)
	) {
		const error = assignmentIdentityError(ctx.authSource, ctx.work?.session);
		if (error) return { value: undefined, error };
	}
	let isWrite = false;
	const reportError = (error: BoardError) =>
		isWrite && callable.startsWith("work.")
			? workMutationRefusal(error, ctx.authSource, ctx.work?.session)
			: error;
	let cached = false;
	// A saved tool description can be older than the server. Drop it, and repeat
	// a read once with the current one; a write is never sent twice.
	const refusedShape = (error: unknown) => {
		if (!isNativeSchemaError(error)) return;
		invalidateNativeResolution(ctx, callable);
		if (cached && expectedEndpoint && isWorkRead(expectedEndpoint))
			return boardCall(
				ctx,
				callable,
				args,
				destructiveApprovalReason,
				sendDeadline,
			);
	};
	const state = nativeCommands.get(ctx)!;
	state.callDeadlineAt = Math.min(
		state.deadlineAt,
		Date.now() + ctx.client.getTimeoutMs(),
	);
	try {
		if (!expectedEndpoint) throw new Error("Unknown typed Work endpoint");
		const projectionSchema = CLI_PROJECTION_SCHEMAS[expectedEndpoint];
		const schemas = await workWriteSchemas(expectedEndpoint);
		isWrite = schemas.length > 0;
		const projectionInput = projectionSchema?.input.safeParse(input);
		if (
			projectionInput &&
			!projectionInput.success &&
			(!isWrite ||
				projectionInput.error.issues.some(
					(issue) => issue.code !== "too_big" || issue.origin !== "string",
				))
		)
			throw projectionInput.error;
		const { descriptor, parameters, outputSchema, ...resolution } =
			await resolveNativeTool(ctx, callable, expectedEndpoint);
		cached = resolution.cached;
		const inputSchema = z.fromJSONSchema(parameters);
		await boundedWorkWrite(schemas, input, inputSchema, async (fields) => {
			const id = typeof input.id === "string" ? input.id : input.workItemId;
			const attemptId =
				typeof input.attemptId === "string"
					? input.attemptId
					: typeof id === "string" && "attemptStore" in ctx
						? cachedAttemptId(ctx as WorkContext, id)
						: null;
			if (typeof id !== "string" || !attemptId)
				throw new WorkWriteClientBug(
					Object.keys(fields).join(", "),
					"full text needs this session's cached Attempt for evidence",
				);
			const origin = process.env.TEDIX_OS_URL?.trim() || "https://os.tedix.dev";
			const uri = new URL(`/work/items/${id}?attempt=${attemptId}`, origin)
				.href;
			const result = await boardCall(ctx, "work.submit_work_evidence", {
				id,
				attemptId,
				claimKey: "cli_write_overflow",
				kind: "text",
				uri,
				mediaType: "application/json",
				label: "Full CLI Work write text",
				metadata: { endpoint: expectedEndpoint, fields },
			});
			if (result.error)
				throw new WorkWriteClientBug(
					Object.keys(fields).join(", "),
					`could not preserve full text: ${result.error.message}`,
				);
			if (!isRecord(result.value) || typeof result.value.id !== "string")
				throw new WorkWriteClientBug(
					Object.keys(fields).join(", "),
					"evidence submission returned no record ID",
				);
			return `${uri}#evidence-${result.value.id}`;
		});
		validateNativeInput(callable, inputSchema, input);
		if (isWrite) projectionSchema?.input.parse(input);
		recordNativeTool(ctx, callable, descriptor.name);
		const callOptions = {
			...nativeOptions(ctx),
			// Only the resolved tool gets the send budget. Bootstrap, catalog
			// reads and any overflow evidence keep their own command bounds.
			...(sendDeadline && { sendDeadline }),
			...(expectedEndpoint === "osWorkspaces/outputs/get" ||
			expectedEndpoint === "osWorkspaces/outputs/history"
				? {
						responseProfile: "output-read" as const,
						maxResponseBytes: OUTPUT_READ_RESPONSE_BYTES,
					}
				: {}),
		};
		const value = destructiveApprovalReason
			? await ctx.client.callToolWithDestructiveApproval(
					descriptor.name,
					input,
					destructiveApprovalReason,
					callOptions,
				)
			: await ctx.client.callTool(descriptor.name, input, callOptions);
		if (isRecord(value) && value.__tedix_truncated === true)
			return {
				value: undefined,
				error: {
					code: "RESULT_TRUNCATED",
					message: "Native Work response is incomplete; narrow or paginate",
				},
			};
		const error = boardErrorFromValue(value);
		if (error) {
			const lengthBug = workWriteLengthBug(value);
			if (lengthBug) throw lengthBug;
			return (
				(await refusedShape(error)) ?? { value, error: reportError(error) }
			);
		}
		nativeOptions(ctx);
		if (expectedEndpoint === "attention/decideDeckCard") {
			const decision = normalizeCodeResult(value).value;
			// The advertised schema describes successful saves. Let the command
			// report an unsaved decision before validating against that schema.
			if (!isRecord(decision) || decision.saved !== true) return { value };
		}
		parseServerResponse(
			outputSchema,
			value,
			`Native Work schema validation failed: the ${callable} response`,
		);
		// The bundled projection names the fields this CLI reads; a field the
		// server added since this release is ignored instead of refused.
		if (projectionSchema)
			parseServerResponse(
				projectionSchema.output,
				value,
				`The ${callable} response`,
			);
		return { value };
	} catch (caught) {
		const error = workWriteLengthBug(caught) ?? caught;
		return (
			(await refusedShape(error)) ?? {
				value: undefined,
				error: reportError(boardErrorFromException(error)),
			}
		);
	}
}

/** Resolve a configured canonical tool through the same tenant/schema/native checks as Work. */
export async function callConfiguredNativeTool(
	ctx: NativeToolContext,
	callable: string,
	input: Record<string, unknown>,
	options: { withOrganization?: boolean } = {},
): Promise<unknown> {
	nativeCommands.set(ctx, {
		protocolSequence: {},
		deadlineAt: Date.now() + ctx.client.getTimeoutMs(),
	});
	// The gateway answers for one organization; tools that take an
	// organizationId get that ID instead of one the caller guessed.
	const organizationId = options.withOrganization
		? (await nativeBootstrap(ctx)).nativeContext?.organizationId
		: undefined;
	if (options.withOrganization && !organizationId)
		throw new Error("The gateway did not report which organization it serves");
	const result = await boardCall(
		ctx,
		callable,
		organizationId ? { organizationId, ...input } : input,
	);
	if (result.error)
		throw Object.assign(new Error(result.error.message), result.error);
	return result.value;
}
