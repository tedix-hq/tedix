import type { Context } from "hono";
import type { AppEnv } from "../../../types";
import {
	WORKSTATION_PREVIEW_MAX_BODY_BYTES,
	WorkstationPreviewDeclarationSchema,
	type WorkstationPreviewDeclaration,
} from "@tedix/api-contract/schemas/workstation-preview";
import {
	type WorkstationLease,
	type WorkstationSession,
} from "@tedix/api-contract/schemas/workstation";
import { updateWorkstationSessionMetadata } from "@tedix/db/queries/workstation-lease-bundle";
import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import { coreDb } from "@tedix/db/core-store/scope";
import { coreStoreReady } from "../../../core-store";
import { errorMessage } from "@tedix/worker-kit/error-message";
import {
	parseJsonBody,
	workstationSessionSelectionForRequest,
} from "./process-runtime";
import { stringBodyValue, workstationErrorStatus } from "./shared";
import type { WorkstationSessionSelection } from "./types";

export const WORKSTATION_PREVIEW_FETCH_TIMEOUT_MS = 15_000;

const TERMINAL_LEASE_STATUSES = new Set(["releasing", "released", "expired"]);

type DeclaredPreview = {
	session: WorkstationSession;
	preview: WorkstationPreviewDeclaration;
};

/** Every preview declaration persisted on this lease's session metadata. */
function declaredPreviews(lease: WorkstationLease): DeclaredPreview[] {
	const found: DeclaredPreview[] = [];
	for (const session of lease.sessions) {
		const parsed = WorkstationPreviewDeclarationSchema.safeParse(
			session.metadata?.preview,
		);
		if (parsed.success) found.push({ session, preview: parsed.data });
	}
	return found;
}

function selectDeclaredPreview(
	previews: DeclaredPreview[],
	body: Record<string, unknown>,
):
	| { ok: true; entry: DeclaredPreview }
	| { ok: false; error: string; status: 400 | 404 } {
	const previewId = stringBodyValue(body, "previewId");
	const port =
		typeof body.port === "number" && Number.isInteger(body.port)
			? body.port
			: null;
	if (previewId) {
		const entry = previews.find(
			(candidate) => candidate.preview.id === previewId,
		);
		return entry
			? { ok: true, entry }
			: {
					ok: false,
					error: `no declared workstation preview ${previewId}`,
					status: 404,
				};
	}
	if (port !== null) {
		const entry = previews.find((candidate) => candidate.preview.port === port);
		return entry
			? { ok: true, entry }
			: {
					ok: false,
					error: `no declared workstation preview on port ${port}`,
					status: 404,
				};
	}
	if (previews.length === 1 && previews[0])
		return { ok: true, entry: previews[0] };
	if (previews.length === 0)
		return {
			ok: false,
			error: "no declared workstation preview on this lease",
			status: 404,
		};
	return {
		ok: false,
		error: "previewId is required when a lease declares several previews",
		status: 400,
	};
}

/**
 * Lease, binding, expiry and revocation gates shared by open and revoke. The
 * session selection has already enforced org scope, participant activity and
 * the wrong-workstation refusal (a `workstationId` that does not match the
 * lease's workstation is a 403 there); what remains is the lease lifecycle and
 * the Attempt/Work correlation a preview was declared under.
 */
function previewLeaseAccess(
	selection: WorkstationSessionSelection,
	body: Record<string, unknown>,
):
	| { ok: true; lease: WorkstationLease; now: string }
	| { ok: false; error: string; status: 400 | 403 } {
	const lease = selection.leaseBundle?.workstationLease;
	if (!lease)
		return {
			ok: false,
			error: "workstation preview requires an explicit leaseId",
			status: 400,
		};
	const now = new Date().toISOString();
	if (TERMINAL_LEASE_STATUSES.has(lease.status))
		return {
			ok: false,
			error: `workstation lease ${lease.id} is ${lease.status}`,
			status: 403,
		};
	if (lease.expiresAt && lease.expiresAt <= now)
		return {
			ok: false,
			error: `workstation lease ${lease.id} expired at ${lease.expiresAt}`,
			status: 403,
		};
	const attemptId = stringBodyValue(body, "attemptId");
	if (attemptId && attemptId !== lease.attemptId)
		return {
			ok: false,
			error: `workstation lease ${lease.id} is not bound to attempt ${attemptId}`,
			status: 403,
		};
	const workItemId = stringBodyValue(body, "workItemId");
	if (workItemId && lease.workItemId && workItemId !== lease.workItemId)
		return {
			ok: false,
			error: `workstation lease ${lease.id} is not bound to Work Item ${workItemId}`,
			status: 403,
		};
	return { ok: true, lease, now };
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(resolve, reject).finally(() => {
			signal.removeEventListener("abort", onAbort);
		});
	});
}

