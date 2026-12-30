/** The wallet's D1 reads: pool snapshots and Work Item budgets, cached briefly. */

import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import type { getToolRunAllowance } from "@tedix/db/queries/billing/meters";
import { coreDb } from "@tedix/db/core-store/scope";
import {
	type CreditPoolSnapshot,
	getCreditPoolSnapshot,
} from "@tedix/db/queries/billing/credit-pool";
import {
	type CreditBudget,
	findSessionWorkItem,
	getCreditBudgetsForWorkItem,
} from "@tedix/db/queries/work-items/budgets";
import { coreStoreReady } from "./lib/core-store";

const SNAPSHOT_TTL_MS = 60_000;
const BUDGET_TTL_MS = 60_000;

export class WalletReads {
	readonly #env: CoreStoreEnv;
	readonly #sessionWork = new Map<
		string,
		{ workItemId: string | null; fetchedAt: number }
	>();
	readonly #budgetCache = new Map<
		string,
		{ budgets: CreditBudget[]; fetchedAt: number }
	>();
	readonly #snapshots = new Map<
		string,
		{ snapshot: CreditPoolSnapshot | null; fetchedAt: number }
	>();
	#allowance?: {
		key: string;
		fetchedAt: number;
		meter: Awaited<ReturnType<typeof getToolRunAllowance>>;
	};
	/** D1 reads in flight; concurrent cache misses share one. */
	readonly #loads = new Map<string, Promise<unknown>>();
	/** Bumped by each flush: a snapshot read before it must not be cached after it. */
	#flushes = 0;

	constructor(env: CoreStoreEnv) {
		this.#env = env;
	}

	storeReady(): boolean {
		return coreStoreReady(this.#env);
	}

	/** Forget cached pool snapshots: D1 now counts credits they missed. */
	dropSnapshots() {
		this.#snapshots.clear();
		this.#allowance = undefined;
		this.#flushes += 1;
	}

	/** Forget cached budgets: an envelope recorded a delivered alert. */
	dropBudgets() {
		this.#budgetCache.clear();
	}

	/** One D1 read per key at a time; later callers wait for the same result. */
	#once<T>(key: string, load: () => Promise<T>): Promise<T> {
		const running = this.#loads.get(key);
		if (running) return running as Promise<T>;
		const started = load().finally(() => this.#loads.delete(key));
		this.#loads.set(key, started);
		return started;
	}

	/** The Work Item's credit budgets, cached briefly; none without a Work Item. */
	async budgets(
		input: {
			organizationId: string;
			workItemId?: string | null;
			agentSessionId?: string | null;
		},
		nowMs: number,
	): Promise<{ workItemId: string | null; budgets: CreditBudget[] }> {
		if (!this.storeReady()) return { workItemId: null, budgets: [] };
		const db = coreDb(this.#env);
		let workItemId = input.workItemId ?? null;
		if (!workItemId && input.agentSessionId) {
			const known = this.#sessionWork.get(input.agentSessionId);
			if (known && nowMs - known.fetchedAt < BUDGET_TTL_MS)
				workItemId = known.workItemId;
			else {
				const sessionId = input.agentSessionId;
				workItemId = await this.#once(`session:${sessionId}`, () =>
					findSessionWorkItem(db, {
						orgId: input.organizationId,
						sessionId,
					}),
				);
				this.#sessionWork.set(input.agentSessionId, {
					workItemId,
					fetchedAt: nowMs,
				});
			}
		}
		if (!workItemId) return { workItemId: null, budgets: [] };
		const cached = this.#budgetCache.get(workItemId);
		if (cached && nowMs - cached.fetchedAt < BUDGET_TTL_MS)
			return { workItemId, budgets: cached.budgets };
		const id = workItemId;
		const budgets = await this.#once(`budgets:${id}`, () =>
			getCreditBudgetsForWorkItem(db, {
				orgId: input.organizationId,
				workItemId: id,
			}),
		);
		this.#budgetCache.set(workItemId, { budgets, fetchedAt: nowMs });
		return { workItemId, budgets };
	}

	get snapshotVersion(): number {
		return this.#flushes;
	}

	async toolRunAllowance(
		input: Parameters<typeof getToolRunAllowance>[1],
		nowMs: number,
	) {
		const key = JSON.stringify([
			this.#flushes,
			input.periodStart,
			input.periodEnd,
			input.pendingFlushId,
			input.usageResetThroughMs,
		]);
		const cached = this.#allowance;
		if (cached?.key === key && nowMs - cached.fetchedAt < SNAPSHOT_TTL_MS)
			return cached.meter;
		const meter = await this.#once(`allowance:${key}`, async () => {
			const { getToolRunAllowance } =
				await import("@tedix/db/queries/billing/meters");
			return getToolRunAllowance(coreDb(this.#env), input);
		});
		this.#allowance = { key, fetchedAt: nowMs, meter };
		return meter;
	}

	async snapshot(
		input: {
			organizationId: string;
			tediId: string | null;
			userId: string | null;
		},
		nowMs: number,
	): Promise<CreditPoolSnapshot | null> {
		const key = `${input.tediId ?? ""}|${input.userId ?? ""}`;
		const cached = this.#snapshots.get(key);
		if (
			cached &&
			nowMs - cached.fetchedAt < SNAPSHOT_TTL_MS &&
			(!cached.snapshot || nowMs < Date.parse(cached.snapshot.periodEnd))
		)
			return cached.snapshot;
		if (!this.storeReady()) return null;
		const flushes = this.#flushes;
		const snapshot = await this.#once(`snapshot:${flushes}:${key}`, () =>
			getCreditPoolSnapshot(coreDb(this.#env), {
				organizationId: input.organizationId,
				now: new Date(nowMs).toISOString(),
				subject: { tediId: input.tediId, userId: input.userId },
			}),
		);
		// A flush or cap update invalidated this read; admission needs current data.
		if (flushes !== this.#flushes) return this.snapshot(input, nowMs);
		this.#snapshots.set(key, { snapshot, fetchedAt: nowMs });
		return snapshot;
	}
}
