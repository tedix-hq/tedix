import type { DbQueryClient } from "@tedix/db/query-client";
import {
	createTediBodyGenerationCredential,
	type TediBodyGenerationCredential,
	type TediBodyGenerationStatus,
	type TediBodyKind,
	verifyTediBodyGenerationToken,
} from "@tedix/auth/tedi-body-generation";
import {
	armRuntimeBodyGeneration,
	type RuntimeBodyGenerationRecord as DbRuntimeBodyGenerationRecord,
	type RuntimeBodyGenerationRow as GenerationRow,
	readRuntimeBodyGeneration,
	terminateRuntimeBodyGeneration,
	touchRuntimeBodyGenerationHeartbeat,
	updateRuntimeBodyGenerationStatus,
} from "@tedix/db/queries/runtime-body-generations";
export const BODY_GENERATION_TOKEN_HEADER = "X-Tedix-Body-Generation-Token";
export const BODY_GENERATION_ID_HEADER = "X-Tedix-Body-Generation-Id";

const DEFAULT_BODY_GENERATION_TTL_MS = 10 * 60 * 1000;
const MAX_GENERATION_CACHE_ENTRIES = 512;
const GENERATION_CACHE_SWEEP_INTERVAL_MS = 60 * 1000;
const generationCache = new Map<string, RuntimeBodyGeneration>();
let lastGenerationCacheSweepMs = 0;

export type RuntimeBodyGenerationRecord = DbRuntimeBodyGenerationRecord;

export interface RuntimeBodyGeneration extends Omit<
	TediBodyGenerationCredential,
	"token"
> {
	bodyKind: TediBodyKind;
	externalId: string;
	issuedAt: string;
	status: TediBodyGenerationStatus;
	tediId: string;
	token?: string;
	trackingEnabled: boolean;
}

export interface RuntimeBodyStatus {
	externalId: string;
	generationId: string;
	status: TediBodyGenerationStatus;
	trackingEnabled: boolean;
}

export type TediGenerationDb = DbQueryClient;

function nowIso(now = new Date()): string {
	return now.toISOString();
}

function generationCacheKey(record: RuntimeBodyGenerationRecord): string {
	return `${record.kind}:${record.id}`;
}

function generationExpiresAtMs(generation: RuntimeBodyGeneration): number {
	return new Date(generation.tokenExpiresAt).getTime();
}

function isUnexpired(
	value: string | null | undefined,
	now = new Date(),
): boolean {
	if (!value) return false;
	const expiresAt = new Date(value).getTime();
	return Number.isFinite(expiresAt) && expiresAt > now.getTime();
}

function sweepGenerationCache(nowMs = Date.now(), force = false): void {
	if (
		!force &&
		nowMs - lastGenerationCacheSweepMs < GENERATION_CACHE_SWEEP_INTERVAL_MS &&
		generationCache.size <= MAX_GENERATION_CACHE_ENTRIES
	) {
		return;
	}
	lastGenerationCacheSweepMs = nowMs;
	for (const [key, generation] of generationCache) {
		const expiresAt = generationExpiresAtMs(generation);
		if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) {
			generationCache.delete(key);
		}
	}
	if (generationCache.size <= MAX_GENERATION_CACHE_ENTRIES) return;
	const oldest = [...generationCache.entries()].sort(
		([, a], [, b]) => generationExpiresAtMs(a) - generationExpiresAtMs(b),
	);
	for (const [key] of oldest.slice(
		0,
		generationCache.size - MAX_GENERATION_CACHE_ENTRIES,
	)) {
		generationCache.delete(key);
	}
}

function getCachedGeneration(
	key: string,
	options: { requireToken?: boolean } = {},
): RuntimeBodyGeneration | null {
	sweepGenerationCache();
	const cached = generationCache.get(key);
	if (!cached) return null;
	if (!isUnexpired(cached.tokenExpiresAt)) {
		generationCache.delete(key);
		return null;
	}
	if (options.requireToken && !cached.token) return null;
	return cached;
}

function setCachedGeneration(
	key: string,
	generation: RuntimeBodyGeneration,
): void {
	sweepGenerationCache();
	generationCache.set(key, generation);
	sweepGenerationCache(
		Date.now(),
		generationCache.size > MAX_GENERATION_CACHE_ENTRIES,
	);
}

