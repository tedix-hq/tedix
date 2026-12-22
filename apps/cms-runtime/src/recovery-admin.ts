import { CmsRestoreFenceUnavailableError } from "./tenant-restore-permit-queries";
import { cmsQueryDb } from "./core-store";
import { getCmsDeprovisionOperation } from "@tedix/db/queries/cms-deprovision-operations";
import { abortCmsCaptureCronPause } from "@tedix/db/queries/cms-restore-fences/capture-cron-pauses";
import {
	enterCmsRecoveryPurgePermit,
	leaveCmsRestorePermit,
} from "@tedix/db/queries/cms-restore-fences/permits";
import { getCmsSiteBySlug } from "@tedix/db/queries/cms-sites/records";
import { readRecoveryAuthority } from "./cms-recovery-authority";
import {
	isCmsRecoveryControl,
	isCmsRecoveryManifest,
	type CmsRecoveryControl,
	type CmsRecoveryManifest,
} from "./cms-recovery-manifest";
import {
	cmsRecoveryControlKey,
	cmsRecoveryPrefix,
	putCmsRecoveryControl,
	purgeCmsRecoveryObjects,
} from "./cms-recovery-storage";
import { type Env } from "./env";
import {
	CMS_RECOVERY_ADMIN_PATH,
	jsonResponse,
	verifyInternalCmsRequest,
} from "./internal-admin-http";

export { cmsSiteRestoreAdminResponse } from "./cms-site-restore-admin";

