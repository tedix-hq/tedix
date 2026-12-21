import { getCmsSiteBySlug } from "@tedix/db/queries/cms-sites/records";
import { readRecoveryAuthority } from "./cms-recovery-authority";
import { CMS_RECOVERY_DIGEST_ALGORITHM } from "./cms-recovery-manifest";
import { readVerifiedCmsRecoveryCapture } from "./cms-recovery-storage";
import {
	claimCmsSiteRestoreReceipt,
	readCmsSiteRestoreReceipt,
	type CmsSiteRestoreReceipt,
} from "./cms-site-restore-receipt";
import { cmsDb } from "./core-store";
import type { Env } from "./env";
import {
	CMS_SITE_RESTORE_ADMIN_PATH,
	jsonResponse,
	verifyInternalCmsRequest,
} from "./internal-admin-http";

/** Owner status omits private restore receipt details. */
function publicCmsSiteRestoreStatus(receipt: CmsSiteRestoreReceipt) {
	return {
		ok: true,
		siteId: receipt.siteId,
		captureId: receipt.captureId,
		generation: receipt.generation,
		phase: receipt.phase,
		createdAt: receipt.createdAt,
		updatedAt: receipt.updatedAt,
		...(receipt.errorCode ? { errorCode: receipt.errorCode } : {}),
	};
}