function isReusableGeneration(
	row: GenerationRow | null | undefined,
	now = new Date(),
): row is GenerationRow & {
	bodyGenerationId: string;
	bodyGenerationTokenHash: string;
	bodyGenerationTokenExpiresAt: string;
} {
	return Boolean(
		row?.bodyGenerationId &&
		row.bodyGenerationTokenHash &&
		isUnexpired(row.bodyGenerationTokenExpiresAt, now) &&
		row.bodyGenerationStatus !== "failed" &&
		row.bodyGenerationStatus !== "terminated" &&
		row.bodyGenerationStatus !== "expired",
	);
}

function applyGenerationRow(
	generation: RuntimeBodyGeneration,
	row: GenerationRow & {
		bodyGenerationId: string;
		bodyGenerationTokenHash: string;
		bodyGenerationTokenExpiresAt: string;
	},
): RuntimeBodyGeneration {
	generation.bodyKind = row.bodyGenerationKind ?? generation.bodyKind;
	generation.externalId = row.bodyGenerationExternalId ?? generation.externalId;
	generation.status = row.bodyGenerationStatus ?? generation.status;
	generation.tokenHash = row.bodyGenerationTokenHash;
	generation.tokenExpiresAt = row.bodyGenerationTokenExpiresAt;
	generation.trackingEnabled = true;
	return generation;
}

// Database errors can include SQL and bound values. Log only the failed step.
async function trackGeneration<T>(
	operation: "read" | "arm" | "update_status" | "heartbeat" | "terminate",
	query: () => Promise<T>,
): Promise<T | undefined> {
	try {
		return await query();
	} catch {
		console.warn("[runtime-body] generation store operation failed", {
			operation,
			reason: "store_query_failed",
		});
	}
}

function readGenerationRow(
	db: TediGenerationDb,
	record: RuntimeBodyGenerationRecord,
) {
	return trackGeneration("read", () => readRuntimeBodyGeneration(db, record));
}

async function armGenerationRecord(
	db: TediGenerationDb,
	record: RuntimeBodyGenerationRecord,
	generation: RuntimeBodyGeneration,
	expectedGenerationId?: string | null,
): Promise<boolean> {
	return (
		(await trackGeneration("arm", () =>
			armRuntimeBodyGeneration(
				db,
				record,
				generation,
				nowIso(),
				expectedGenerationId,
			),
		)) ?? false
	);
}

export async function verifyArmedBodyGeneration(
	db: TediGenerationDb,
	input: {
		record?: RuntimeBodyGenerationRecord;
		tediId?: string;
		generationId: string | null | undefined;
		token: string | null | undefined;
		now?: Date;
	},
): Promise<boolean | undefined> {
	if (!input.generationId) return false;
	const record =
		input.record ??
		(input.tediId
			? ({ kind: "tedi", id: input.tediId, tediId: input.tediId } as const)
			: null);
	if (!record) return false;
	const row = await readGenerationRow(db, record);
	if (row === undefined) return undefined;
	if (!row || row.bodyGenerationId !== input.generationId) return false;
	return verifyTediBodyGenerationToken({
		expectedHash: row.bodyGenerationTokenHash,
		now: input.now,
		token: input.token,
		tokenExpiresAt: row.bodyGenerationTokenExpiresAt,
	});
}

export function attachBodyGenerationHeaders(
	headers: Headers,
	generation: RuntimeBodyGeneration | null,
): Headers {
	if (
		generation?.trackingEnabled &&
		generation.token &&
		isUnexpired(generation.tokenExpiresAt)
	) {
		headers.set(BODY_GENERATION_ID_HEADER, generation.generationId);
		headers.set(BODY_GENERATION_TOKEN_HEADER, generation.token);
	} else {
		headers.delete(BODY_GENERATION_ID_HEADER);
		headers.delete(BODY_GENERATION_TOKEN_HEADER);
	}
	return headers;
}

export function attachBodyGenerationSecrets<
	T extends { secrets: Record<string, string | undefined> },
