import {
	type JsonValue,
	JsonValueSchema,
} from "@tedix/api-contract/schemas/common";
import type { HarnessEvalRun } from "@tedix/api-contract/schemas/harness-version";
import { getEvalSummaryForVersion } from "@tedix/db/queries/harness-version/evaluations";
import {
	promoteHarnessVersion,
	updateHarnessVersionMetadata,
} from "@tedix/db/queries/harness-version/promotion";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { getActiveHarnessVersion } from "../../services/harness-persistence";
import { type BaseContext, createError, ErrorCodes } from "../orpc";

type HarnessEvalRecorderType =
	| "user"
	| "api_key"
	| "service"
	| "tedi"
	| "external_agent";

/**
 * Stamp immutable server-derived recorder provenance onto a harness eval run.
 * Direct tedis and external agents may write their operational eval ledger, but
 * those rows are not certification sources for earned delegation.
 */
export function stampHarnessEvalRecorder(
	context: BaseContext,
	metadata: unknown,
): Record<string, JsonValue> {
	let type: HarnessEvalRecorderType;
	let id: string;
	if (context.tediId) {
		type = "tedi";
		id = context.tediId;
	} else if (context.externalAgentPrincipalId) {
		type = "external_agent";
		id = context.externalAgentPrincipalId;
	} else if (context.authType === "user" && context.user?.sub) {
		type = "user";
		id = context.user.sub;
	} else if (context.authType === "apikey" && context.apiKey?.id) {
		type = "api_key";
		id = context.apiKey.id;
	} else if (
		(context.authType === "service-binding" || context.authType === "m2m") &&
		context.serviceAccount?.clientId
	) {
		type = "service";
		id = context.serviceAccount.clientId;
	} else {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A stable eval-recorder principal is required",
		);
	}
	const parsedMetadata = JsonValueSchema.safeParse(metadata ?? {});
	if (
		!parsedMetadata.success ||
		parsedMetadata.data === null ||
		typeof parsedMetadata.data !== "object" ||
		Array.isArray(parsedMetadata.data)
	) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Harness eval metadata must be a JSON object",
		);
	}
	return {
		...parsedMetadata.data,
		recordedByPrincipalType: type,
		recordedByPrincipalId: id,
		trustedForEarnedDelegation:
			type === "user" || type === "api_key" || type === "service",
	};
}

function stampedMeanScore(
	metadata: Record<string, unknown> | null | undefined,
): number | null {
	const latest = metadata?.latestEval;
	if (!latest || typeof latest !== "object" || Array.isArray(latest)) {
		return null;
	}
	const score = (latest as Record<string, unknown>).meanScore;
	return typeof score === "number" && Number.isFinite(score) ? score : null;
}

/**
 * Refresh eval metadata and consider candidate promotion after the durable run
 * write. This is best-effort and never makes a candidate the active version.
 */
export async function updateHarnessVersionAfterEvalRun(
	db: BaseContext["db"],
	run: HarnessEvalRun,
): Promise<void> {
	const { harnessVersionId, tediId } = run;
	try {
		const summary = await getEvalSummaryForVersion(db, harnessVersionId);
		const meanScore = summary.latestScore ?? run.meanScore;
		const active = await getActiveHarnessVersion(db, tediId);
		const candidate = active !== null && active.id !== harnessVersionId;
		const activeMeanScore = candidate
			? stampedMeanScore(active.metadata)
			: null;
		// A candidate is only marked promotable when it beats a scored baseline.
		const promotable = activeMeanScore !== null && meanScore > activeMeanScore;
		await updateHarnessVersionMetadata(db, harnessVersionId, {
			latestEval: {
				evalRunId: run.id,
				meanScore,
				passed: run.eligible,
				recordedAt: run.createdAt,
			},
			promotable,
		});
		// Active versions are terminal in the promotion ladder.
		if (candidate) {
			const decision = await promoteHarnessVersion(db, harnessVersionId);
			if (decision?.applied) {
				console.log(
					`[harness.recordEvalRun] promoted ${harnessVersionId} → ${decision.nextStatus}: ${decision.reasons.join("; ")}`,
				);
			}
		}
	} catch (err) {
		console.warn(
			`[harness.recordEvalRun] metadata stamp failed for ${harnessVersionId}`,
			{ exception: safeExceptionTopology(err) },
		);
	}
}
