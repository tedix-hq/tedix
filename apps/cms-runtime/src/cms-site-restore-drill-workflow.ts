import { withCmsCoreStore, withCmsCoreStoreSteps } from "./core-store";
import { readTextPrefix } from "@tedix/worker-kit/capped-body";
import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from "cloudflare:workers";
import { createHash } from "node:crypto";
import { readRecoveryAuthority } from "./cms-recovery-authority";
import { readSiteDrillCapture } from "./cms-site-drill-capture";
import {
	cmsSiteDrillStub,
	type CmsSiteDrillProof,
} from "./cms-site-drill-database";
import {
	cmsSiteDrillPrefix,
	readSiteDrillIdentity,
	type CmsSiteDrillIdentity,
} from "./cms-site-drill-identity";
import {
	readSiteDrillReceipt,
	writeSiteDrillReceipt,
	type CmsSiteDrillPhase,
	type CmsSiteDrillReceipt,
} from "./cms-site-drill-receipt";
import {
	assertSourceMediaMatches,
	deleteSourceMediaObject,
	restoreSourceMediaObject,
	type VerifiedMediaObject,
} from "./tenant-media-backup";
import type { Env } from "./env";

const PROOF_POST_PATH = "/posts/native-taxonomy-archive-proof/";
const PROOF_POST_PREFIX_BYTES = 64 * 1024;
const PUBLIC_ROUTE_TIMEOUT_MS = 15_000;

function siteOrigin(slug: string): string {
	return `https://${slug}.cms.tedix.dev`;
}

function mediaUrl(origin: string, key: string, phase: string): string {
	const path = key.split("/").map(encodeURIComponent).join("/");
	return `${origin}/_emdash/api/media/file/${path}?tedix-site-drill=${phase}`;
}

async function assertPublicPost(origin: string): Promise<void> {
	const response = await fetch(`${origin}${PROOF_POST_PATH}`, {
		headers: { "Cache-Control": "no-cache" },
		signal: AbortSignal.timeout(PUBLIC_ROUTE_TIMEOUT_MS),
	});
	if (!response.ok) {
		void response.body?.cancel().catch(() => undefined);
		throw new Error("CMS site restore drill native public post failed");
	}
	const prefix = await readTextPrefix(response, PROOF_POST_PREFIX_BYTES);
	if (!prefix.includes("Native taxonomy archive proof"))
		throw new Error("CMS site restore drill native public post failed");
}

async function assertPublicMedia(
	origin: string,
	record: VerifiedMediaObject,
	phase: string,
	present: boolean,
): Promise<void> {
	const response = await fetch(mediaUrl(origin, record.key, phase), {
		headers: { "Cache-Control": "no-cache" },
		signal: AbortSignal.timeout(PUBLIC_ROUTE_TIMEOUT_MS),
	});
	if (!present) {
		void response.body?.cancel().catch(() => undefined);
		if (response.status !== 404)
			throw new Error(
				"CMS site restore drill missing media route still serves",
			);
		return;
	}
	if (!response.ok) {
		void response.body?.cancel().catch(() => undefined);
		throw new Error(
			`CMS site restore drill media route failed: ${response.status}`,
		);
	}
	if (!response.body)
		throw new Error("CMS site restore drill public media body missing");
	const hash = createHash("sha256");
	let bytes = 0;
	for await (const chunk of response.body) {
		hash.update(chunk);
		bytes += chunk.byteLength;
	}
	if (bytes !== record.size || hash.digest("hex") !== record.sha256)
		throw new Error("CMS site restore drill public media bytes mismatch");
}

function mediaSource(env: Env, drill: CmsSiteDrillIdentity) {
	return {
		accountId: env.CF_ACCOUNT_ID,
		token: env.CLOUDFLARE_R2_API_TOKEN,
		jurisdiction: env.CF_R2_JURISDICTION,
		slug: drill.slug,
	};
}

