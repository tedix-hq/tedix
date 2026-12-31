import type { ExactCmsActiveSite } from "./cms-restore-permit";
import { cmsDeployWorkflowInstanceId } from "./deploy-admission";
import { safeDeployDetails, safeDeployMessage } from "./deploy-status-safety";

export type RecordDeployPhase = (
	phase: string,
	status: DeployPhaseState,
	message?: string,
	details?: Record<string, unknown>,
) => Promise<void>;

export type DeployPhaseState = "queued" | "running" | "complete" | "failed";

export interface DeployPhaseEvent {
	phase: string;
	status: DeployPhaseState;
	message?: string;
	timestamp: string;
	details?: Record<string, unknown>;
}

export interface DeployStatusSnapshot {
	jobId: string;
	orgSlug: string;
	phase: string;
	status: DeployPhaseState;
	message?: string;
	updatedAt: string;
	history: DeployPhaseEvent[];
	details?: Record<string, unknown>;
}

export function deployStatusKey(jobId: string): string {
	return `themes/deploy-status/${jobId}.json`;
}

export async function recordDeployPhase(
	storage: R2Bucket,
	event: {
		jobId: string;
		orgSlug: string;
		phase: string;
		status: DeployPhaseState;
		message?: string;
		details?: Record<string, unknown>;
	},
): Promise<void> {
	const timestamp = new Date().toISOString();
	const priorObj = await storage.get(deployStatusKey(event.jobId));
	let history: DeployPhaseEvent[] = [];
	let priorFailure: Record<string, unknown> | undefined;
	if (priorObj) {
		try {
			const prior = (await priorObj.json()) as Partial<DeployStatusSnapshot>;
			if (prior.status === "failed" && event.phase === "failed")
				priorFailure = safeDeployDetails(prior.details);
			if (Array.isArray(prior.history)) {
				history = prior.history.map((previous) => ({
					...previous,
					message: safeDeployMessage(previous.status, previous.message),
					details: safeDeployDetails(previous.details),
				}));
			}
		} catch {
			history = [];
		}
	}

	const entry: DeployPhaseEvent = {
		phase: event.phase,
		status: event.status,
		message: safeDeployMessage(event.status, event.message),
		timestamp,
		details: safeDeployDetails({ ...event.details, ...priorFailure }),
	};
	history.push(entry);

	const snapshot: DeployStatusSnapshot = {
		jobId: event.jobId,
		orgSlug: event.orgSlug,
		phase: event.phase,
		status: event.status,
		message: entry.message,
		updatedAt: timestamp,
		history: history.slice(-80),
		details: entry.details,
	};
	await storage.put(deployStatusKey(event.jobId), JSON.stringify(snapshot));
}

/** A first version that failed its health check stays active; nothing healthy is lost by replacing it. */
export async function activeVersionFailedHealthCheck(
	storage: R2Bucket,
	site: ExactCmsActiveSite,
	activeVersion: number,
): Promise<boolean> {
	const receipt = await storage.get(
		deployStatusKey(
			cmsDeployWorkflowInstanceId(
				site.siteId,
				site.slug,
				activeVersion,
				site.restoreEpoch,
			),
		),
	);
	if (!receipt) return false;
	const { status, details } = (await receipt.json()) as DeployStatusSnapshot;
	return status === "failed" && details?.phase === "health-check";
}