/**
 * Read at most `max + 1` bytes of the body, then cancel the stream. The extra
 * byte is only evidence that the body was longer than `max`.
 */
async function readCappedBody(
	response: Response,
	max: number,
	signal: AbortSignal,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
	const reader = response.body?.getReader();
	if (!reader) return { bytes: new Uint8Array(0), truncated: false };
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (total <= max) {
			const { done, value } = await abortable(reader.read(), signal);
			if (done) break;
			const take = value.subarray(0, max + 1 - total);
			chunks.push(take);
			total += take.byteLength;
		}
	} finally {
		reader.cancel().catch(() => undefined);
	}
	const bytes = new Uint8Array(Math.min(total, max));
	let offset = 0;
	for (const chunk of chunks) {
		const part = chunk.subarray(0, bytes.byteLength - offset);
		bytes.set(part, offset);
		offset += part.byteLength;
		if (offset >= bytes.byteLength) break;
	}
	return { bytes, truncated: total > max };
}

function base64Encode(bytes: Uint8Array): string {
	let binary = "";
	const chunk = 0x8000;
	for (let index = 0; index < bytes.byteLength; index += chunk)
		binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
	return btoa(binary);
}

export async function browseWorkstationPreview(c: Context<AppEnv>) {
	const unavailable = () =>
		new Response("Preview unavailable", { status: 404 });
	if (!isServiceBinding(c.req.raw.headers)) return unavailable();
	const body = await parseJsonBody(c);
	const previewId = stringBodyValue(body, "previewId");
	const path = stringBodyValue(body, "path");
	if (!body || !previewId || !path?.startsWith("/")) return unavailable();
	const selected = await selectPreviewSession(c, body);
	if (!selected.ok) return unavailable();
	const access = previewLeaseAccess(selected.session, body);
	if (!access.ok) return unavailable();
	const declared = selectDeclaredPreview(declaredPreviews(access.lease), body);
	if (!declared.ok) return unavailable();
	const { preview, session } = declared.entry;
	const lease = access.lease;
	if (
		preview.revokedAt ||
		!(Date.parse(preview.expiresAt) > Date.now()) ||
		(lease.status !== "active" && lease.status !== "degraded") ||
		session.kind !== "dev-server" ||
		session.endedAt ||
		!preview.bodyGenerationId ||
		preview.bodyGenerationId !== lease.bodyGenerationId ||
		preview.leaseId !== lease.id ||
		preview.workstationId !== lease.workstationId ||
		preview.sessionId !== session.id ||
		session.participantId !== selected.session.participantId ||
		preview.attemptId !== (lease.attemptId ?? null) ||
		preview.workItemId !== lease.workItemId
	)
		return unavailable();
	if (lease.attemptId || lease.workItemId) {
		if (!lease.attemptId || !lease.workItemId || !lease.organizationId)
			return unavailable();
		try {
			await getAuthoritativeWorkItemAttempt(coreDb(c.env), {
				orgId: lease.organizationId,
				workItemId: lease.workItemId,
				attemptId: lease.attemptId,
				executor: { type: "tedi", id: c.get("tediConfig").id },
			});
		} catch {
			return unavailable();
		}
	}
	try {
		const response = await c
			.get("sandbox")
			.containerFetch(
				`http://localhost:${preview.port}${path}`,
				{ method: body.method === "HEAD" ? "HEAD" : "GET", redirect: "manual" },
				preview.port,
			);
		// The API must be able to distinguish a real dev-server response from an
		// error generated by the tedi Worker itself.
		const headers = new Headers(response.headers);
		headers.set("X-Tedix-Computer-Preview", "true");
		return new Response(response.body, { status: response.status, headers });
	} catch {
		return new Response("Preview server is not responding", { status: 502 });
	}
}

async function selectPreviewSession(
	c: Context<AppEnv>,
	body: Record<string, unknown>,
) {
	const selected = await workstationSessionSelectionForRequest(
		c,
		body,
		"dev-server",
	);
	if (!selected.ok)
		return {
			ok: false as const,
			response: c.json(
				{ ok: false, error: selected.error },
				workstationErrorStatus(selected.status),
			),
		};
	return { ok: true as const, session: selected.session };
}