async function assertBundle(
	env: Env,
	drill: CmsSiteDrillIdentity,
	bundle: { version: number; etag: string },
) {
	const current = await readRecoveryAuthority(env, drill.slug);
	if (
		current?.siteId !== drill.siteId ||
		current.bundle.version !== bundle.version ||
		current.bundle.etag !== bundle.etag
	)
		throw new Error("CMS site restore drill authority or bundle drifted");
}

async function deleteOnlyExpectedMedia(
	env: Env,
	drill: CmsSiteDrillIdentity,
	records: VerifiedMediaObject[],
	record: VerifiedMediaObject,
): Promise<void> {
	const source = mediaSource(env, drill);
	try {
		await assertSourceMediaMatches({
			...source,
			records,
			missingKey: record.key,
		});
		return;
	} catch {
		await assertSourceMediaMatches({ ...source, records });
	}
	await deleteSourceMediaObject({ ...source, key: record.key });
	await assertSourceMediaMatches({
		...source,
		records,
		missingKey: record.key,
	});
}

async function restoreOnlyExpectedMedia(
	env: Env,
	drill: CmsSiteDrillIdentity,
	records: VerifiedMediaObject[],
	record: VerifiedMediaObject,
): Promise<void> {
	const source = mediaSource(env, drill);
	try {
		await assertSourceMediaMatches({ ...source, records });
		return;
	} catch {
		await assertSourceMediaMatches({
			...source,
			records,
			missingKey: record.key,
		});
	}
	await restoreSourceMediaObject({
		...source,
		record,
		backup: env.RECOVERY_STORAGE,
		backupKey: `${cmsSiteDrillPrefix(drill)}media/${encodeURIComponent(record.key)}`,
	});
	await assertSourceMediaMatches({ ...source, records });
}

async function assertDbProof(
	env: Env,
	drill: CmsSiteDrillIdentity,
	receipt: CmsSiteDrillReceipt,
	sentinel: CmsSiteDrillProof["sentinel"],
): Promise<CmsSiteDrillProof> {
	const proof = await cmsSiteDrillStub(env, drill).readSiteDrillProof();
	if (
		proof.sentinel !== sentinel ||
		proof.post.id !== receipt.postId ||
		proof.post.slug !== "native-taxonomy-archive-proof" ||
		proof.post.status !== receipt.postStatus ||
		proof.postDigest !== receipt.postDigest ||
		!proof.mediaKeys.includes(receipt.mediaKey) ||
		proof.databaseDigest !== receipt.databaseDigest ||
		proof.schedulerHeartbeatValue !== receipt.schedulerHeartbeatValue ||
		proof.schedulerHeartbeatRevision !== receipt.schedulerHeartbeatRevision
	)
		throw new Error("CMS site restore drill database proof mismatch");
	await assertPublicPost(siteOrigin(drill.slug));
	return proof;
}

async function advance(
	env: Env,
	drill: CmsSiteDrillIdentity,
	receipt: CmsSiteDrillReceipt,
	phase: CmsSiteDrillPhase,
): Promise<void> {
	const current = await readSiteDrillReceipt(env.RECOVERY_STORAGE, drill);
	if (!current || current.mediaKey !== receipt.mediaKey)
		throw new Error("CMS site restore drill receipt changed");
	await writeSiteDrillReceipt(env.RECOVERY_STORAGE, drill, {
		...current,
		phase,
	});
}

/** Input-free provider Workflow; the configured instance ID is its single-run
 * claim. The drill site, capture and slug come from RECOVERY_STORAGE, not the
 * payload, so a caller can never redirect the drill at another tenant. */
