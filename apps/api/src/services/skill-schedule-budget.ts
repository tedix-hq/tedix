import { isGovernedLearningSkillSlug } from "@tedix/api-contract/utils/governed-learning";
import type { DbClient } from "@tedix/db/client";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import { tediHost } from "../lib/platform-hosts";

/** How the tedi runtime reports its background inference lane on a probe. */
type TediBudgetStatus = {
	admissionClass?: "background" | "governed_learning";
	exhausted?: boolean;
	backgroundExhausted?: boolean;
	reason?: string | null;
	resetAt?: string;
	resetAtMs?: number;
};

export type ScheduledBudgetClass = "background" | "governed_learning";

export type TediBudgetProbeResult = {
	admissionClass: ScheduledBudgetClass;
	exhausted: boolean;
	reason: string | null;
	resetAt: string | null;
};

export function scheduledBudgetClassForSkillSlug(
	slug: string | null | undefined,
): ScheduledBudgetClass {
	return isGovernedLearningSkillSlug(slug) ? "governed_learning" : "background";
}

/**
 * Probe a tedi's inference budget via the TEDI_SERVICE binding. Cache results
 * per tedi and admission class for one scan. A missing slug or binding, a
 * non-2xx response, or an exception leaves the budget marked as not exhausted.
 */
export async function makeTediBudgetProbe(
	env: CloudflareEnv,
	db: DbClient,
): Promise<
	(
		tediId: string,
		admissionClass?: ScheduledBudgetClass,
	) => Promise<TediBudgetProbeResult>
> {
	const cache = new Map<string, TediBudgetProbeResult>();
	return async (
		tediId: string,
		admissionClass: ScheduledBudgetClass = "background",
	): Promise<TediBudgetProbeResult> => {
		const cacheKey = `${tediId}:${admissionClass}`;
		const cached = cache.get(cacheKey);
		if (cached !== undefined) return cached;
		let result: TediBudgetProbeResult = {
			admissionClass,
			exhausted: false,
			reason: null,
			resetAt: null,
		};
		try {
			const tedi = await getTediById(db, tediId);
			const slug = tedi?.slug;
			if (slug && env.TEDI_SERVICE) {
				const res = await env.TEDI_SERVICE.fetch(
					`https://${tediHost(env, slug)}/__admin/budget-status?admissionClass=${admissionClass}`,
					{
						method: "GET",
						signal: AbortSignal.timeout(5000),
						headers: {
							"X-Tedix-Host": tediHost(env, slug),
							"X-Service-Binding": "true",
						},
					},
				);
				if (res.ok) {
					const body = (await res.json()) as TediBudgetStatus;
					const exhausted =
						body.admissionClass === admissionClass
							? body.exhausted === true
							: admissionClass === "background" &&
								body.backgroundExhausted === true;
					const resetAt =
						typeof body.resetAt === "string"
							? body.resetAt
							: typeof body.resetAtMs === "number"
								? new Date(body.resetAtMs).toISOString()
								: null;
					result = {
						admissionClass,
						exhausted,
						reason:
							exhausted && typeof body.reason === "string"
								? body.reason
								: exhausted
									? `${admissionClass} inference budget exhausted`
									: null,
						resetAt,
					};
				}
			}
		} catch {
			// Fail-open: a probe failure must never block scheduled dispatch.
			result = {
				admissionClass,
				exhausted: false,
				reason: null,
				resetAt: null,
			};
		}
		cache.set(cacheKey, result);
		return result;
	};
}
