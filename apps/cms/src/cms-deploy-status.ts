import { coreQueryDb } from "@tedix/db/core-store/scope";
import { listTenantBundleVersions } from "@tedix/provisioning/cms";
import { serializeException } from "@tedix/worker-kit/logger";
import type { DeployConfig } from "./agent/deploy";
import {
	type DeployStatusSnapshot,
	deployStatusKey,
} from "./agent/deploy-status";
import {
	deployFailureNextStep,
	safeDeployDetails,
	safeDeployMessage,
} from "./agent/deploy-status-safety";
import {
	type ImageGenerationStatusSnapshot,
	imageGenerationStatusKey,
} from "./agent/image-generation-status";
import type { DeployStatus } from "./agent/tools-shared";
import { cmsPlatformHosts } from "./platform-hosts";
import type { AppBindings, AppEnv } from "./types";

export function parseCmsServiceKeys(
	raw: string | undefined,
): Record<string, string> {
	if (!raw) return {};
	try {
		const keys: unknown = JSON.parse(raw);
		if (keys === null || typeof keys !== "object" || Array.isArray(keys))
			return {};
		return Object.fromEntries(
			Object.entries(keys).filter(([, value]) => typeof value === "string"),
		);
	} catch {
		return {};
	}
}

export function getPreviewHostname(env: AppEnv["Bindings"]): string {
	if (env.ENVIRONMENT === "development") return "localhost:3013";
	return cmsPlatformHosts(env).siteBuilderHostname;
}

export function buildDeployConfig(env: AppEnv["Bindings"]): DeployConfig {
	return {
		environment:
			(env.ENVIRONMENT as DeployConfig["environment"]) || "production",
	};
}

export async function mapWorkflowStatus(
	env: AppBindings,
	jobId: string,
	orgSlug: string,
): Promise<DeployStatus> {
	try {
		const instance = await env.DEPLOY_WORKFLOW.get(jobId);
		const raw = await instance.status();
		const status = raw.status as string;

		const mapped: DeployStatus["status"] =
			status === "queued"
				? "queued"
				: status === "running"
					? "running"
					: status === "complete"
						? "complete"
						: status === "errored"
							? "errored"
							: status === "terminated"
								? "terminated"
								: status === "paused"
									? "paused"
									: status === "waiting" || status === "waitingForEvent"
										? "running"
										: "unknown";

		const result: DeployStatus = { status: mapped, jobId };
		const snapshotObj = await env.SITE_BUILDER_STORAGE.get(
			deployStatusKey(jobId),
		);
		if (snapshotObj) {
			try {
				const snapshot = (await snapshotObj.json()) as DeployStatusSnapshot;
				result.phase = snapshot.phase;
				result.message = safeDeployMessage(snapshot.status, snapshot.message);
				result.updatedAt = snapshot.updatedAt;
				result.history = snapshot.history.map((entry) => ({
					...entry,
					message: safeDeployMessage(entry.status, entry.message),
					details: safeDeployDetails(entry.details),
				}));
				result.details = safeDeployDetails(snapshot.details);
			} catch {
				// Best-effort observability only. Workflow status remains authoritative.
			}
		}
		if (
			mapped === "complete" &&
			(raw.output as { candidateId?: string } | undefined)?.candidateId
		)
			return result;
		if (mapped === "complete" && raw.output) {
			const output = raw.output as {
				version: number;
				url: string;
				etag?: string;
			};
			let versions;
			try {
				versions = await listTenantBundleVersions(
					{ platformDb: coreQueryDb(env), bundlesBucket: env.BUNDLES_BUCKET },
					orgSlug,
				);
			} catch {
				result.message =
					"Deployment completed; activation could not be verified";
				return result;
			}
			const active = versions.filter((version) => version.isActive);
			const rolledBack = result.history?.some(
				(entry) =>
					entry.phase === "health-check" &&
					entry.status === "failed" &&
					typeof entry.details?.rolledBackTo === "number",
			);
			if (
				rolledBack ||
				active.length !== 1 ||
				(active[0]?.version ?? 0) < output.version ||
				(active[0]?.version === output.version &&
					output.etag !== undefined &&
					active[0]?.etag !== output.etag)
			) {
				result.status = "failed";
				result.message =
					"Published bundle is not active; deployment failed or rolled back";
			} else {
				result.output = { version: output.version, url: output.url };
				if (active[0]!.version > output.version)
					result.message = `Deployment completed; superseded by active v${active[0]!.version}`;
			}
			result.details = {
				...result.details,
				activeVersion: active[0]?.version ?? null,
			};
		}
		if (mapped === "errored" && raw.error) {
			result.error =
				deployFailureNextStep(result.details) ??
				"Deploy failed; inspect server logs";
		}
		return result;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		// Workflow.get() throws if instance doesn't exist
		if (msg.toLowerCase().includes("not found")) {
			return { status: "unknown", jobId, error: "Job not found" };
		}
		return {
			status: "failed",
			jobId,
			error: "Deploy status unavailable; inspect server logs",
		};
	}
}

export async function mapImageGenerationStatus(
	env: AppBindings,
	jobId: string,
	canReadOrg: (orgSlug: string) => boolean | Promise<boolean>,
): Promise<
	| ImageGenerationStatusSnapshot
	| { status: string; jobId: string; error?: string }
> {
	const notFound = { status: "unknown", jobId };
	try {
		const snapshotObj = await env.SITE_BUILDER_STORAGE.get(
			imageGenerationStatusKey(jobId),
		);
		if (!snapshotObj) return notFound;

		const snapshot =
			(await snapshotObj.json()) as ImageGenerationStatusSnapshot;
		if (
			typeof snapshot?.orgSlug !== "string" ||
			!snapshot.orgSlug ||
			!(await canReadOrg(snapshot.orgSlug))
		) {
			return notFound;
		}

		const instance = await env.IMAGE_GENERATION_WORKFLOW.get(jobId);
		const raw = await instance.status();
		const failureMessage = "Image generation failed";
		// Older snapshots copied the provider exception into failed phase messages.
		snapshot.history = snapshot.history.map((entry) =>
			entry.status === "failed" ? { ...entry, message: failureMessage } : entry,
		);
		if (raw.status === "errored" && raw.error) {
			console.error("Image generation workflow failed", {
				jobId,
				exception: serializeException(raw.error),
			});
		}
		if (raw.status === "errored" || snapshot.status === "failed") {
			return {
				...snapshot,
				status: "failed",
				message: failureMessage,
				error: failureMessage,
			};
		}
		return snapshot;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		if (msg.toLowerCase().includes("not found")) return notFound;
		return {
			status: "failed",
			jobId,
			error: "Image generation status unavailable",
		};
	}
}
