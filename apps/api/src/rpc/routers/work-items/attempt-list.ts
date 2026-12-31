import {
	canonicalSettlementMetadata,
	createCommitResolver,
	settlementCommitShas,
} from "@tedix/db/queries/git-commit-aliases";
import {
	normalizeNativeStewardCloseoutInput,
	assertNativeStewardCloseout,
} from "./native-steward-closeout-validation";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { presentedAttemptRuntimeState } from "@tedix/db/queries/work-items/attempt-pause";
import { verifiedWorkBudgetRedactions } from "@tedix/api-contract/utils/work-result-budget";
import { projectWorkResponseForReader } from "../../orpc-authorization";
import { assertWorkItemAccess, resolveWorkItemId } from "./access-guards";
import { listAttemptsOs } from "./work-authorization";

export const listAttemptsProcedure = listAttemptsOs.handler(
	async ({ input, context }) => {
		const request =
			input.nativeStewardCloseout !== undefined
				? normalizeNativeStewardCloseoutInput({
						nativeStewardCloseout: input.nativeStewardCloseout,
					})
				: { id: input.id, nativeStewardCloseout: undefined };
		if (request.nativeStewardCloseout)
			await assertNativeStewardCloseout(context, {
				id: request.id,
				nativeStewardCloseout: request.nativeStewardCloseout,
			});
		const workItem = await assertWorkItemAccess(
			context,
			await resolveWorkItemId(context, request.id),
		);
		const cursor = "cursor" in input ? input.cursor : undefined;
		const resolver = createCommitResolver(context.db);
		return listWorkItemAttempts(context.db, {
			orgId: workItem.orgId,
			workItemId: workItem.id,
			cursor: cursor ? { startedAt: cursor.at, id: cursor.id } : undefined,
			limit: "limit" in input ? input.limit : 1,
		}).then(async (page) => {
			await resolver.resolveMany(
				page.data.flatMap((row) => settlementCommitShas(row.metadata)),
			);
			const result = {
				data: await Promise.all(
					page.data.map(async (row) => ({
						...row,
						runtimeState: presentedAttemptRuntimeState(row.runtimeState),
						metadata: await canonicalSettlementMetadata(resolver, row.metadata),
					})),
				),
				nextCursor: page.nextCursor
					? { at: page.nextCursor.startedAt, id: page.nextCursor.id }
					: null,
			};
			const projected = projectWorkResponseForReader(context, result);
			return {
				...projected,
				data: projected.data.map((row, index) => {
					const summary = result.data[index]?.summary;
					return summary &&
						row.summary &&
						summary !== row.summary &&
						verifiedWorkBudgetRedactions(
							summary,
							workItem.description ?? "",
						).includes(row.summary)
						? { ...row, summary }
						: row;
				}),
			};
		});
	},
);