/** Service-only exact-site admission and sanitized status for general restore. */
export async function cmsSiteRestoreAdminResponse(args: {
	env: Env;
	request: Request;
	slug: string;
	url: URL;
}): Promise<Response | null> {
	const { env, request, slug, url } = args;
	if (url.pathname !== CMS_SITE_RESTORE_ADMIN_PATH) return null;
	if (!(await verifyInternalCmsRequest(request, env)))
		return jsonResponse({ ok: false, error: "unauthorized" }, { status: 401 });
	if (request.method !== "GET" && request.method !== "POST")
		return jsonResponse(
			{ ok: false, error: "method not allowed" },
			{ status: 405, headers: { Allow: "GET, POST" } },
		);
	const siteId = url.searchParams.get("siteId");
	if (!siteId || !/^[0-9a-f-]{36}$/.test(siteId))
		return jsonResponse(
			{ ok: false, error: "site ID required" },
			{ status: 400 },
		);
	const db = cmsDb(env);
	const site = await getCmsSiteBySlug(db, slug);
	if (site?.id !== siteId)
		return jsonResponse(
			{ ok: false, error: "exact CMS site required" },
			{ status: 404 },
		);
	if (request.method === "GET") {
		if (url.searchParams.get("list") === "1") {
			const receipts: ReturnType<typeof publicCmsSiteRestoreStatus>[] = [];
			let cursor: string | undefined;
			do {
				const page = await env.RECOVERY_STORAGE.list({
					prefix: `recovery/restores/${siteId}/`,
					...(cursor ? { cursor } : {}),
				});
				for (const object of page.objects) {
					const match = object.key.match(
						new RegExp(
							`^recovery/restores/${siteId}/([0-9a-f-]{36})/receipt\\.json$`,
						),
					);
					if (!match) continue;
					const raw = await env.RECOVERY_STORAGE.get(object.key);
					if (!raw) throw new Error("CMS restore receipt disappeared");
					const candidate =
						(await raw.json()) as Partial<CmsSiteRestoreReceipt>;
					if (typeof candidate.captureId !== "string")
						throw new Error("CMS restore receipt invalid");
					const state = await readCmsSiteRestoreReceipt(env.RECOVERY_STORAGE, {
						siteId,
						slug,
						captureId: candidate.captureId,
						generation: match[1]!,
					});
					if (!state) throw new Error("CMS restore receipt disappeared");
					receipts.push(publicCmsSiteRestoreStatus(state.receipt));
				}
				cursor = page.truncated ? page.cursor : undefined;
			} while (cursor);
			return jsonResponse(
				{ ok: true, receipts },
				{
					headers: { "Cache-Control": "no-store" },
				},
			);
		}
		const preflightCaptureId = url.searchParams.get("preflightCaptureId");
		if (preflightCaptureId) {
			if (!/^[0-9a-f-]{36}$/.test(preflightCaptureId))
				return jsonResponse(
					{ ok: false, error: "capture ID invalid" },
					{ status: 400 },
				);
			const authority = await readRecoveryAuthority(env, slug);
			if (authority?.siteId !== siteId)
				return jsonResponse(
					{ ok: false, error: "active CMS authority unavailable" },
					{ status: 409 },
				);
			try {
				const target = await readVerifiedCmsRecoveryCapture(
					env.RECOVERY_STORAGE,
					{
						siteId,
						slug,
						captureId: preflightCaptureId,
					},
				);
				return jsonResponse(
					{
						ok: true,
						restorable:
							target.manifest.version === 2 &&
							target.manifest.digestAlgorithm ===
								CMS_RECOVERY_DIGEST_ALGORITHM &&
							target.manifest.bundle.version === authority.bundle.version &&
							target.manifest.bundle.etag === authority.bundle.etag,
					},
					{ headers: { "Cache-Control": "no-store" } },
				);
			} catch (error) {
				console.error("CMS restore preflight failed", error);
				return jsonResponse(
					{ ok: false, error: "capture verification failed" },
					{ status: 409 },
				);
			}
		}
		const generation = url.searchParams.get("generation");
		if (!generation || !/^[0-9a-f-]{36}$/.test(generation))
			return jsonResponse(
				{ ok: false, error: "generation required" },
				{ status: 400 },
			);
		const raw = await env.RECOVERY_STORAGE.get(
			`recovery/restores/${siteId}/${generation}/receipt.json`,
		);
		if (!raw)
			return jsonResponse(
				{ ok: false, error: "restore not found" },
				{ status: 404 },
			);
		const candidate = (await raw.json()) as Partial<CmsSiteRestoreReceipt>;
		if (typeof candidate.captureId !== "string")
			throw new Error("CMS restore receipt invalid");
		const state = await readCmsSiteRestoreReceipt(env.RECOVERY_STORAGE, {
			siteId,
			slug,
			captureId: candidate.captureId,
			generation,
		});
		if (!state) throw new Error("CMS restore receipt disappeared");
		return jsonResponse(publicCmsSiteRestoreStatus(state.receipt), {
			headers: { "Cache-Control": "no-store" },
		});
	}
	if (site.status !== "active")
		return jsonResponse(
			{ ok: false, error: "active CMS site required" },
			{ status: 409 },
		);
	let body: { siteId?: unknown; captureId?: unknown; mode?: unknown };
	try {
		body = (await request.json()) as typeof body;
	} catch {
		return jsonResponse(
			{ ok: false, error: "invalid request" },
			{ status: 400 },
		);
	}
	if (
		body.siteId !== siteId ||
		typeof body.captureId !== "string" ||
		!/^[0-9a-f-]{36}$/.test(body.captureId) ||
		(body.mode !== "restore" && body.mode !== "roundtrip")
	)
		return jsonResponse(
			{ ok: false, error: "invalid request" },
			{ status: 400 },
		);
	const authority = await readRecoveryAuthority(env, slug);
	if (authority?.siteId !== siteId)
		return jsonResponse(
			{ ok: false, error: "active CMS authority unavailable" },
			{ status: 409 },
		);
	const identity = { siteId, slug, captureId: body.captureId };
	const target = await readVerifiedCmsRecoveryCapture(
		env.RECOVERY_STORAGE,
		identity,
	);
	if (
		target.manifest.version !== 2 ||
		target.manifest.digestAlgorithm !== CMS_RECOVERY_DIGEST_ALGORITHM ||
		target.manifest.bundle.version !== authority.bundle.version ||
		target.manifest.bundle.etag !== authority.bundle.etag
	)
		return jsonResponse(
			{ ok: false, error: "restorable v2 capture required" },
			{ status: 409 },
		);
	const generation = crypto.randomUUID();
	const now = new Date().toISOString();
	const receipt: CmsSiteRestoreReceipt = {
		version: 1,
		...identity,
		generation,
		phase: "claimed",
		mode: body.mode,
		createdAt: now,
		updatedAt: now,
		bundle: authority.bundle,
	};
	await claimCmsSiteRestoreReceipt(env.RECOVERY_STORAGE, receipt);
	try {
		await env.CMS_SITE_RESTORE_WORKFLOW.create({
			id: `${siteId}-${generation}`,
			params: { ...identity, generation, mode: body.mode },
		});
	} catch {
		// The Workflow create result can be lost after admission. The immutable
		// receipt and deterministic instance ID preserve operator reconciliation.
	}
	return jsonResponse(publicCmsSiteRestoreStatus(receipt), {
		status: 202,
		headers: { "Cache-Control": "no-store" },
	});
}
