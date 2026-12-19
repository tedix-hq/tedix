/**
 * Gives a tedi a reflection turn for each of its chats with a person that
 * has gone quiet. Runs every ten minutes, including organization enrichment
 * at 04:10 UTC; see `services/tedi-memory-reflection`.
 */

import { coreDb } from "@tedix/db/core-store/scope";
import { type DbClient } from "@tedix/db/client";
import { listTediRuntimeEventsForRouter } from "@tedix/db/queries/tedi-runtime-events";
import {
	countReflectionTedis,
	listReflectionTedis,
} from "@tedix/db/queries/tedi-memory/reflection";
import type { TediHostEnv } from "../lib/platform-hosts";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import {
	deliverMemoryReflection,
	quietConversations,
	REFLECTION_LOOKBACK_MS,
	reflectionText,
} from "../services/tedi-memory-reflection";

const TEDIS_PER_TICK = 40;
const TICK_MS = 10 * 60_000;
const EVENTS_PER_TEDI = 80;
const RUN_BUDGET_MS = 30_000;
const ORGANIZATION_PAGE_SIZE = 50;

/**
 * One tick's slice of the tedis that reflection applies to. Each tick moves a
 * window of `TEDIS_PER_TICK` along the id-ordered list, wrapping at the end, so
 * every tedi comes up within ceil(total / TEDIS_PER_TICK) ticks. The window
 * position comes from the clock, so no state has to be stored between ticks.
 */
async function tedisForTick(db: DbClient, now: number) {
	const since = new Date(now - REFLECTION_LOOKBACK_MS).toISOString();
	const total = await countReflectionTedis(db, { since });
	if (total === 0) return [];
	const offset = (Math.floor(now / TICK_MS) * TEDIS_PER_TICK) % total;
	const page = await listReflectionTedis(db, {
		since,
		limit: TEDIS_PER_TICK,
		offset,
	});
	const wrapped = Math.min(TEDIS_PER_TICK - page.length, offset);
	if (wrapped <= 0) return page;
	return [
		...page,
		...(await listReflectionTedis(db, { since, limit: wrapped })),
	];
}

export async function reflectOnQuietConversations(input: {
	db: DbClient;
	env: TediHostEnv;
	send: (request: Request) => Promise<Response>;
	now: number;
}): Promise<Record<string, number>> {
	const { db, now } = input;
	const deadline = Date.now() + RUN_BUDGET_MS;
	const counts = { tedis: 0, turns: 0, deduplicated: 0, failed: 0 };
	const tedis = await tedisForTick(db, now);
	counts.tedis = tedis.length;
	for (const tedi of tedis) {
		if (Date.now() >= deadline) break;
		try {
			const events = await listTediRuntimeEventsForRouter(db, {
				organizationId: tedi.orgId,
				tediId: tedi.tediId,
				kinds: ["message.received", "message.completed"],
				// Older messages cannot make a chat quiet-but-recent; without the
				// bound the read walked ~12k of the tedi's events per call.
				since: new Date(now - REFLECTION_LOOKBACK_MS).toISOString(),
				order: "desc",
				limit: EVENTS_PER_TEDI,
			});
			for (const conversation of quietConversations(events, tedi.slug, now)) {
				const receipt = await deliverMemoryReflection({
					...input,
					...tedi,
					subject: `conversation:${conversation.conversationId}:${conversation.lastMessageAt}`,
					text: reflectionText("conversation", conversation.messages),
				});
				if (receipt.deduplicated) counts.deduplicated++;
				else counts.turns++;
			}
		} catch (error) {
			counts.failed++;
			console.warn("[tedi-memory-reflection] reflection failed", {
				tediId: tedi.tediId,
				exception: safeExceptionTopology(error),
			});
		}
	}
	return counts;
}

export async function dispatchTediMemoryReflection(
	env: CloudflareEnv,
	scheduledTime: number,
	runId: string,
): Promise<Record<string, number>> {
	const { fleetAuthorityIsEnabled } = await import("../lib/fleet-authority");
	const { PlatformCronPathError } = await import("./platform-cron-receipts");
	const counts: Record<string, number> = {};
	const errors: unknown[] = [];
	if (env.TEDI_SERVICE) {
		try {
			Object.assign(
				counts,
				await reflectOnQuietConversations({
					db: coreDb(env),
					env,
					send: (request) => env.TEDI_SERVICE.fetch(request),
					now: Math.max(scheduledTime, Date.now()),
				}),
			);
		} catch (error) {
			counts.conversationReflectionFailed = 1;
			errors.push(error);
		}
	}
	const at = new Date(scheduledTime);
	if (
		fleetAuthorityIsEnabled(env) &&
		at.getUTCHours() === 4 &&
		at.getUTCMinutes() === 10
	) {
		try {
			Object.assign(counts, await enrichMemory(env, runId));
		} catch (error) {
			counts.memoryEnrichmentFailed = 1;
			errors.push(error);
		}
	}
	if (errors.length)
		throw new PlatformCronPathError(
			errors,
			"Memory maintenance failed",
			counts,
		);
	return counts;
}

async function enrichMemory(
	env: CloudflareEnv,
	runId: string,
): Promise<Record<string, number>> {
	console.log(`[Scheduled] Starting MemoryReflectionWorkflow (${runId})`);
	const { listOrganizations } =
		await import("@tedix/db/queries/organizations/records");
	const { pruneExpiredFactRecall } =
		await import("@tedix/db/queries/memory-graph/hybrid-recall");
	const db = coreDb(env);

	let recallRowsPruned = 0;
	let organizationsDispatched = 0;
	let workflowDispatchFailed = 0;
	for (let offset = 0; ; offset += ORGANIZATION_PAGE_SIZE) {
		const orgs = await listOrganizations(db, {
			limit: ORGANIZATION_PAGE_SIZE,
			offset,
		});
		for (const org of orgs) {
			try {
				recallRowsPruned += await pruneExpiredFactRecall(db, {
					organizationId: org.id,
				});
			} catch (error) {
				console.warn("[Scheduled] Memory recall prune unavailable", {
					orgId: org.id,
					error: error instanceof Error ? error.name : "unknown",
				});
			}
			const id = `reflection-${org.id}-${runId}`;
			try {
				await env.MEMORY_REFLECTION_WORKFLOW.create({
					id,
					params: { organizationId: org.id, scope: "full" },
				});
				console.log(
					`[Scheduled] MemoryReflectionWorkflow started for org ${org.id}: ${id}`,
				);
			} catch (error) {
				if (
					!(error instanceof Error) ||
					!error.message.includes("(instance.already_exists)")
				) {
					workflowDispatchFailed++;
					console.warn("[Scheduled] Memory reflection dispatch failed", {
						orgId: org.id,
						exception: safeExceptionTopology(error),
					});
					continue;
				}
			}
			organizationsDispatched++;
		}
		if (orgs.length < ORGANIZATION_PAGE_SIZE) break;
	}

	return {
		recallRowsPruned,
		organizationsDispatched,
		workflowsDispatched: organizationsDispatched,
		workflowDispatchFailed,
	};
}
