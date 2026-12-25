import { coreQueryDb } from "@tedix/db/core-store/scope";
import { listTenantBundleVersions } from "@tedix/provisioning/cms";
import { errorMessage } from "@tedix/worker-kit/error-message";
import type { AppBindings } from "../types";
import type { ExactCmsActiveSite } from "./cms-restore-permit";
import { probeCmsDeploy } from "./deploy-health";
import type { RecordDeployPhase } from "./deploy-status";
import { getCmsPublicBuildRoute, rollbackCmsTenantBundle } from "./storage";

export async function checkDeployHealth({
	env,
	site,
	jobId,
	url,
	published,
	expectedActiveVersion,
	firstPublication,
	record,
	setFailureDetails,
}: {
	env: AppBindings;
	site: ExactCmsActiveSite;
	jobId: string;
	url: string;
	published: { version: number; etag: string; staticFilenames: string[] };
	expectedActiveVersion: number | null;
	firstPublication: boolean;
	record: RecordDeployPhase;
	setFailureDetails: (details: Record<string, unknown>) => void;
}) {
	const orgSlug = site.slug;
	const signal = AbortSignal.timeout(firstPublication ? 90_000 : 50_000);
	const publicRoute = await getCmsPublicBuildRoute(coreQueryDb(env), orgSlug);
	const probe = await probeCmsDeploy({
		url: `${url}${publicRoute?.publicPathPrefix ?? ""}`,
		publicUrl: publicRoute
			? `${publicRoute.publicSiteUrl.replace(/\/$/, "")}${publicRoute.publicPathPrefix ?? ""}`
			: undefined,
		fetcher: env.CMS_DISPATCH
			? env.CMS_DISPATCH.fetch.bind(env.CMS_DISPATCH)
			: undefined,
		version: published.version,
		etag: published.etag,
		staticFilenames: published.staticFilenames,
		jobId,
		signal,
	});
	const { response: res, probeUrl } = probe;
	if (probe.code)
		setFailureDetails({
			phase: "health-check",
			code: probe.code,
			retryable: probe.retryable,
			rollback: "not_available",
			correlationId: jobId,
			...(probe.probeTarget ? { probeTarget: probe.probeTarget } : {}),
			...(probe.probeError ? { probeError: probe.probeError } : {}),
		});

	if (res.status !== 200) {
		// Native first-start migration contention may return 503; the
		// bounded probe deadline becomes 504. Throw only these transient
		// outcomes so Workflow retries this read-only step once. Other
		// HTTP failures remain terminal, including 500 and 404.
		if (firstPublication && (res.status === 503 || res.status === 504)) {
			await record(
				"health-check",
				"running",
				"Native initialization probe unavailable",
				{ status: res.status, probeUrl },
			);
			throw new Error(
				`Initial health probe unavailable (HTTP ${res.status}). Probe: ${probeUrl}`,
			);
		}
		// Rollback: deactivate new version and reactivate previous version.
		if (published.version > 1) {
			const prevVersion = expectedActiveVersion;
			if (prevVersion === null) {
				await record(
					"health-check",
					"failed",
					"Health check failed; no prior bundle exists for rollback",
					{ status: res.status, probeUrl },
				);
				return { ok: false, status: res.status, probeUrl };
			}
			const rollback = await rollbackCmsTenantBundle(
				coreQueryDb(env),
				env.BUNDLES_BUCKET,
				{
					site,
					failedVersion: published.version,
					previousVersion: prevVersion,
				},
			).catch((error: unknown) => ({
				rolledBack: false,
				error: errorMessage(error),
			}));
			if (!rollback.rolledBack) {
				await record(
					"health-check",
					"failed",
					rollback.error ??
						"Health check failed; rollback skipped because bundle activation changed",
					{
						status: res.status,
						rollbackConflict: !rollback.error,
						rollbackError: rollback.error,
						probeUrl,
					},
				);
				return {
					ok: false,
					status: res.status,
					probeUrl,
					rollbackConflict: !rollback.error,
					rollbackError: rollback.error,
				};
			}
			await record(
				"health-check",
				"failed",
				"Health check failed; rolled back",
				{
					status: res.status,
					rolledBackTo: prevVersion,
					probeUrl,
				},
			);
			return {
				ok: false,
				status: res.status,
				probeUrl,
				rolledBackTo: prevVersion,
			};
		}
		await record(
			"health-check",
			"failed",
			"Health check failed; no prior version",
			{
				status: res.status,
				probeUrl,
			},
		);
		return { ok: false, status: res.status, probeUrl };
	}
	const versions = await listTenantBundleVersions(
		{ platformDb: coreQueryDb(env), bundlesBucket: env.BUNDLES_BUCKET },
		orgSlug,
	);
	const active = versions.filter((version) => version.isActive);
	if (
		active.length !== 1 ||
		active[0]?.version !== published.version ||
		active[0]?.etag !== published.etag
	) {
		setFailureDetails({
			phase: "health-check",
			code: "ACTIVATION_CHANGED",
			retryable: false,
			rollback: "conflict",
			correlationId: jobId,
		});
		await record(
			"health-check",
			"failed",
			"Bundle activation changed during health check",
			{ status: 409, rollbackConflict: true },
		);
		return { ok: false, status: 409, probeUrl, rollbackConflict: true };
	}
	await record("health-check", "complete", "Live bundle responded", {
		status: res.status,
		probeUrl,
	});
	return { ok: true, status: res.status, probeUrl };
}
