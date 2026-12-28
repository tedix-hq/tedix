import {
	APP_SOURCE_VALIDATION_VERSION,
	APP_SOURCE_VALIDATION_VERSION_HEADER,
	AppRuntimeFilesSchema,
	AppServerStorageKeySchema,
} from "@tedix/api-contract/schemas/os-app-runtime";
import {
	APP_CALL_CHANGED_HEADER,
	APP_CALL_READ_ONLY_HEADER,
} from "@tedix/api-contract/utils/app-runtime";
import { loadAppRuntimeWorker } from "@tedix/api-contract/utils/app-runtime-loader";
import {
	AppSourceValidationError,
	validateAppModuleSyntax,
} from "@tedix/api-contract/utils/app-source-validation";
import { withDynamicWorkerLoaderDiagnostics } from "@tedix/tedi-codemode-core/model-authored-code-loader";
import { z } from "zod";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import { verifyWorkspaceAppSession } from "@tedix/auth/workspace-app-session";
import type { WorkspaceAppHostDO } from "./workspace-app-host-do";

export const WORKSPACE_APP_CALL_PATH = "/__internal/workspace-app/call";
export const WORKSPACE_APP_REVOKE_PATH = "/__internal/workspace-app/revoke";
export const WORKSPACE_APP_STORAGE_PATH = "/__internal/workspace-app/storage";

type WorkspaceAppRouteEnv = {
	SECRETS_MASTER_KEY: string;
	WORKSPACE_APP_HOST?: DurableObjectNamespace<WorkspaceAppHostDO>;
};

const RevokeSchema = z
	.object({
		organizationId: z.string().min(1).max(200),
		workspaceId: z.uuid(),
		principalIds: z.array(z.string().min(1).max(200)).max(500),
		at: z.number().int().positive(),
	})
	.strict();

/** Cut the named principals' live app sessions and restart the workspace's apps. */
export async function handleWorkspaceAppRevoke(
	request: Request,
	env: WorkspaceAppRouteEnv,
) {
	if (!isServiceBinding(request.headers))
		return new Response("Forbidden", { status: 403 });
	if (request.method !== "POST")
		return new Response("Method not allowed", { status: 405 });
	if (!env.WORKSPACE_APP_HOST)
		return new Response("App runtime unavailable", { status: 503 });
	const parsed = RevokeSchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success)
		return new Response("Invalid revocation", { status: 400 });
	const host = durableObjectStubByName(
		env.WORKSPACE_APP_HOST,
		env,
		`${parsed.data.organizationId}:${parsed.data.workspaceId}`,
	);
	return Response.json(await host.revokeSessions(parsed.data));
}

export async function handleWorkspaceAppCall(
	request: Request,
	env: WorkspaceAppRouteEnv,
) {
	if (!isServiceBinding(request.headers))
		return new Response("Forbidden", { status: 403 });
	if (request.method !== "POST")
		return new Response("Method not allowed", { status: 405 });
	if (!env.WORKSPACE_APP_HOST)
		return new Response("App runtime unavailable", { status: 503 });
	if (!env.SECRETS_MASTER_KEY)
		return new Response("App session signing unavailable", { status: 503 });
	let input: Parameters<WorkspaceAppHostDO["call"]>[0];
	try {
		input = await request.json();
	} catch {
		return new Response("Invalid app call", { status: 400 });
	}
	let session;
	try {
		session = await verifyWorkspaceAppSession(
			env.SECRETS_MASTER_KEY,
			input.session,
		);
	} catch {
		return new Response("Invalid app session", { status: 403 });
	}
	const host = durableObjectStubByName(
		env.WORKSPACE_APP_HOST,
		env,
		`${session.organizationId}:${session.workspaceId}`,
	);
	const started = Date.now();
	try {
		const { value, failed, capabilityMs, changed, readOnly } =
			await host.callTimed(input);
		// The API sends open screens a notice for a change, failed call or not.
		if (failed !== undefined)
			return appCallErrorResponse(new Error(failed), {
				[APP_CALL_CHANGED_HEADER]: "1",
			});
		return Response.json(value, {
			headers: {
				// The API forwards these so a slow app call names its slow hop.
				"Server-Timing": `rt-host;dur=${Date.now() - started}, rt-capability;dur=${capabilityMs}`,
				...(changed ? { [APP_CALL_CHANGED_HEADER]: "1" } : {}),
				...(readOnly ? { [APP_CALL_READ_ONLY_HEADER]: "1" } : {}),
			},
		});
	} catch (error) {
		return appCallErrorResponse(error);
	}
}