/**
 * Open one declared preview: a single bounded fetch of the declared port
 * through the container body. The declaration recorded on the lease's
 * session is the only authority — the request names which declaration to
 * serve, never an arbitrary port.
 */
export async function openWorkstationPreview(c: Context<AppEnv>) {
	const body = await parseJsonBody(c);
	if (!body) return c.json({ ok: false, error: "Invalid JSON body" }, 400);
	const selected = await selectPreviewSession(c, body);
	if (!selected.ok) return selected.response;
	const access = previewLeaseAccess(selected.session, body);
	if (!access.ok)
		return c.json({ ok: false, error: access.error }, access.status);
	const declaration = selectDeclaredPreview(
		declaredPreviews(access.lease),
		body,
	);
	if (!declaration.ok)
		return c.json({ ok: false, error: declaration.error }, declaration.status);
	const { preview } = declaration.entry;
	if (preview.revokedAt)
		return c.json(
			{
				ok: false,
				error: `workstation preview ${preview.id} was revoked at ${preview.revokedAt}`,
			},
			403,
		);
	if (preview.expiresAt <= access.now)
		return c.json(
			{
				ok: false,
				error: `workstation preview ${preview.id} expired at ${preview.expiresAt}`,
			},
			403,
		);

	const path = stringBodyValue(body, "path") ?? preview.path;
	if (!path.startsWith("/"))
		return c.json({ ok: false, error: "preview path must start with /" }, 400);
	const controller = new AbortController();
	const timer = setTimeout(
		() => controller.abort(),
		WORKSTATION_PREVIEW_FETCH_TIMEOUT_MS,
	);
	let response: Response;
	let bytes: Uint8Array;
	let truncated: boolean;
	try {
		response = await abortable(
			c
				.get("sandbox")
				.containerFetch(
					`http://localhost:${preview.port}${path}`,
					{ signal: controller.signal },
					preview.port,
				),
			controller.signal,
		);
		({ bytes, truncated } = await readCappedBody(
			response,
			WORKSTATION_PREVIEW_MAX_BODY_BYTES,
			controller.signal,
		));
	} catch (error) {
		if (controller.signal.aborted)
			return c.json(
				{
					ok: false,
					error: `workstation preview timed out after ${WORKSTATION_PREVIEW_FETCH_TIMEOUT_MS}ms`,
				},
				504,
			);
		return c.json(
			{
				ok: false,
				error: `workstation preview fetch failed: ${errorMessage(error)}`,
			},
			502,
		);
	} finally {
		clearTimeout(timer);
	}
	return c.json({
		ok: true,
		preview,
		status: response.status,
		contentType: response.headers.get("content-type"),
		bodyBase64: base64Encode(bytes),
		truncated,
		fetchedAt: new Date().toISOString(),
	});
}

/**
 * Revoke a declared preview. Revocation is durable on the declaring session's
 * metadata, so a revoked preview stays refused across later opens on the same
 * lease.
 */
export async function revokeWorkstationPreview(c: Context<AppEnv>) {
	const body = await parseJsonBody(c);
	if (!body) return c.json({ ok: false, error: "Invalid JSON body" }, 400);
	const previewId = stringBodyValue(body, "previewId");
	if (!previewId)
		return c.json({ ok: false, error: "previewId is required" }, 400);
	const selected = await selectPreviewSession(c, body);
	if (!selected.ok) return selected.response;
	const access = previewLeaseAccess(selected.session, body);
	if (!access.ok)
		return c.json({ ok: false, error: access.error }, access.status);
	const declaration = selectDeclaredPreview(
		declaredPreviews(access.lease),
		body,
	);
	if (!declaration.ok)
		return c.json({ ok: false, error: declaration.error }, declaration.status);
	const { session, preview } = declaration.entry;
	if (preview.revokedAt) return c.json({ ok: true, preview });
	if (!coreStoreReady(c.env))
		return c.json(
			{
				ok: false,
				error: "workstation preview revocation requires DB persistence",
			},
			503,
		);
	const revoked: WorkstationPreviewDeclaration = {
		...preview,
		revokedAt: new Date().toISOString(),
	};
	const row = await updateWorkstationSessionMetadata(coreDb(c.env), {
		leaseId: access.lease.id,
		sessionId: session.id,
		metadata: { ...session.metadata, preview: revoked },
	});
	if (!row)
		return c.json(
			{
				ok: false,
				error: `workstation session ${session.id} is no longer on lease ${access.lease.id}`,
			},
			404,
		);
	return c.json({ ok: true, preview: revoked });
}
