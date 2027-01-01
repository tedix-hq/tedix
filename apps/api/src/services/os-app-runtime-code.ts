/**
 * The parts of a workspace app call that do not depend on who is calling:
 * loading one revision's stored code and running a method on the app host
 * with a receipt in the app's execution ledger. Members (the osAppRuntime
 * router) and share-link guests (os-share-app-runtime) decide the caller and
 * role first, then both come here.
 */
import { env } from "cloudflare:workers";
import { serviceBindingFetch } from "@tedix/api-client/internal";
import { z } from "zod";
import {
	JsonValueSchema,
	type JsonValue,
} from "@tedix/api-contract/schemas/common";
import {
	AppRuntimeConfigSchema,
	AppRuntimeFilesSchema,
	AppServerStorageListResultSchema,
	type AppRuntimeRole,
} from "@tedix/api-contract/schemas/os-app-runtime";
import { OsAppDraftContentSchema } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import {
	OsGadgetManifestSchema,
	type OsGadgetManifest,
} from "@tedix/api-contract/schemas/os-gadgets";
import {
	APP_CALL_CHANGED_HEADER,
	APP_CALL_READ_ONLY_HEADER,
	appRuntimeCodeDigest,
} from "@tedix/api-contract/utils/app-runtime";
import {
	createOsGadgetExecution,
	settleOsAppCallExecution,
} from "@tedix/db/queries/os-workspaces/executions";
import { getOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import type { DbQueryClient } from "@tedix/db/query-client";
import { getOsCollaborationProposal } from "@tedix/db/queries/os-workspaces/collaboration";
import { createError, ErrorCodes, type ErrorCode } from "../rpc/orpc";
import { notifyAppState } from "@tedix/workspace-feed/output-revision-notice";
import { readOsGadgetCode } from "./gadget-code-archive";

function invalidAppRevision() {
	return createError(
		ErrorCodes.UNPROCESSABLE_CONTENT,
		"App revision data is invalid; republish the app",
	);
}

function parseStoredAppData<T>(schema: z.ZodType<T>, value: unknown): T {
	const parsed = schema.safeParse(value);
	if (!parsed.success) throw invalidAppRevision();
	return parsed.data;
}

function parseStoredAppJson<T>(schema: z.ZodType<T>, json: string): T {
	let value: unknown;
	try {
		value = JSON.parse(json);
	} catch {
		throw invalidAppRevision();
	}
	return parseStoredAppData(schema, value);
}

/**
 * A published revision's manifest without its code. Code rows are written
 * once per revision and never updated, so a signed session's revision id
 * already pins its code; callers that only need grants skip the code read.
 */
export async function loadAppRuntimeManifest(
	db: DbQueryClient,
	scope: { organizationId: string; gadgetId: string },
	revisionId: string,
) {
	const revision = await getOsGadgetRevision(db, {
		organizationId: scope.organizationId,
		revisionId,
	});
	if (!revision || revision.gadgetId !== scope.gadgetId)
		throw createError(ErrorCodes.NOT_FOUND, "App revision unavailable");
	const manifest = parseStoredAppJson(
		OsGadgetManifestSchema,
		revision.manifest,
	);
	if (manifest.entry !== "tedix:runtime/v1")
		throw createError(ErrorCodes.BAD_REQUEST, "App has no server runtime");
	return { revision, manifest, grants: manifest.resourceGrants ?? [] };
}

/** Load the code, grants and settings of one runtime app revision. */
export async function loadAppRuntimeRevision(
	db: DbQueryClient,
	scope: { organizationId: string; gadgetId: string },
	revisionId: string,
) {
	const { revision, manifest } = await loadAppRuntimeManifest(
		db,
		scope,
		revisionId,
	);
	const row = await readOsGadgetCode(db, env.R2_BUCKET, env, {
		organizationId: scope.organizationId,
		revisionId,
	});
	if (!row || row.gadgetId !== scope.gadgetId)
		throw createError(ErrorCodes.NOT_FOUND, "App code unavailable");
	const files = parseStoredAppJson(AppRuntimeFilesSchema, row.files);
	const config = parseStoredAppData(
		AppRuntimeConfigSchema,
		manifest.config ?? { version: 1 },
	);
	return {
		files,
		manifest,
		digest: await appRuntimeCodeDigest(files),
		grants: manifest.resourceGrants ?? [],
		revision: revision.revision,
		config,
		compatibilityDate: config.compatibilityDate,
	};
}

export type AppRuntimeRevision = Awaited<
	ReturnType<typeof loadAppRuntimeRevision>
>;

/** The methods a revision declares as reads. */
export function appReadMethods(
	manifest: Pick<OsGadgetManifest, "operations">,
): string[] {
	return (manifest.operations ?? [])
		.filter((operation) => operation.effect === "read")
		.map((operation) => operation.name);
}

/** Tell the app's open screens that its own state changed. Never fails. */
export function announceAppState(
	db: DbQueryClient,
	app: { organizationId: string; workspaceId: string; gadgetId: string },
): Promise<void> {
	return notifyAppState(
		{
			db,
			rooms: env.APP_DRAFT_ROOM,
			development: env.ENVIRONMENT === "development",
		},
		app,
		{ appId: app.gadgetId },
	);
}

/**
 * Run one method on the app host and record it. The receipt names who called
 * (`createdBy`) and why it was allowed (`policy`), and settles as completed or
 * failed; a failed call is never recorded as a write. The one call that leaves
 * no receipt is a declared read that the host saw do nothing but read the
 * app's own storage: open screens repeat it after every change.
 */
export async function runAppRuntimeCall(
	env: Pick<CloudflareEnv, "TEDI_SERVICE" | "ENVIRONMENT">,
	db: DbQueryClient,
	input: {
		organizationId: string;
		workspaceId: string;
		gadgetId: string;
		revisionId: string;
		/** Files travel only for a draft; the host reads a published revision's code itself. */
		code: Pick<AppRuntimeRevision, "revision" | "grants"> & {
			files?: AppRuntimeRevision["files"];
			config: AppRuntimeRevision["config"];
		};
		role: AppRuntimeRole;
		session: string;
		method: string;
		args: JsonValue[];
		/** A guest-link app can receive bearer input and answers in these arguments. */
		privateArguments?: boolean;
		createdBy: {
			kind: "user" | "tedi" | "external_agent" | "service";
			id: string;
		};
		policy?: Record<string, JsonValue>;
		/** A caller-chosen receipt id; a trigger derives it from the event so a repeat is recognised. */
		executionId?: string;
		/** Claim a scheduled occurrence before calling the app, even on overlapping ticks. */
		recordBeforeCalling?: boolean;
		/** The revision declares the method a read; the host checks that it was one. */
		declaredRead?: boolean;
		/** Receives `Server-Timing` entries for each hop of this call. */
		timing?: string[];
		/** Settles the receipt after the response instead of before it. */
		waitUntil?: (work: Promise<unknown>) => void;
		/** The caller's access check for this call, reused by the app's data reads. */
		callGrant?: string;
	},
): Promise<JsonValue> {
	const executionId = input.executionId ?? crypto.randomUUID();
	const started = Date.now();
	const receiptScope = { organizationId: input.organizationId, executionId };
	// Notice calls can carry a private contacts list and per-person receipts.
	const privateCallData =
		input.code.config.privateCallData === true ||
		input.code.grants.some(({ operations }) =>
			operations.includes("outputs.notice"),
		);
	const declaredRead =
		input.declaredRead === true && !input.recordBeforeCalling;
	let receipt: Promise<void> | undefined;
	const record = () =>
		(receipt ??= createOsGadgetExecution(db, {
			id: executionId,
			organizationId: input.organizationId,
			workspaceId: input.workspaceId,
			gadgetId: input.gadgetId,
			revisionId: input.revisionId,
			revision: input.code.revision,
			status: "running",
			input: JSON.stringify({
				method: input.method,
				...(privateCallData || input.privateArguments
					? {}
					: { args: input.args }),
			}),
			grantedCapabilities: JSON.stringify(["app.call"]),
			policyDecision: JSON.stringify({
				allowed: true,
				reasons: ["app.call"],
				role: input.role,
				resourceGrants: input.code.grants,
				...input.policy,
			}),
			createdByKind: input.createdBy.kind,
			createdById: input.createdBy.id,
			runtimeEnvironment: env.ENVIRONMENT,
		}).then(() => {
			input.timing?.push(`receipt;dur=${Date.now() - started}`);
		}));
	// The receipt is written while the host runs; the call fails if it is not
	// stored. A declared read waits for the host to say whether it needs one.
	if (!declaredRead) void record();
	const announce = async (response: Response) => {
		if (!response.headers.has(APP_CALL_CHANGED_HEADER)) return;
		const announced = announceAppState(db, input);
		if (input.waitUntil) input.waitUntil(announced);
		else await announced;
	};
	const settle = (
		outcome:
			| { status: "completed"; output?: string }
			| { status: "failed"; error: string },
	) =>
		record().then(() =>
			settleOsAppCallExecution(db, { ...receiptScope, ...outcome }),
		);
	let result: JsonValue;
	let failureReason = "Workspace app call failed";
	try {
		if (input.recordBeforeCalling) await record();
		const response = await serviceBindingFetch(env.TEDI_SERVICE)(
			"https://tedi-runtime/__internal/workspace-app/call",
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Service-Binding": "true",
				},
				body: JSON.stringify({
					callId: executionId,
					session: input.session,
					...(input.code.files ? { files: input.code.files } : {}),
					...(input.callGrant ? { callGrant: input.callGrant } : {}),
					...(declaredRead ? { declaredRead } : {}),
					method: input.method,
					args: input.args,
				}),
			},
		);
		await announce(response);
		if (!response.ok) {
			const appError = await readAppCallError(response);
			if (appError) {
				failureReason = appError.message;
				throw createError(appError.code, appError.message);
			}
			throw createError(ErrorCodes.BAD_GATEWAY, "Workspace app call failed");
		}
		const parsed = JsonValueSchema.safeParse(
			await response.json().catch(() => undefined),
		);
		if (!parsed.success) {
			failureReason = "Workspace app host returned an invalid call response";
			throw createError(ErrorCodes.BAD_GATEWAY, failureReason);
		}
		result = parsed.data;
		input.timing?.push(`runtime;dur=${Date.now() - started}`);
		const runtimeTiming = response.headers.get("Server-Timing");
		if (runtimeTiming) input.timing?.push(runtimeTiming);
		if (declaredRead && response.headers.has(APP_CALL_READ_ONLY_HEADER))
			return result;
		await record();
	} catch (error) {
		await settle({
			status: "failed",
			error: privateCallData ? "Workspace app call failed" : failureReason,
		}).catch(() => {});
		throw error;
	}
	const settled = settle({
		status: "completed",
		output: privateCallData ? undefined : JSON.stringify(result),
	});
	if (input.waitUntil) input.waitUntil(settled);
	else await settled;
	return result;
}

