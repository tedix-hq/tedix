import type { QueryClient } from "@tanstack/react-query";
import {
	cellText,
	columnIndex,
	rowWrite,
} from "@tedix/api-contract/utils/card-review-sheet";
import { sleep } from "@tedix/worker-kit/sleep";
import { osApi } from "@/lib/api";
import { isConflictError } from "@/lib/orpc-error";
import { outputDetailQueryOptions } from "@/lib/query-options/workspaces";
import { type Cell, sheetState } from "./card-review-state";

/** How long a run_skill Do it waits for its outcome before saying it is still working. */
const RUN_WAIT_MS = 150_000;
const RUN_POLL_MS = 2_500;
const RUN_FIRST_POLL_MS = 400;

/** Write named cells of one sheet row, retrying once on a concurrent edit. */
export async function writeCardSheetRow(
	queryClient: QueryClient,
	outputId: string,
	rowIndex: number,
	cellsByColumn: Record<string, Cell>,
	note: string,
): Promise<Record<string, Cell>> {
	const options = outputDetailQueryOptions(outputId);
	for (let attempt = 0; ; attempt += 1) {
		const detail =
			attempt === 0
				? (queryClient.getQueryData(options.queryKey) ??
					(await queryClient.fetchQuery(options)))
				: await queryClient.fetchQuery({ ...options, staleTime: 0 });
		const state = sheetState(
			detail?.currentRevision.content,
			detail?.currentRevision.revision,
		);
		if (!state) throw new Error("This sheet can no longer be read");
		const previous = Object.fromEntries(
			Object.keys(cellsByColumn).map((name) => [
				name,
				state.body.rows[rowIndex]?.[columnIndex(state.body.columns, name)] ??
					null,
			]),
		);
		const { startColumn, cells } = rowWrite(
			state.body,
			rowIndex,
			cellsByColumn,
		);
		try {
			const result = await osApi.osWorkspaces.outputs.setSheetRange({
				outputId,
				startRow: rowIndex,
				startColumn,
				cells,
				expectedRevision: state.revision,
				note,
			});
			queryClient.setQueryData(options.queryKey, (old) =>
				old
					? {
							...old,
							output: result.output,
							currentRevision: result.revision,
						}
					: old,
			);
			return previous;
		} catch (error) {
			if (attempt === 0 && isConflictError(error)) continue;
			throw error;
		}
	}
}

/**
 * The outcome cell a run writes into the card row, read fresh until a newer
 * revision of the sheet carries it (a retried card keeps its last outcome
 * until the new run writes).
 */
export async function waitForCardOutcome(
	queryClient: QueryClient,
	outputId: string,
	rowIndex: number,
	column: string,
	signal: AbortSignal,
): Promise<string | null> {
	const options = outputDetailQueryOptions(outputId);
	const before =
		queryClient.getQueryData(options.queryKey)?.currentRevision.revision ?? 0;
	const until = Date.now() + RUN_WAIT_MS;
	let delay = RUN_FIRST_POLL_MS;
	while (!signal.aborted && Date.now() < until) {
		await sleep(Math.min(delay, until - Date.now()), signal).catch(() => {});
		if (signal.aborted || Date.now() >= until) break;
		delay = RUN_POLL_MS;
		// A failed read can recover on the next poll. The query is shared with
		// other views, so closing this view must not cancel their in-flight read.
		const detail = await queryClient
			.fetchQuery({ ...options, staleTime: 0, retry: false })
			.catch(() => null);
		if (signal.aborted) break;
		const state = sheetState(
			detail?.currentRevision.content,
			detail?.currentRevision.revision,
		);
		const index = state ? columnIndex(state.body.columns, column) : -1;
		const value =
			state && state.revision > before && index >= 0
				? cellText(state.body.rows[rowIndex]?.[index])
				: "";
		if (value) return value;
	}
	return null;
}
