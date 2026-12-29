import { offeredInChat } from "@tedix/api-contract/schemas/model-catalog";
import {
	effectiveProviders,
	servesBackgroundModel,
} from "@tedix/api-contract/utils/runner-provider-resolution";
import { organizationModelCatalog } from "@tedix/api-contract/utils/runner-providers";
import { tedixCreditsOff } from "@tedix/api-contract/utils/runner-provider-order";
import { coreDb, withCoreStore } from "@tedix/db/core-store/scope";
import { getPublishedModelCatalog } from "@tedix/db/queries/model-catalog";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import {
	BRAIN_DIGEST_BILLING_DEFERRAL_KEY,
	type BrainDigestBillingDeferral,
	brainDigestBillingDeferral,
	isBrainDigestDeferred,
} from "./brain/brain-digest-deferral";
import type { BrainDigest } from "./brain/brain-digest-types";
import { compileBrainDigest } from "./brain/brain-digest";
import { auditRationaleCorpus } from "./brain/corpus-audit";
import { logTediSourceFailure } from "./context-failure-log";
import { observerCompletion } from "./observer-llm";
import type { RuntimeMemoryHost } from "./runtime-memory";

/**
 * Corpus-audit alarm. Computes rationale-corpus health telemetry
 * (`auditRationaleCorpus` from `brain/corpus-audit.ts` — the
 * single source shared with the context bridge) over the
 * tedi's completed rationale chain and logs the result as telemetry.
 *
 * Pure read: only `platform.getRationaleChain`. The container plugin persists
 * the result to `memory/corpus-audit.json`; the isolate has no workspace dir,
 * so it logs the stats (matching tedix-context's own console output). The
 * platform call is timeout-guarded (20s) so a hung upstream cannot wedge the
 * DO alarm. Fail-soft: errors never break chat; the next alarm retries.
 */
export async function onAuditCorpus(
	this: RuntimeMemoryHost,
	admittedRunId?: string,
): Promise<void> {
	try {
		await this.ensureIdentity();
		const nativePlatform = await this.getPlatformClient();
		const platform =
			nativePlatform &&
			(admittedRunId
				? this.admittedEffectPort(nativePlatform, admittedRunId)
				: nativePlatform);
		if (!platform) throw new Error("Maintenance platform is unavailable");
		const result = await Promise.race([
			auditRationaleCorpus(platform, 100),
			new Promise<never>((_, reject) =>
				setTimeout(
					() => reject(new Error("auditRationaleCorpus timed out")),
					20_000,
				),
			),
		]);
		console.log(
			`[isolate.corpus-audit] records=${result.totalRecords} ` +
				`complete=${Math.round(result.completionRate * 100)}% ` +
				`avgConfidence=${result.avgConfidence} ` +
				`categories=${result.uniqueCategories.length} ` +
				`contrastive=${result.contrastiveViability} lora=${result.loraViability} ` +
				`tedi=${this.state.slug}`,
		);
	} catch (err) {
		if (admittedRunId) throw err;
		logTediSourceFailure("corpus_audit", "audit", err, "error");
		// Fail-soft — never break chat; the next alarm retries.
	}
}

/**
 * Brain-digest alarm. Distills the tedi's top-K brain facts into a stable
 * knowledge summary (`compileBrainDigest` from `brain/brain-digest.ts`
 * — the single source shared with the context bridge),
 * persists it to DO SQLite, and refreshes the in-memory cache that
 * `brainDigestAddendum` injects into the system prompt every turn
 * ("stable retrieval mode").
 *
 * Makes a platform read (`getDomains` + per-domain `memorySearch`) plus one
 * LLM distill call via {@link observerCompletion}. Model selection, corpus
 * reads and inference share a 60s ceiling; inference also has a 45s deadline.
 * A corpus with fewer than three facts produces no digest.
 * Failures propagate to the owning maintenance operation; the prior cached
 * digest stays active. A billing refusal instead defers later compiles until
 * the next budget period or an admitted observer call after a turn.
 */