/**
 * List records an app's server.js keeps with `ctx.storage.kv`. The session
 * must carry the build role; the app host reads the storage itself and runs
 * none of the app's code.
 */
export async function listAppServerStorage(
	env: Pick<CloudflareEnv, "TEDI_SERVICE">,
	request: { session: string; prefix?: string; after?: string; limit: number },
) {
	return postAppServerStorage(
		env,
		{ operation: "list", ...request },
		AppServerStorageListResultSchema,
	);
}

/** Delete one server.js storage key; false when the app had no such key. */
export async function deleteAppServerStorage(
	env: Pick<CloudflareEnv, "TEDI_SERVICE">,
	request: { session: string; key: string },
) {
	return postAppServerStorage(
		env,
		{ operation: "delete", ...request },
		z.object({ deleted: z.boolean() }),
	);
}

async function postAppServerStorage<T>(
	env: Pick<CloudflareEnv, "TEDI_SERVICE">,
	body: Record<string, unknown>,
	schema: z.ZodType<T>,
): Promise<T> {
	const response = await serviceBindingFetch(env.TEDI_SERVICE)(
		"https://tedi-runtime/__internal/workspace-app/storage",
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Service-Binding": "true",
			},
			body: JSON.stringify(body),
		},
	);
	if (!response.ok) {
		const appError = await readAppCallError(response);
		if (appError) throw createError(appError.code, appError.message);
		throw createError(ErrorCodes.BAD_GATEWAY, "App storage is unavailable");
	}
	const parsed = schema.safeParse(await response.json().catch(() => undefined));
	if (!parsed.success)
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			"Workspace app host returned an invalid storage response",
		);
	return parsed.data;
}