/** Internal only. Owner responses omit raw bookmarks and private object keys. */
export async function cmsRecoveryAdminResponse(args: {
	env: Env;
	request: Request;
	slug: string;
	url: URL;
}): Promise<Response | null> {
	const { env, request, slug, url } = args;
	if (url.pathname !== CMS_RECOVERY_ADMIN_PATH) return null;
	if (!(await verifyInternalCmsRequest(request, env)))
		return jsonResponse({ ok: false, error: "unauthorized" }, { status: 401 });
	if (!["GET", "POST", "DELETE"].includes(request.method))
		return jsonResponse(
			{ ok: false, error: "method not allowed" },
			{
				status: 405,
				headers: { Allow: "GET, POST, DELETE" },
			},
		);
	const siteId = url.searchParams.get("siteId");
	if (!siteId || !/^[0-9a-f-]{36}$/.test(siteId))
		return jsonResponse(
			{ ok: false, error: "site ID required" },
			{ status: 400 },
		);
	if (request.method === "POST") {
		const authority = await readRecoveryAuthority(env, slug);
		if (!authority || authority.siteId !== siteId)
			return jsonResponse(
				{ ok: false, error: "active exact CMS site required" },
				{ status: 404 },
			);
		const captureId = crypto.randomUUID();
		const control: CmsRecoveryControl = {
			version: 1,
			siteId,
			slug,
			captureId,
			createdAt: new Date().toISOString(),
			state: "queued",
		};
		await putCmsRecoveryControl(env.RECOVERY_STORAGE, control);
		let status: "queued" | "unknown" = "queued";
		try {
			await env.CMS_RECOVERY_WORKFLOW.create({
				id: `${siteId}-${captureId}`,
				params: { siteId, slug, captureId },
			});
		} catch {
			// The create call can fail after admission. Keep the durable receipt so
			// status/purge remain available while the true run state is reconciled.
			status = "unknown";
		}
		return jsonResponse(
			{ ok: true, siteId, captureId, status },
			{
				status: 202,
				headers: { "Cache-Control": "no-store" },
			},
		);
	}
	const captureId = url.searchParams.get("captureId");
	if (request.method === "GET" && !captureId) {
		let cursor: string | undefined;
		let latest: CmsRecoveryManifest | null = null;
		const seen = new Set<string>();
		let scanned = 0;
		do {
			const page = await env.RECOVERY_STORAGE.list({
				prefix: `recovery/${siteId}/`,
				delimiter: "/",
				cursor,
				limit: 100,
			});
			for (const capturePrefix of page.delimitedPrefixes) {
				if (++scanned > 1000)
					throw new Error("CMS recovery capture inventory exceeded limit");
				const candidateCaptureId = capturePrefix.split("/")[2];
				if (!candidateCaptureId || !/^[0-9a-f-]{36}$/.test(candidateCaptureId))
					continue;
				const identity = { siteId, slug, captureId: candidateCaptureId };
				const storedControl = await env.RECOVERY_STORAGE.get(
					cmsRecoveryControlKey(siteId, candidateCaptureId),
				);
				if (!storedControl) continue;
				let control: unknown;
				try {
					control = await storedControl.json();
				} catch {
					continue;
				}
				if (
					!isCmsRecoveryControl(control, identity) ||
					control.state !== "verified"
				)
					continue;
				const stored = await env.RECOVERY_STORAGE.get(
					`${capturePrefix}manifest.json`,
				);
				if (!stored) continue;
				let candidate: unknown;
				try {
					candidate = await stored.json();
				} catch {
					continue;
				}
				if (
					!isCmsRecoveryManifest(candidate, identity) ||
					Date.now() >= Date.parse(candidate.retainUntil)
				)
					continue;
				if (!latest || candidate.capturedAt > latest.capturedAt)
					latest = candidate;
			}
			cursor = page.truncated ? page.cursor : undefined;
			if (cursor) {
				if (seen.has(cursor))
					throw new Error("CMS recovery list cursor repeated");
				seen.add(cursor);
			}
		} while (cursor);
		return jsonResponse(
			{
				ok: true,
				siteId,
				status: latest ? "verified" : "missing",
				...(latest
					? {
							captureId: latest.captureId,
							capturedAt: latest.capturedAt,
							retainUntil: latest.retainUntil,
							bundle: latest.bundle,
							media: { count: latest.media.count, bytes: latest.media.bytes },
						}
					: {}),
			},
			{ headers: { "Cache-Control": "no-store" } },
		);
	}
	if (!captureId || !/^[0-9a-f-]{36}$/.test(captureId))
		return jsonResponse(
			{ ok: false, error: "capture ID required" },
			{ status: 400 },
		);
	let purgePermit: {
		db: ReturnType<typeof cmsQueryDb>;
		permitId: string;
		restoreEpoch: number;
	} | null = null;
	if (request.method === "DELETE") {
		try {
			const db = cmsQueryDb(env);
			const site = await getCmsSiteBySlug(db, slug);
			if (site?.id === siteId) {
				const permitId = `admin:recovery-purge:${crypto.randomUUID()}`;
				if (
					!(await enterCmsRecoveryPurgePermit(db, {
						siteId,
						slug,
						permitId,
						restoreEpoch: site.restoreEpoch,
						kind: "nested",
					}))
				)
					return jsonResponse(
						{ ok: false, error: "CMS recovery purge is fenced" },
						{ status: 409 },
					);
				purgePermit = { db, permitId, restoreEpoch: site.restoreEpoch };
			} else {
				// A completed deprovision receipt retains purge authority after the
				// canonical site row is gone, even if another site reuses its slug.
				const receipt = await getCmsDeprovisionOperation(db, siteId);
				if (!receipt || receipt.slug !== slug || receipt.status !== "succeeded")
					return jsonResponse(
						{ ok: false, error: "CMS recovery purge authority missing" },
						{ status: 409 },
					);
			}
		} catch {
			return jsonResponse(
				{ ok: false, error: "CMS recovery purge authority unavailable" },
				{ status: 503 },
			);
		}
	}
	const respond = async (): Promise<Response> => {
		const prefix = cmsRecoveryPrefix(siteId, captureId);
		const identity = { siteId, slug, captureId };
		const storedControl = await env.RECOVERY_STORAGE.get(
			cmsRecoveryControlKey(siteId, captureId),
		);
		if (!storedControl)
			return jsonResponse(
				{ ok: false, error: "capture not found" },
				{ status: 404 },
			);
		let controlValue: unknown;
		try {
			controlValue = await storedControl.json();
		} catch {
			return jsonResponse(
				{ ok: false, error: "capture control invalid" },
				{ status: 409 },
			);
		}
		if (!isCmsRecoveryControl(controlValue, identity))
			return jsonResponse(
				{ ok: false, error: "capture ownership mismatch" },
				{ status: 409 },
			);
		const control = controlValue;
		const manifestKey = `${prefix}manifest.json`;
		const manifestObject = await env.RECOVERY_STORAGE.get(manifestKey);
		let manifestValue: unknown;
		try {
			manifestValue = manifestObject ? await manifestObject.json() : null;
		} catch {
			manifestValue = null;
		}
		const manifest = isCmsRecoveryManifest(manifestValue, identity)
			? manifestValue
			: null;
		const invalidManifest = !!manifestObject && !manifest;
		let workflow: Awaited<ReturnType<WorkflowInstance["status"]>> | null = null;
		try {
			const instance = await env.CMS_RECOVERY_WORKFLOW.get(
				`${siteId}-${captureId}`,
			);
			workflow = await instance.status();
		} catch {
			// Workflow history can expire while the private control and backup remain.
		}
		if (request.method === "GET") {
			const expired = manifest
				? Date.now() >= Date.parse(manifest.retainUntil)
				: false;
			const failed =
				invalidManifest ||
				(control.state === "verified" && !manifest) ||
				workflow?.status === "errored" ||
				workflow?.status === "terminated";
			const staleUnknown =
				!workflow &&
				(control.state === "queued" || control.state === "running") &&
				Date.now() - Date.parse(control.createdAt) >= 24 * 60 * 60 * 1000;
			const status =
				control.state === "purged" ||
				control.state === "purging" ||
				control.state === "failed"
					? control.state
					: failed
						? "failed"
						: manifest && control.state === "verified"
							? expired
								? "expired"
								: "verified"
							: staleUnknown
								? "unknown"
								: workflow?.status === "queued" ||
									  workflow?.status === "running"
									? workflow.status
									: control.state;
			return jsonResponse(
				{
					ok: true,
					siteId,
					captureId,
					status,
					...(manifest && (status === "verified" || status === "expired")
						? {
								capturedAt: manifest.capturedAt,
								retainUntil: manifest.retainUntil,
								bundle: manifest.bundle,
								media: {
									count: manifest.media.count,
									bytes: manifest.media.bytes,
								},
							}
						: {}),
				},
				{ headers: { "Cache-Control": "no-store" } },
			);
		}
		if (control.state === "purged") {
			await abortCmsCaptureCronPause(cmsQueryDb(env), identity);
			return jsonResponse(
				{ ok: true, siteId, captureId, status: "purged" },
				{ headers: { "Cache-Control": "no-store" } },
			);
		}
		if (control.state !== "purging") {
			if (
				workflow &&
				!["complete", "errored", "terminated"].includes(workflow.status)
			)
				return jsonResponse(
					{ ok: false, error: "capture still running" },
					{ status: 409 },
				);
			if (
				!workflow &&
				control.state !== "verified" &&
				control.state !== "failed"
			)
				return jsonResponse(
					{ ok: false, error: "capture terminal state unavailable" },
					{ status: 409 },
				);
		}
		await abortCmsCaptureCronPause(cmsQueryDb(env), identity);
		await purgeCmsRecoveryObjects(env.RECOVERY_STORAGE, control);
		return jsonResponse(
			{ ok: true, siteId, captureId, status: "purged" },
			{ headers: { "Cache-Control": "no-store" } },
		);
	};
	let outcome: { ok: true; response: Response } | { ok: false; error: unknown };
	try {
		outcome = { ok: true, response: await respond() };
	} catch (error) {
		outcome = { ok: false, error };
	}
	if (purgePermit) {
		const { db, permitId, restoreEpoch } = purgePermit;
		try {
			if (
				!(await leaveCmsRestorePermit(db, {
					siteId,
					slug,
					permitId,
					restoreEpoch,
					kind: "nested",
				}))
			)
				throw new CmsRestoreFenceUnavailableError();
		} catch {
			throw new CmsRestoreFenceUnavailableError();
		}
	}
	if (!outcome.ok) throw outcome.error;
	return outcome.response;
}
