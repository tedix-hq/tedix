import { listDecisionInstrumentation } from "@tedix/db/queries/decision-instrumentation";
import type { DbQueryClient } from "@tedix/db/query-client";

export async function readDecisionCalibration(
	db: DbQueryClient,
	p: { organizationId: string; actorId: string; classId: string },
	now: Date,
) {
	const { exposures, labels } = await listDecisionInstrumentation(db, {
		...p,
		now: now.toISOString(),
		limit: 1000,
	});
	const byCard = new Map<string, (typeof labels)[number]>();
	for (const l of [...labels].sort((a, b) =>
		b.outcome.decidedAt.localeCompare(a.outcome.decidedAt),
	))
		if (
			l.window === "immediate" &&
			!["later", "unknown"].includes(l.outcome.label) &&
			!byCard.has(l.cardId)
		)
			byCard.set(l.cardId, l);
	const decided = [...byCard.values()];
	const unchanged = decided.filter(
		(l) => l.outcome.label === "unchanged_approval",
	).length;
	const observations = decided.flatMap((l) => {
		const e = exposures.find((e) => e.id === l.outcome.exposureId);
		const prediction = e?.snapshot.prediction.unchangedApprovalLikelihood;
		return prediction == null
			? []
			: [
					{
						prediction,
						unchanged: l.outcome.label === "unchanged_approval" ? 1 : 0,
					},
				];
	});
	const bins = Array.from({ length: 10 }, (_, i) => {
		const rows = observations.filter(
			(o) => Math.min(9, Math.floor(o.prediction * 10)) === i,
		);
		return {
			lower: i / 10,
			upper: (i + 1) / 10,
			count: rows.length,
			predicted:
				rows.reduce((s, o) => s + o.prediction, 0) / (rows.length || 1),
			observed: rows.reduce((s, o) => s + o.unchanged, 0) / (rows.length || 1),
		};
	}).filter((b) => b.count > 0);
	return {
		sampleLimit: 1000 as const,
		asOf: now.toISOString(),
		classId: p.classId,
		decisions: decided.length,
		unchanged,
		observedRate: decided.length ? unchanged / decided.length : null,
		predictedMean: observations.length
			? observations.reduce((s, o) => s + o.prediction, 0) / observations.length
			: null,
		predictedCount: observations.length,
		pending: new Set(
			exposures.filter((e) => !byCard.has(e.cardId)).map((e) => e.cardId),
		).size,
		statement: decided.length
			? `Cards like this: you approved ${unchanged} of ${decided.length} unchanged`
			: "Cards like this: no completed decisions recorded yet",
		bins,
	};
}

export async function readDecisionInstrumentation(
	db: DbQueryClient,
	p: { organizationId: string; actorId: string; cardId: string; limit: number },
	now: Date,
) {
	const result = await listDecisionInstrumentation(db, {
		...p,
		now: now.toISOString(),
	});
	const pendingLabels = result.labels
		.filter((l) => l.window === "immediate")
		.flatMap((l) =>
			(["day_1", "day_7"] as const).flatMap((window) => {
				const id = `${l.id}:${window}`;
				if (result.labels.some((label) => label.id === id)) return [];
				const dueAt = new Date(
					Date.parse(l.outcome.decidedAt) +
						(window === "day_1" ? 1 : 7) * 86400000,
				).toISOString();
				return [
					{
						receiptId: l.outcome.receiptId,
						window,
						dueAt,
						state:
							dueAt > now.toISOString()
								? ("pending" as const)
								: ("overdue" as const),
					},
				];
			}),
		);
	return { ...result, pendingLabels };
}
