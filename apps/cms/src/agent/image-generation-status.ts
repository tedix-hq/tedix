import type { ImageGenerationResult } from "./image-generation-types";

export type ImageGenerationStatusValue =
	| "queued"
	| "running"
	| "complete"
	| "failed";

export interface ImageGenerationPhaseEvent {
	phase: string;
	status: ImageGenerationStatusValue;
	message?: string;
	timestamp: string;
	details?: Record<string, unknown>;
}

export interface ImageGenerationStatusSnapshot {
	jobId: string;
	orgSlug: string;
	phase: string;
	status: ImageGenerationStatusValue;
	message?: string;
	updatedAt: string;
	history: ImageGenerationPhaseEvent[];
	details?: Record<string, unknown>;
	result?: ImageGenerationResult;
	error?: string;
}

export function imageGenerationStatusKey(jobId: string): string {
	return `media/image-generation-status/${jobId}.json`;
}

export async function recordImagePhase(
	storage: R2Bucket,
	event: {
		jobId: string;
		orgSlug: string;
		phase: string;
		status: ImageGenerationStatusValue;
		message?: string;
		details?: Record<string, unknown>;
		result?: ImageGenerationResult;
		error?: string;
	},
): Promise<void> {
	const timestamp = new Date().toISOString();
	const priorObj = await storage.get(imageGenerationStatusKey(event.jobId));
	let history: ImageGenerationPhaseEvent[] = [];
	if (priorObj) {
		try {
			const prior =
				(await priorObj.json()) as Partial<ImageGenerationStatusSnapshot>;
			if (Array.isArray(prior.history)) history = prior.history;
		} catch {
			history = [];
		}
	}

	const entry: ImageGenerationPhaseEvent = {
		phase: event.phase,
		status: event.status,
		message: event.message,
		timestamp,
		details: event.details,
	};
	history.push(entry);

	const snapshot: ImageGenerationStatusSnapshot = {
		jobId: event.jobId,
		orgSlug: event.orgSlug,
		phase: event.phase,
		status: event.status,
		message: event.message,
		updatedAt: timestamp,
		history: history.slice(-80),
		details: event.details,
		result: event.result,
		error: event.error,
	};
	await storage.put(
		imageGenerationStatusKey(event.jobId),
		JSON.stringify(snapshot),
	);
}
