import type {
	kernelWakeQueue,
	tediArtifacts,
} from "../../schema/cognitive-runtime";
import type {
	KernelRequestRow,
	kernelRequestEvents,
} from "../../schema/kernel-requests";

export type HomeRequestEvent = typeof kernelRequestEvents.$inferSelect;
export type HomeWake = typeof kernelWakeQueue.$inferSelect;

/** What the pilot shows of an artifact: where it is, never how it may be derived. */
export type HomeArtifactRef = Pick<
	typeof tediArtifacts.$inferSelect,
	| "id"
	| "tediId"
	| "runId"
	| "kind"
	| "name"
	| "mimeType"
	| "uri"
	| "sizeBytes"
	| "contentDigest"
	| "publicationState"
	| "createdAt"
>;

export interface HomeRequestView {
	request: KernelRequestRow;
	events: HomeRequestEvent[];
	/** Entries not yet acknowledged, oldest first, so a replay sees the same order. */
	pendingWakes: HomeWake[];
	artifacts: HomeArtifactRef[];
}

export interface HomeAccessError {
	code: "NOT_FOUND" | "FORBIDDEN";
	message: string;
}

export type HomeResult<T> = { ok: T } | { error: HomeAccessError };

/** `actorUserId` must be an organization member the caller already verified. */
export interface HomeRequestInput {
	orgId: string;
	actorUserId: string;
	requestId: string;
}

export interface OrganizationHomeRuntime {
	organizationHomeRead(
		input: HomeRequestInput,
	): Promise<HomeResult<HomeRequestView>>;
	organizationHomeAckWake(
		input: HomeRequestInput & { wakeId: string; ackedAt: string },
	): Promise<HomeResult<{ wake: HomeWake; replayed: boolean }>>;
	organizationHomeArtifact(
		input: HomeRequestInput & { artifactId: string },
	): Promise<HomeResult<HomeArtifactRef>>;
}