export async function runCmsSiteRestoreDrill(
	env: Env,
	step: WorkflowStep,
	instanceId: string,
	payload: unknown,
): Promise<{ status: "verified"; evidence: "fresh" | "prior" }> {
	if (
		!payload ||
		typeof payload !== "object" ||
		Array.isArray(payload) ||
		Object.keys(payload).length !== 0
	)
		throw new Error("CMS site restore drill accepts only empty parameters");
	const drill = await readSiteDrillIdentity(env.RECOVERY_STORAGE);
	if (!drill) throw new Error("CMS site restore drill is not configured");
	if (instanceId !== drill.instanceId)
		throw new Error(
			"CMS site restore drill requires the configured Workflow instance ID",
		);
	const prior = await readSiteDrillReceipt(env.RECOVERY_STORAGE, drill);
	if (prior?.phase === "verified")
		return { status: "verified", evidence: "prior" };
	const { manifest, records } = await readSiteDrillCapture(
		env.RECOVERY_STORAGE,
		drill,
	);
	if (manifest.version !== 2)
		throw new Error("CMS site restore drill requires a v2 recovery capture");
	const receipt = await step.do("preflight-and-claim-fixed-site", async () => {
		const existing = await readSiteDrillReceipt(env.RECOVERY_STORAGE, drill);
		if (existing) return existing;
		await assertBundle(env, drill, manifest.bundle);
		await assertSourceMediaMatches({ ...mediaSource(env, drill), records });
		const proof = await cmsSiteDrillStub(env, drill).readSiteDrillProof();
		if (
			proof.sentinel !== "absent" ||
			proof.databaseDigest !== manifest.databaseDigest
		)
			throw new Error("CMS site restore drill database drifted from capture");
		await assertPublicPost(siteOrigin(drill.slug));
		let selected: VerifiedMediaObject | undefined;
		for (const candidate of records) {
			if (!proof.mediaKeys.includes(candidate.key)) continue;
			try {
				await assertPublicMedia(
					siteOrigin(drill.slug),
					candidate,
					"preflight",
					true,
				);
				selected = candidate;
				break;
			} catch {
				// Try the next captured native media row; no mutation has happened.
			}
		}
		if (!selected)
			throw new Error(
				"CMS site restore drill has no publicly served captured media",
			);
		const claimed: CmsSiteDrillReceipt = {
			version: 1,
			phase: "claimed",
			siteId: drill.siteId,
			captureId: drill.captureId,
			mediaKey: selected.key,
			mediaSha256: selected.sha256,
			postId: proof.post.id,
			postStatus: proof.post.status,
			postDigest: proof.postDigest,
			databaseDigest: proof.databaseDigest,
			schedulerHeartbeatValue: proof.schedulerHeartbeatValue,
			schedulerHeartbeatRevision: proof.schedulerHeartbeatRevision,
		};
		await writeSiteDrillReceipt(env.RECOVERY_STORAGE, drill, claimed, true);
		return claimed;
	});
	const record = records.find(
		(item) =>
			item.key === receipt.mediaKey && item.sha256 === receipt.mediaSha256,
	);
	if (!record) throw new Error("CMS site restore drill selected media changed");
	await step.do("mutate-fixed-site-sentinel", async () => {
		await assertBundle(env, drill, manifest.bundle);
		await cmsSiteDrillStub(env, drill).prepareSiteDrillMutation();
	});
	const origin = siteOrigin(drill.slug);
	try {
		await step.do("delete-one-captured-media-object", async () => {
			await assertDbProof(env, drill, receipt, "after");
			await deleteOnlyExpectedMedia(env, drill, records, record);
			await assertPublicMedia(origin, record, "deleted-first", false);
			await advance(env, drill, receipt, "media-deleted");
		});
		await step.do("schedule-fixed-site-restore", async () => {
			// A failed prior attempt may have compensated the deletion after the
			// delete step committed. Re-apply only this one recorded mutation.
			await deleteOnlyExpectedMedia(env, drill, records, record);
			await assertPublicMedia(origin, record, "deleted-before-schedule", false);
			const current = await readSiteDrillReceipt(env.RECOVERY_STORAGE, drill);
			if (current?.phase === "mutated")
				await advance(env, drill, receipt, "media-deleted");
			await assertSourceMediaMatches({
				...mediaSource(env, drill),
				records,
				missingKey: record.key,
			});
			await cmsSiteDrillStub(env, drill).scheduleSiteDrillRestore();
		});
		await step.do("restart-and-verify-fixed-site-restore", async () => {
			try {
				await cmsSiteDrillStub(env, drill).restartSiteDrill();
			} catch {
				// ctx.abort disconnects RPC; the fresh read is the only success proof.
			}
			await assertDbProof(env, drill, receipt, "absent");
		});
		await step.do("restore-and-verify-captured-media", async () => {
			await restoreOnlyExpectedMedia(env, drill, records, record);
			await assertPublicMedia(origin, record, "restored-first", true);
			await advance(env, drill, receipt, "restored");
		});
		await step.do("schedule-fixed-site-undo", () =>
			cmsSiteDrillStub(env, drill).scheduleSiteDrillUndo(),
		);
		await step.do("restart-and-verify-fixed-site-undo", async () => {
			try {
				await cmsSiteDrillStub(env, drill).restartSiteDrill();
			} catch {
				// Fresh state proves the provider's undo applied.
			}
			await assertDbProof(env, drill, receipt, "after");
		});
		await step.do("undo-one-media-deletion", async () => {
			await deleteOnlyExpectedMedia(env, drill, records, record);
			await assertPublicMedia(origin, record, "deleted-undo", false);
			await advance(env, drill, receipt, "undone");
		});
		await step.do("schedule-final-baseline-restore", async () => {
			// A failed prior attempt may have restored this byte as compensation
			// after the undo-media step committed. Re-establish the undo state.
			await deleteOnlyExpectedMedia(env, drill, records, record);
			await assertPublicMedia(origin, record, "deleted-before-final", false);
			const current = await readSiteDrillReceipt(env.RECOVERY_STORAGE, drill);
			if (current?.phase === "undo-scheduled")
				await advance(env, drill, receipt, "undone");
			await cmsSiteDrillStub(env, drill).scheduleSiteDrillFinalRestore();
		});
		await step.do("restart-and-verify-final-baseline", async () => {
			try {
				await cmsSiteDrillStub(env, drill).restartSiteDrill();
			} catch {
				// Fresh state proves the final baseline restore applied.
			}
			await assertDbProof(env, drill, receipt, "absent");
		});
		await step.do("restore-media-and-record-final-proof", async () => {
			await restoreOnlyExpectedMedia(env, drill, records, record);
			await assertPublicMedia(origin, record, "restored-final", true);
			await assertBundle(env, drill, manifest.bundle);
			await advance(env, drill, receipt, "verified");
		});
	} catch (error) {
		// R2 is outside the DO's PITR boundary. Leave the selected object
		// available even when a provider step or public-route proof fails.
		try {
			await restoreOnlyExpectedMedia(env, drill, records, record);
			const current = await readSiteDrillReceipt(env.RECOVERY_STORAGE, drill);
			if (current?.phase === "media-deleted")
				await advance(env, drill, receipt, "mutated");
			if (current?.phase === "undone")
				await advance(env, drill, receipt, "undo-scheduled");
		} catch (compensationError) {
			throw new AggregateError(
				[error, compensationError],
				"CMS site restore drill failed and media compensation failed",
			);
		}
		throw error;
	}
	return { status: "verified", evidence: "fresh" };
}

export class CmsSiteRestoreDrillWorkflow extends WorkflowEntrypoint<
	Env,
	object
> {
	async run(event: WorkflowEvent<object>, step: WorkflowStep) {
		step = withCmsCoreStoreSteps(this.env, step);
		return withCmsCoreStore(this.env, async () => {
			return runCmsSiteRestoreDrill(
				this.env,
				step,
				event.instanceId,
				event.payload,
			);
		});
	}
}
