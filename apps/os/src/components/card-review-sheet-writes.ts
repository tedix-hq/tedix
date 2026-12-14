import type { QueryClient } from "@tanstack/react-query";
import {
	cellText,
	columnIndex,
	rowWrite,
} from "@tedix/api-contract/utils/card-review";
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
): Promise<string | null> {
	const options = outputDetailQueryOptions(outputId);
	const before =
		queryClient.getQueryData(options.queryKey)?.currentRevision.revision ?? 0;
	const until = Date.now() + RUN_WAIT_MS;
	for (let attempt = 0; Date.now() < until; attempt += 1) {
		await new Promise((resolve) =>
			setTimeout(resolve, attempt === 0 ? RUN_FIRST_POLL_MS : RUN_POLL_MS),
		);
		const detail = await queryClient.fetchQuery({
			...options,
			staleTime: 0,
		});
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