export async function onCompileBrainDigest(
	this: RuntimeMemoryHost,
	admittedRunId: string,
): Promise<void> {
	if (typeof admittedRunId !== "string" || !admittedRunId.trim())
		throw new Error("Maintenance compilation requires its original run ID");
	await this.runtimeAdmission()?.assertAcceptedTurn({ runId: admittedRunId });
	const resultKey = `memory:maintenance:result:${admittedRunId}`;
	const deferral = this.ctx.storage.kv.get<BrainDigestBillingDeferral>(
		BRAIN_DIGEST_BILLING_DEFERRAL_KEY,
	);
	if (isBrainDigestDeferred(deferral, Date.now())) {
		this.ctx.storage.kv.put(resultKey, {
			task: "isolate-brain-digest",
			deferred: "billing_policy_denied",
		});
		return;
	}
	await this.ensureIdentity();
	const nativePlatform = await this.getPlatformClient();
	const platform =
		nativePlatform && this.admittedEffectPort(nativePlatform, admittedRunId);
	if (!platform) throw new Error("Maintenance platform is unavailable");
	const orgId = this.state.orgId;
	if (!orgId) throw new Error("Maintenance organization identity is missing");
	const beforeDispatch = this.observerBeforeDispatch(admittedRunId);
	const metadata = this.tediAigMetadata("observer:brain-digest", {
		runId: admittedRunId,
	});
	const previousDigest =
		this.brainDigest ??
		(await this.getBrainDigestStore().load({ earlier: true }));
	const controller = new AbortController();
	let timeout: ReturnType<typeof setTimeout> | undefined;
	let digest: BrainDigest | null;
	try {
		digest = await Promise.race([
			brainDigestModel(this.env, orgId).then(({ modelRef, catalog }) => {
				controller.signal.throwIfAborted();
				return compileBrainDigest(platform, {
					model: modelRef,
					previousDigest,
					signal: controller.signal,
					llm: {
						chat: async (params) => {
							beforeDispatch();
							return {
								content: await observerCompletion({
									env: this.env,
									metadata,
									beforeDispatch,
									modelRef: params.model,
									modelCatalog: catalog,
									messages: params.messages,
									signal: params.signal,
									maxCompletionTokens: params.maxCompletionTokens,
									responseFormat:
										params.responseFormatJson === false ? "text" : "json",
								}),
							};
						},
					},
				});
			}),
			new Promise<BrainDigest | null>((_, reject) => {
				timeout = setTimeout(() => {
					controller.abort();
					reject(new Error("compileBrainDigest timed out"));
				}, 60_000);
			}),
		]);
	} catch (err) {
		const billingDeferral = brainDigestBillingDeferral(err, Date.now());
		if (!billingDeferral) throw err;
		this.ctx.storage.kv.put(BRAIN_DIGEST_BILLING_DEFERRAL_KEY, billingDeferral);
		this.ctx.storage.kv.put(resultKey, {
			task: "isolate-brain-digest",
			deferred: "billing_policy_denied",
		});
		return;
	} finally {
		if (timeout) clearTimeout(timeout);
	}
	if (!digest) {
		// Too little is left to summarize, so the earlier summary goes as well.
		await this.getBrainDigestStore().clear();
		this.brainDigest = null;
		this.brainDigestLoaded = true;
		this.ctx.storage.kv.put(resultKey, {
			task: "isolate-brain-digest",
			empty: true,
		});
		return;
	}
	await this.runtimeAdmission()?.assertAcceptedTurn({ runId: admittedRunId });
	await this.getBrainDigestStore().save(digest);
	this.ctx.storage.kv.put(resultKey, {
		task: "isolate-brain-digest",
		compiledAt: digest.compiledAt,
	});
	this.brainDigest = digest;
	this.brainDigestLoaded = true;
	console.log(
		`[isolate.brain-digest] compiled facts=${digest.factCount} ` +
			`domains=${digest.domains.length} tedi=${this.state.slug}`,
	);
}

async function brainDigestModel(env: RuntimeMemoryHost["env"], orgId: string) {
	return withCoreStore(env, async () => {
		const db = coreDb(env);
		const [published, policy] = await Promise.all([
			getPublishedModelCatalog(db),
			getOrganizationRunnerPolicy(db, orgId),
		]);
		const catalog = organizationModelCatalog(
			published,
			effectiveProviders(policy),
			policy,
		);
		const candidates = catalog.entries.filter(
			(entry) =>
				offeredInChat(entry) &&
				entry.governance.routingMode === "fixed" &&
				servesBackgroundModel(policy, entry.provider) &&
				(!tedixCreditsOff(policy) || entry.payer === "tenant"),
		);
		const preferred =
			policy?.backgroundModelRef ?? catalog.defaults?.kernelRouteModelRef;
		const selected =
			candidates.find((entry) => entry.ref === preferred) ??
			(policy?.backgroundModelRef ? undefined : candidates[0]);
		if (!selected)
			throw new Error(
				"No configured background model is available for the brain digest",
			);
		return { modelRef: selected.ref, catalog };
	});
}
