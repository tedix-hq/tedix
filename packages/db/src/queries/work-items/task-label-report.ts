import { and, eq, gte, lte, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workAttemptOutcomes } from "../../schema/work-attempts";
import { workItems } from "../../schema/work-items";
import { personalWorkFeedPredicate } from "./personal-feed";
import {
	historicalTaskFeatures,
	TASK_LABEL_DIMENSIONS,
} from "./realized-task-features";

export async function summarizeTaskLabels(
	db: DbQueryClient,
	input: { orgId: string; viewerUserId?: string; now: number },
) {
	const since = new Date(input.now - 30 * 86_400_000).toISOString();
	const until = new Date(input.now).toISOString();
	const outcomes = coreTable(db, workAttemptOutcomes);
	const items = coreTable(db, workItems);
	const realized = historicalTaskFeatures(db);
	const predicted = (key: string) =>
		sql<
			string | null
		>`${jsonRead(db, outcomes.metadata, ["routing", "clef", "features", key])}`;
	const rows = await db
		.select({
			workKind: outcomes.workKind,
			workClass: sql<
				string | null
			>`${jsonRead(db, outcomes.metadata, ["workClass"])}`.as(
				"class_at_settlement",
			),
			predictedDifficulty: predicted("difficulty").as("predicted_difficulty"),
			predictedArea: predicted("area").as("predicted_area"),
			predictedSize: predicted("size").as("predicted_size"),
			difficulty: realized("difficulty").as("observed_difficulty"),
			area: realized("area").as("observed_area"),
			size: realized("size").as("observed_size"),
			effort: realized("effort").as("observed_effort"),
			attempts: sql<number>`count(*)`.mapWith(Number).as("label_attempts"),
		})
		.from(outcomes)
		.where(
			and(
				eq(outcomes.orgId, input.orgId),
				gte(outcomes.finishedAt, since),
				lte(outcomes.finishedAt, until),
				sql`(${predicted("difficulty")} is not null or ${predicted("area")} is not null or ${predicted("size")} is not null)`,
				input.viewerUserId
					? sql`exists ${db
							.select({ id: items.id })
							.from(items)
							.where(
								and(
									eq(items.id, outcomes.workItemId),
									eq(items.orgId, outcomes.orgId),
									personalWorkFeedPredicate(db, input.viewerUserId),
								),
							)}`
					: undefined,
			),
		)
		.groupBy(sql`1, 2, 3, 4, 5, 6, 7, 8, 9`);

	type Dimension = (typeof TASK_LABEL_DIMENSIONS)[number];
	type Comparison = {
		predicted: string;
		realized: string | null;
		attempts: number;
	};
	const groups = new Map<
		string,
		{
			workKind: string;
			workClass: string | null;
			dimension: Dimension;
			compared: number;
			matched: number;
			pairs: Map<string, Comparison>;
		}
	>();
	for (const row of rows) {
		const labels = {
			difficulty: row.predictedDifficulty,
			area: row.predictedArea,
			size: row.predictedSize,
			// Clef predicts change size. It is the available baseline for model effort.
			effort: row.predictedSize,
		};
		for (const dimension of TASK_LABEL_DIMENSIONS) {
			const predictedLabel = labels[dimension];
			if (!predictedLabel) continue;
			const realizedLabel = row[dimension];
			const key = JSON.stringify([row.workKind, row.workClass, dimension]);
			const group = groups.get(key) ?? {
				workKind: row.workKind,
				workClass: row.workClass,
				dimension,
				compared: 0,
				matched: 0,
				pairs: new Map<string, Comparison>(),
			};
			const pairKey = JSON.stringify([predictedLabel, realizedLabel]);
			const pair = group.pairs.get(pairKey) ?? {
				predicted: predictedLabel,
				realized: realizedLabel,
				attempts: 0,
			};
			pair.attempts += row.attempts;
			group.pairs.set(pairKey, pair);
			if (realizedLabel !== null) group.compared += row.attempts;
			if (predictedLabel === realizedLabel) group.matched += row.attempts;
			groups.set(key, group);
		}
	}
	return {
		since,
		until,
		groups: [...groups.entries()]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([, { pairs, ...group }]) => ({
				...group,
				agreementRate: group.compared ? group.matched / group.compared : null,
				comparisons: [...pairs.values()].sort(
					(a, b) =>
						b.attempts - a.attempts ||
						a.predicted.localeCompare(b.predicted) ||
						(a.realized ?? "").localeCompare(b.realized ?? ""),
				),
			})),
	};
}