/** The app's own failure as a typed answer; anything else is thrown again. */
function appCallErrorResponse(
	error: unknown,
	headers?: Record<string, string>,
): Response {
	const classified = classifyAppCallError(error);
	if (!classified) throw error;
	return Response.json(
		{ error: { code: classified.code, message: classified.message } },
		{ status: classified.status, headers },
	);
}

const session = z.string().min(1).max(16000);
const StorageRequestSchema = z.discriminatedUnion("operation", [
	z
		.object({
			operation: z.literal("list"),
			session,
			prefix: z.string().min(1).max(512).optional(),
			after: AppServerStorageKeySchema.optional(),
			limit: z.number().int().min(1).max(100),
		})
		.strict(),
	z
		.object({
			operation: z.literal("delete"),
			session,
			key: AppServerStorageKeySchema,
		})
		.strict(),
]);

/** List or delete an app's server.js storage for its owner or builder; the API checked the person. */
export async function handleWorkspaceAppStorage(
	request: Request,
	env: WorkspaceAppRouteEnv,
) {
	if (!isServiceBinding(request.headers))
		return new Response("Forbidden", { status: 403 });
	if (request.method !== "POST")
		return new Response("Method not allowed", { status: 405 });
	if (!env.WORKSPACE_APP_HOST)
		return new Response("App runtime unavailable", { status: 503 });
	if (!env.SECRETS_MASTER_KEY)
		return new Response("App session signing unavailable", { status: 503 });
	const parsed = StorageRequestSchema.safeParse(
		await request.json().catch(() => null),
	);
	if (!parsed.success)
		return new Response("Invalid storage request", { status: 400 });
	let verified;
	try {
		verified = await verifyWorkspaceAppSession(
			env.SECRETS_MASTER_KEY,
			parsed.data.session,
		);
	} catch {
		return new Response("Invalid app session", { status: 403 });
	}
	const host = durableObjectStubByName(
		env.WORKSPACE_APP_HOST,
		env,
		`${verified.organizationId}:${verified.workspaceId}`,
	);
	try {
		return Response.json(await host.storage(parsed.data));
	} catch (error) {
		return appCallErrorResponse(error);
	}
}

type AppCallErrorCode =
	| "CONFLICT"
	| "FORBIDDEN"
	| "NOT_FOUND"
	| "BAD_REQUEST"
	| "UNPROCESSABLE_CONTENT";

const MAX_APP_ERROR_MESSAGE = 500;
const HOST_INTEGRITY_ERRORS = new Set([
	"Workspace host scope mismatch",
	"App code does not match the signed revision",
]);
const CONFLICT_ERROR_MESSAGES = new Set([
	"row_changed",
	"App revision changed",
	"App draft closed",
	"Output revision changed",
]);
const FORBIDDEN_ERROR_MESSAGES = new Set([
	"App interaction requires use access",
	"App access changed",
	"App capability denied",
]);