>(tediConfig: T, generation: RuntimeBodyGeneration): T {
	if (!generation.trackingEnabled || !generation.token) return tediConfig;
	tediConfig.secrets.TEDIX_BODY_GENERATION_ID = generation.generationId;
	tediConfig.secrets.TEDIX_BODY_GENERATION_TOKEN = generation.token;
	tediConfig.secrets.TEDIX_BODY_GENERATION_EXPIRES_AT =
		generation.tokenExpiresAt;
	return tediConfig;
}

async function createGeneration(params: {
	bodyKind: TediBodyKind;
	externalId: string;
	record: RuntimeBodyGenerationRecord;
	tokenTtlMs?: number;
}): Promise<RuntimeBodyGeneration> {
	const now = new Date();
	const credential = await createTediBodyGenerationCredential({
		now,
		tokenTtlMs: params.tokenTtlMs ?? DEFAULT_BODY_GENERATION_TTL_MS,
	});
	return {
		...credential,
		bodyKind: params.bodyKind,
		externalId: params.externalId,
		issuedAt: nowIso(now),
		status: "armed",
		tediId: params.record.tediId,
		trackingEnabled: false,
	};
}

export class RuntimeGeneration {
	protected generation: RuntimeBodyGeneration | null = null;

	constructor(
		protected readonly params: {
			bodyKind: TediBodyKind;
			db: TediGenerationDb;
			externalId: string;
			record: RuntimeBodyGenerationRecord;
			tokenTtlMs?: number;
		},
	) {}

	protected get cacheKey(): string {
		return generationCacheKey(this.params.record);
	}

	protected async readReusableGeneration(): Promise<RuntimeBodyGeneration | null> {
		const cached = getCachedGeneration(this.cacheKey);
		if (cached) return cached;

		const row = await readGenerationRow(this.params.db, this.params.record);
		if (!isReusableGeneration(row)) return null;
		return {
			bodyKind: row.bodyGenerationKind ?? this.params.bodyKind,
			externalId: row.bodyGenerationExternalId ?? this.params.externalId,
			generationId: row.bodyGenerationId,
			issuedAt: row.bodyGenerationHeartbeatAt ?? nowIso(),
			status: row.bodyGenerationStatus ?? "armed",
			tediId: this.params.record.tediId,
			tokenHash: row.bodyGenerationTokenHash,
			tokenExpiresAt: row.bodyGenerationTokenExpiresAt,
			trackingEnabled: true,
		};
	}

	protected invalidateGeneration(generation: RuntimeBodyGeneration): void {
		if (this.generation === generation) this.generation = null;
		generationCache.delete(this.cacheKey);
	}

	protected async refreshTrackingFromStore(
		generation: RuntimeBodyGeneration,
	): Promise<RuntimeBodyGeneration | null | undefined> {
		const row = await readGenerationRow(this.params.db, this.params.record);
		if (row === undefined) return undefined;
		if (
			!isReusableGeneration(row) ||
			row.bodyGenerationId !== generation.generationId ||
			row.bodyGenerationTokenHash !== generation.tokenHash
		) {
			return null;
		}
		return applyGenerationRow(generation, row);
	}

	protected async validateGenerationForReuse(
		generation: RuntimeBodyGeneration,
		options: { requireToken?: boolean },
	): Promise<RuntimeBodyGeneration | null> {
		if (options.requireToken && !generation.token) return null;
		if (!isUnexpired(generation.tokenExpiresAt)) return null;
		if (!options.requireToken) return generation;
		const current = await this.refreshTrackingFromStore(generation);
		if (current === undefined) {
			return { ...generation, token: undefined, trackingEnabled: false };
		}
		if (!current) {
			this.invalidateGeneration(generation);
			return null;
		}
		setCachedGeneration(this.cacheKey, current);
		return current;
	}

	protected async existingGeneration(): Promise<RuntimeBodyGeneration | null> {
		if (this.generation && isUnexpired(this.generation.tokenExpiresAt)) {
			return this.generation;
		}
		const reusable = await this.readReusableGeneration();
		if (reusable) this.generation = reusable;
		return reusable;
	}

