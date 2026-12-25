/**
 * A share-link guest using a runtime app without a Tedix account. The guest
 * holds only the share session token minted by `/os-shared/redeem`; every
 * call here resolves that token again, so revocation, expiry and policy
 * narrowing apply at once. The guest's app session is signed like a member's
 * but carries the `share_session` principal, the `use` role and the link id,
 * which the app host checks and cuts on revoke. Every refusal is the same
 * plain 404 as an unknown link: a guest learns nothing about what exists.
 *
 */
import {
	APP_RUNTIME_CLIENT_MODULE,
	APP_RUNTIME_SERVER_MODULE,
	APP_RUNTIME_SERVER_TS_MODULE,
	AppRuntimeArgumentsSchema,
	AppRuntimeConfigSchema,
	AppRuntimeGuestNameSchema,
	AppRuntimeMethodSchema,
} from "@tedix/api-contract/schemas/os-app-runtime";
import {
	mintWorkspaceAppSession,
	verifyWorkspaceAppSession,
} from "@tedix/auth/workspace-app-session";
import type { DbQueryClient } from "@tedix/db/query-client";
import { z } from "zod";
import {
	appReadMethods,
	loadAppRuntimeManifest,
	loadAppRuntimeRevision,
} from "../services/os-app-runtime-code";
import { runInteractiveAppCall } from "../services/os-app-triggers";
import { guestAppStage } from "./os-guest-app-stage";
import { safeExceptionTopology } from "./safe-log-metadata";
import { field, noStoreJson, notFound } from "./os-share-app-http";
import {
	GUEST_ROLE,
	resolveGuestAppScope,
	SHARE_SESSION_PRINCIPAL_KIND,
} from "./os-share-app-scope";
import { guestAppRefusal } from "./os-share-guest-access";

type GuestEnv = Pick<
	CloudflareEnv,
	"TEDI_SERVICE" | "ENVIRONMENT" | "SECRETS_MASTER_KEY"
>;

type GuestAppStage = Parameters<typeof guestAppStage>[1];

/** The guest still sees a plain 404; the log keeps only the error's shape. */
function guestAppFailed(
	operation: "open" | "call",
	stage: GuestAppStage,
	error: unknown,
): Response {
	console.warn({
		event: "os_guest_app_failed",
		operation,
		stage,
		exception: safeExceptionTopology(error),
	});
	return notFound();
}

/**
 * The files the browser builds the app from: every file except the server
 * module and the README. A `client.tsx` entry and the modules it imports
 * (`./data.js`) need the whole set, not `client.js` alone.
 */
function browserFiles(files: Record<string, string>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(files).filter(
			([name]) =>
				name !== APP_RUNTIME_SERVER_MODULE &&
				name !== APP_RUNTIME_SERVER_TS_MODULE &&
				name !== "README.md",
		),
	);
}

/**
 * Open the app for a guest: the client document's source, the settings and
 * grants the client reads from `context`, and a signed app session for
 * server calls. The server module never leaves the API.
 */
export async function handleGuestAppOpen(
	env: GuestEnv,
	db: DbQueryClient,
	body: unknown,
): Promise<Response> {
	const started = Date.now();
	const scope = await guestAppStage("open", "share_session", () =>
		resolveGuestAppScope(db, field(body, "sessionToken"), field(body, "appId")),
	);
	if (!scope) return notFound();
	const guestName = AppRuntimeGuestNameSchema.safeParse(
		field(body, "guestName"),
	);
	if (field(body, "guestName") !== undefined && !guestName.success)
		return notFound();
	const resolveMs = Date.now() - started;
	let code;
	try {
		code = await guestAppStage("open", "app_code", () =>
			loadAppRuntimeRevision(db, scope, scope.revisionId),
		);
	} catch (error) {
		return guestAppFailed("open", "app_code", error);
	}
	const codeMs = Date.now() - started - resolveMs;
	if (
		await guestAppStage("open", "guest_grants", () =>
			guestAppRefusal(db, scope, code.grants),
		)
	)
		return notFound();
	const grantMs = Date.now() - started - resolveMs - codeMs;
	const session = await guestAppStage("open", "app_session", () =>
		mintWorkspaceAppSession(env.SECRETS_MASTER_KEY, {
			organizationId: scope.organizationId,
			workspaceId: scope.workspaceId,
			gadgetId: scope.gadgetId,
			revisionId: scope.revisionId,
			revision: code.revision,
			principal: {
				kind: SHARE_SESSION_PRINCIPAL_KIND,
				id: scope.shareSessionId,
			},
			role: GUEST_ROLE,
			grants: code.grants,
			codeDigest: code.digest,
			config: code.config,
			compatibilityDate: code.compatibilityDate,
			shareLinkId: scope.shareLinkId,
			guestName:
				scope.verifiedEmail ?? (guestName.success ? guestName.data : "Guest"),
		}),
	);
	console.info({
		event: "os_guest_app_open",
		resolveMs,
		codeMs,
		grantMs,
		totalMs: Date.now() - started,
	});
	return noStoreJson({
		session: session.token,
		verifiedEmail: scope.verifiedEmail,
		expiresAt: session.expiresAt,
		// What the page may offer. The signed session above stays `use`: the
		// app's server code never runs with more, and a save is checked again.
		role: scope.canEdit ? ("edit" as const) : GUEST_ROLE,
		revisionId: scope.revisionId,
		app: {
			...scope.app,
			workspaceId: scope.workspaceId,
			...(scope.workspaceName ? { workspaceName: scope.workspaceName } : {}),
			revision: code.revision,
			client: code.files[APP_RUNTIME_CLIENT_MODULE] ?? "",
			files: browserFiles(code.files),
			settings: code.config.settings ?? {},
			recordsGuestInput: code.config.recordsGuestInput ?? false,
			grants: code.grants,
		},
	});
}