function classifyAppCallError(
	error: unknown,
): { status: number; code: AppCallErrorCode; message: string } | null {
	const raw = error instanceof Error ? error.message : String(error);
	const message = raw
		// oxlint-disable-next-line no-control-regex
		.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
		.trim()
		.slice(0, MAX_APP_ERROR_MESSAGE);
	if (!message || HOST_INTEGRITY_ERRORS.has(message)) return null;
	if (message.startsWith("CONFLICT:") || CONFLICT_ERROR_MESSAGES.has(message))
		return { status: 409, code: "CONFLICT", message };
	if (message.startsWith("FORBIDDEN:") || FORBIDDEN_ERROR_MESSAGES.has(message))
		return { status: 403, code: "FORBIDDEN", message };
	if (message.startsWith("NOT_FOUND:") || message === "Unknown app method")
		return { status: 404, code: "NOT_FOUND", message };
	if (message.startsWith("BAD_REQUEST:"))
		return { status: 400, code: "BAD_REQUEST", message };
	return { status: 422, code: "UNPROCESSABLE_CONTENT", message };
}

export const WORKSPACE_APP_CLOSE_DRAFT_PATH =
	"/__internal/workspace-app/close-draft";
export async function handleWorkspaceAppCloseDraft(
	request: Request,
	env: WorkspaceAppRouteEnv,
) {
	if (!isServiceBinding(request.headers))
		return new Response("Forbidden", { status: 403 });
	if (request.method !== "POST")
		return new Response("Method not allowed", { status: 405 });
	if (!env.WORKSPACE_APP_HOST)
		return new Response("App runtime unavailable", { status: 503 });
	const parsed = z
		.object({
			organizationId: z.string().min(1).max(200),
			workspaceId: z.uuid(),
			gadgetId: z.uuid(),
			proposalId: z.uuid(),
			baseRevisionId: z.uuid(),
			merged: z.boolean(),
		})
		.strict()
		.safeParse(await request.json().catch(() => null));
	if (!parsed.success)
		return new Response("Invalid draft closure", { status: 400 });
	const host = durableObjectStubByName(
		env.WORKSPACE_APP_HOST,
		env,
		`${parsed.data.organizationId}:${parsed.data.workspaceId}`,
	);
	return Response.json(await host.closeDraft(parsed.data));
}

export const WORKSPACE_APP_VALIDATE_PATH = "/__internal/workspace-app/validate";
/** Fresh, capability-free isolate: no app storage, API binding or outbound network. */
export async function handleWorkspaceAppValidate(
	request: Request,
	env: { LOADER: WorkerLoader },
) {
	if (!isServiceBinding(request.headers))
		return new Response("Forbidden", { status: 403 });
	if (request.method !== "POST")
		return new Response("Method not allowed", { status: 405 });
	const parsed = z
		.object({
			files: AppRuntimeFilesSchema,
			compatibilityDate: z
				.string()
				.regex(/^\d{4}-\d{2}-\d{2}$/)
				.optional(),
			syntaxVersion: z.literal(APP_SOURCE_VALIDATION_VERSION).optional(),
		})
		.strict()
		.safeParse(await request.json().catch(() => null));
	if (!parsed.success)
		return new Response("Invalid app source", { status: 400 });
	const { files, compatibilityDate, syntaxVersion } = parsed.data;
	let response: Response;
	try {
		if (syntaxVersion !== undefined) validateAppModuleSyntax(files);
		const worker = loadAppRuntimeWorker(
			withDynamicWorkerLoaderDiagnostics(env.LOADER, {
				surface: "workspace_app_validation",
				reason: "workspace_app_validation",
			}),
			`validate:${crypto.randomUUID()}`,
			files,
			{ compatibilityDate, validation: true },
		);
		response = await worker
			.getEntrypoint()
			.fetch(new Request("https://validate/"));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		response = new Response(
			error instanceof AppSourceValidationError
				? message
				: `server.js:1:1: App dry-load failed: ${message}`,
			{ status: 400 },
		);
	}
	if (syntaxVersion === undefined) return response;
	const headers = new Headers(response.headers);
	headers.set(APP_SOURCE_VALIDATION_VERSION_HEADER, String(syntaxVersion));
	return new Response(response.body, { status: response.status, headers });
}