	async arm(
		options: { requireToken?: boolean } = {},
	): Promise<RuntimeBodyGeneration> {
		const candidate =
			getCachedGeneration(this.cacheKey, options) ?? this.generation;
		if (candidate) {
			const reusable = await this.validateGenerationForReuse(
				candidate,
				options,
			);
			if (reusable) {
				if (reusable.trackingEnabled) this.generation = reusable;
				return reusable;
			}
		}
		if (!options.requireToken) {
			const reusable = await this.readReusableGeneration();
			if (reusable) {
				this.generation = reusable;
				return reusable;
			}
		}

		const generation = await createGeneration(this.params);
		generation.trackingEnabled = await armGenerationRecord(
			this.params.db,
			this.params.record,
			generation,
		);
		if (generation.trackingEnabled) {
			this.generation = generation;
			setCachedGeneration(this.cacheKey, generation);
		}
		return generation;
	}

	protected async markStatus(
		status: TediBodyGenerationStatus,
		generation?: RuntimeBodyGeneration,
	): Promise<RuntimeBodyStatus> {
		generation ??= await this.arm();
		const { externalId, generationId } = generation;
		const trackingEnabled =
			generation.trackingEnabled &&
			((await trackGeneration("update_status", () =>
				updateRuntimeBodyGenerationStatus(this.params.db, this.params.record, {
					externalId,
					generationId,
					status,
					at: nowIso(),
				}),
			)) ??
				false);
		if (trackingEnabled) {
			generation.status = status;
			setCachedGeneration(this.cacheKey, generation);
		} else {
			this.invalidateGeneration(generation);
		}
		return { externalId, generationId, status, trackingEnabled };
	}

	async heartbeat(): Promise<RuntimeBodyStatus> {
		const generation = await this.existingGeneration();
		if (!generation) {
			return {
				externalId: this.params.externalId,
				generationId: "",
				status: "ready",
				trackingEnabled: false,
			};
		}
		const trackingEnabled =
			generation.trackingEnabled &&
			((await trackGeneration("heartbeat", () =>
				touchRuntimeBodyGenerationHeartbeat(
					this.params.db,
					this.params.record,
					{
						externalId: generation.externalId,
						generationId: generation.generationId,
						at: nowIso(),
					},
				),
			)) ??
				false);
		return {
			externalId: generation.externalId,
			generationId: generation.generationId,
			status: generation.status,
			trackingEnabled,
		};
	}

	async status(
		status: TediBodyGenerationStatus = "ready",
	): Promise<RuntimeBodyStatus> {
		return this.markStatus(status);
	}

	async terminateGeneration(_reason?: string): Promise<void> {
		const generation = await this.arm();
		if (generation.trackingEnabled) {
			await trackGeneration("terminate", () =>
				terminateRuntimeBodyGeneration(this.params.db, this.params.record, {
					generationId: generation.generationId,
					at: nowIso(),
				}),
			);
		}
		this.invalidateGeneration(generation);
	}
}

export async function armAgentGeneration(params: {
	db: TediGenerationDb;
	externalId: string;
	record: Extract<RuntimeBodyGenerationRecord, { kind: "tedi" }>;
}): Promise<RuntimeBodyGeneration | null> {
	const { db, record } = params;
	const row = await readGenerationRow(db, record);
	if (!row) return null;
	const cacheKey = generationCacheKey(record);
	if (row.bodyGenerationKind === "agent" && isReusableGeneration(row)) {
		// A cold isolate has no plaintext token. Leave the live generation
		// in place so another isolate can still present its proof.
		const cached = getCachedGeneration(cacheKey, { requireToken: true });
		return cached?.generationId === row.bodyGenerationId &&
			cached.tokenHash === row.bodyGenerationTokenHash
			? applyGenerationRow(cached, row)
			: null;
	}

	const generation = await createGeneration({ ...params, bodyKind: "agent" });
	// If another request has already armed a replacement, this token was
	// never current and must not be sent to the runtime.
	generation.trackingEnabled = await armGenerationRecord(
		db,
		record,
		generation,
		row.bodyGenerationId,
	);
	if (!generation.trackingEnabled) return null;
	setCachedGeneration(cacheKey, generation);
	return generation;
}
