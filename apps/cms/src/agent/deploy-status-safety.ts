import { PROBE_ERROR_KINDS, PROBE_TARGETS } from "./deploy-health";
import { DEPLOY_FAILURE_CODES } from "./deploy-failure";

const NUMERIC_DETAIL_KEYS = new Set([
	"copied",
	"blockVersion",
	"fileCount",
	"rolledBackTo",
	"skipped",
	"sourceFileCount",
	"staticCount",
	"staticSize",
	"status",
	"totalSize",
	"version",
]);

const BOOLEAN_DETAIL_KEYS = new Set([
	"firstVersion",
	"hit",
	"patched",
	"privacyBannerEnabled",
	"rollbackConflict",
	"retryable",
]);

/** Keep deploy progress useful without persisting arbitrary build or provider text. */
export function safeDeployDetails(
	details: Record<string, unknown> | undefined,
): Record<string, number | boolean | string> | undefined {
	if (!details) return undefined;
	const safe: Record<string, number | boolean | string> = {};
	for (const [key, value] of Object.entries(details)) {
		if (
			NUMERIC_DETAIL_KEYS.has(key) &&
			typeof value === "number" &&
			Number.isFinite(value)
		) {
			safe[key] = value;
		} else if (BOOLEAN_DETAIL_KEYS.has(key) && typeof value === "boolean") {
			safe[key] = value;
		} else if (
			typeof value === "string" &&
			((key === "blockType" && /^[a-zA-Z0-9_-]{1,128}$/.test(value)) ||
				(key === "probeTarget" &&
					(PROBE_TARGETS as readonly string[]).includes(value)) ||
				(key === "probeError" &&
					(PROBE_ERROR_KINDS as readonly string[]).includes(value)) ||
				(key === "code" &&
					(DEPLOY_FAILURE_CODES as readonly string[]).includes(value)) ||
				(key === "phase" &&
					[
						"preflight",
						"build-theme",
						"snapshot-theme",
						"publish-bundle",
						"health-check",
						"cleanup-staging",
						"cleanup-build-workspace",
					].includes(value)) ||
				(key === "rollback" &&
					[
						"not_required",
						"not_available",
						"succeeded",
						"conflict",
						"failed",
					].includes(value)) ||
				(key === "correlationId" && /^cms-[a-zA-Z0-9-]{1,180}$/.test(value)))
		)
			safe[key] = value;
	}
	return Object.keys(safe).length > 0 ? safe : undefined;
}

/** What a person can do next, chosen only from the recorded failure enums. */
export function deployFailureNextStep(
	details: Record<string, unknown> | undefined,
): string | undefined {
	if (details?.code === "THEME_SOURCE_UNAVAILABLE")
		return (
			"Nothing was deployed and the live site did not change. The builder no longer holds this site's theme, and deploying now would replace the live theme with the plain starter. " +
			"Commit the theme to the site's Artifacts repository and call theme_deploy with that sourceCommit, or ask Tedix support for help."
		);
	if (details?.firstVersion !== true) return undefined;
	const state =
		details.phase === "health-check"
			? "The site's first version was published but did not pass its health check. There is no earlier version to go back to, so its pages may show an error."
			: "The site's first version was not finished, so the site is not ready yet.";
	return (
		`${state} If you changed the theme, run theme_build and fix what it reports. ` +
		"Then call theme_deploy again with the same arguments. " +
		"If it fails again, send Tedix support this job ID."
	);
}

export function safeDeployMessage(
	status: string,
	message: string | undefined,
): string | undefined {
	return status === "failed" || status === "errored"
		? "Deploy failed; inspect server logs"
		: message;
}