/** Call a server method as the guest; the receipt names the share session. */
export async function handleGuestAppCall(
	env: GuestEnv,
	db: DbQueryClient,
	body: unknown,
	waitUntil?: (work: Promise<unknown>) => void,
): Promise<Response> {
	const started = Date.now();
	const timing: string[] = [];
	const scope = await guestAppStage("call", "share_session", () =>
		resolveGuestAppScope(db, field(body, "sessionToken"), field(body, "appId")),
	);
	if (!scope) return notFound();
	const input = z
		.object({
			session: z.string().min(1).max(16000),
			method: AppRuntimeMethodSchema,
			args: AppRuntimeArgumentsSchema.default([]),
		})
		.safeParse({
			session: field(body, "session"),
			method: field(body, "method"),
			args: field(body, "args") ?? [],
		});
	if (!input.success) return notFound();
	let session;
	try {
		session = await guestAppStage("call", "app_session", () =>
			verifyWorkspaceAppSession(env.SECRETS_MASTER_KEY, input.data.session),
		);
	} catch (error) {
		return guestAppFailed("call", "app_session", error);
	}
	if (
		session.organizationId !== scope.organizationId ||
		session.workspaceId !== scope.workspaceId ||
		session.gadgetId !== scope.gadgetId ||
		session.revisionId !== scope.revisionId ||
		session.principal.kind !== SHARE_SESSION_PRINCIPAL_KIND ||
		session.principal.id !== scope.shareSessionId ||
		session.shareLinkId !== scope.shareLinkId ||
		session.role !== GUEST_ROLE ||
		session.previewId !== undefined ||
		session.actorUserId !== undefined
	)
		return notFound();
	let stage: GuestAppStage = "app_code";
	try {
		// Published code is immutable; the host verifies its digest on load.
		const { revision, manifest, grants } = await guestAppStage(
			"call",
			"app_code",
			() => loadAppRuntimeManifest(db, scope, scope.revisionId),
		);
		const code = {
			revision: revision.revision,
			grants,
			config: AppRuntimeConfigSchema.parse(manifest.config ?? { version: 1 }),
		};
		stage = "guest_grants";
		if (
			await guestAppStage("call", "guest_grants", () =>
				guestAppRefusal(db, scope, code.grants),
			)
		)
			return notFound();
		const resolveMs = Date.now() - started;
		stage = "runtime";
		const result = await guestAppStage("call", "runtime", () =>
			runInteractiveAppCall(
				env,
				db,
				{
					organizationId: scope.organizationId,
					workspaceId: scope.workspaceId,
					gadgetId: scope.gadgetId,
					revisionId: scope.revisionId,
					code,
					role: GUEST_ROLE,
					session: input.data.session,
					method: input.data.method,
					args: input.data.args,
					declaredRead: appReadMethods(manifest).includes(input.data.method),
					timing,
					createdBy: {
						kind: "service",
						id: `${SHARE_SESSION_PRINCIPAL_KIND}:${scope.shareSessionId}`,
					},
					policy: {
						shareLinkId: scope.shareLinkId,
						shareSessionId: scope.shareSessionId,
						guestName: session.guestName ?? "Guest",
						guestIdentity: scope.verifiedEmail
							? "verified_email"
							: "self_reported",
					},
				},
				waitUntil,
			),
		);
		console.info({
			event: "os_guest_app_call",
			resolveMs,
			totalMs: Date.now() - started,
			message: timing.join(", "),
		});
		return noStoreJson({ result });
	} catch (error) {
		return guestAppFailed("call", stage, error);
	}
}