const FORWARDED_APP_ERROR_CODES = new Set<ErrorCode>([
	ErrorCodes.CONFLICT,
	ErrorCodes.UNPROCESSABLE_CONTENT,
	ErrorCodes.BAD_REQUEST,
	ErrorCodes.FORBIDDEN,
	ErrorCodes.NOT_FOUND,
]);

async function readAppCallError(
	response: Response,
): Promise<{ code: ErrorCode; message: string } | null> {
	const contentType = response.headers.get("content-type") ?? "";
	if (!contentType.toLowerCase().includes("application/json")) return null;
	try {
		const body = (await response.json()) as {
			error?: { code?: unknown; message?: unknown };
		};
		const code = body?.error?.code;
		const message = body?.error?.message;
		if (
			typeof code === "string" &&
			FORWARDED_APP_ERROR_CODES.has(code as ErrorCode) &&
			typeof message === "string" &&
			message.trim().length > 0
		)
			return { code: code as ErrorCode, message: message.trim().slice(0, 500) };
	} catch {
		return null;
	}
	return null;
}

/** A closed or changed proposal never falls back to the deployed revision. */
export async function loadAppRuntimeDraft(
	db: DbQueryClient,
	scope: { organizationId: string; workspaceId: string; gadgetId: string },
	proposalId: string,
) {
	const proposal = await getOsCollaborationProposal(db, {
		organizationId: scope.organizationId,
		proposalId,
	});
	if (
		!proposal ||
		proposal.workspaceId !== scope.workspaceId ||
		proposal.documentType !== "gadget" ||
		proposal.documentId !== scope.gadgetId ||
		!["open", "accepted"].includes(proposal.status)
	)
		throw createError(ErrorCodes.NOT_FOUND, "App draft unavailable");
	const draft = parseStoredAppJson(OsAppDraftContentSchema, proposal.content);
	const config = parseStoredAppData(
		AppRuntimeConfigSchema,
		draft.manifest.config ?? { version: 1 },
	);
	return {
		files: draft.files,
		manifest: draft.manifest,
		sequence: proposal.sequence,
		digest: await appRuntimeCodeDigest(draft.files),
		grants: draft.manifest.resourceGrants ?? [],
		revision: proposal.baseRevision,
		config,
		compatibilityDate: config.compatibilityDate,
		revisionId: proposal.baseRevisionId,
	};
}
