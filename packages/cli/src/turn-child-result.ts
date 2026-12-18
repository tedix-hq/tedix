import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { TedixHomeClient } from "./home-client";
import type { HomeRunSummary } from "./home-payload";
import type { CliOptions } from "./shared";

function latestAssistantTextFromChildEvidence(
	payload: unknown,
): string | undefined {
	const root = isRecord(payload) ? payload : {};
	const evidence = isRecord(root.childEvidence)
		? root.childEvidence
		: isRecord(root.evidence)
			? root.evidence
			: root;
	const events = Array.isArray(evidence.events) ? evidence.events : [];
	const preview =
		typeof evidence.preview === "string" ? evidence.preview.trim() : "";
	let latest: { text: string; timestamp: number } | undefined;
	for (const event of events) {
		if (!isRecord(event) || event.kind !== "message.completed") continue;
		const eventPayload = isRecord(event.payload) ? event.payload : {};
		if (eventPayload.role !== "assistant") continue;
		const content =
			typeof eventPayload.content === "string"
				? eventPayload.content.trim()
				: "";
		if (!content) continue;
		const timestamp =
			typeof event.createdAt === "string" ? Date.parse(event.createdAt) : 0;
		const safeTimestamp = Number.isFinite(timestamp) ? timestamp : 0;
		if (!latest || safeTimestamp >= latest.timestamp)
			latest = { text: content, timestamp: safeTimestamp };
	}
	return latest?.text ?? (preview || undefined);
}

export async function hydrateDelegatedChildResult(
	client: TedixHomeClient,
	summary: HomeRunSummary,
	options: CliOptions,
): Promise<HomeRunSummary> {
	// A child result is canonical only after the parent completed successfully.
	// Canceled/failed parents can still have partial child evidence (or a child
	// that races past a stop request); promoting it would contradict the durable
	// parent outcome and can expose raw tool payloads as a final chat answer.
	if (
		summary.status !== "completed" ||
		!summary.delegatedTediId ||
		!summary.childRunId
	) {
		return summary;
	}
	try {
		const evidence = await client.readChildRunEvidence({
			delegatedTediId: summary.delegatedTediId,
			childRunId: summary.childRunId,
			artifactLimit: options.artifactLimit,
			limit: options.limit,
		});
		const childText = latestAssistantTextFromChildEvidence(evidence);
		if (!childText) return summary;
		return { ...summary, assistantText: childText, childRunPreview: childText };
	} catch {
		return summary;
	}
}
