import type { QueryClient } from "@tanstack/react-query";
import { toast } from "@/components/kumo/toast";
import {
	applyFileSelection,
	describeFileRefusals,
} from "@/lib/output-batch-action";
import { refreshWorkspaceItems } from "@/lib/refresh-workspace-items";

/** How long a move can be undone: as long as an archive. */
const UNDO_MS = 10_000;

/** A moved file and the place it came from: a workspace id or a folder path. */
export type MovedFile<From> = { outputId: string; title: string; from: From };

/**
 * Says where files went, with an Undo that puts each one back where it was.
 * `put` runs the same guarded move the person just made, the other way round.
 */
export function reportFileMove<From>(
	queryClient: QueryClient,
	title: string,
	files: readonly MovedFile<From>[],
	put: (
		selection: Parameters<Parameters<typeof applyFileSelection>[1]>[0],
		from: From,
	) => ReturnType<Parameters<typeof applyFileSelection>[1]>,
	problem?: string,
) {
	const undo = async () => {
		toast.dismiss(id);
		const sources = [...new Set(files.map((file) => file.from))];
		const results = await Promise.all(
			sources.map((from) =>
				applyFileSelection(
					files.filter((file) => file.from === from),
					(selection) => put(selection, from),
					"move files back",
				),
			),
		);
		const refusals = results.flatMap((result) => result.refusals);
		const subject =
			files.length === 1 ? `“${files[0]!.title}”` : `${files.length} files`;
		if (refusals.length)
			toast.error(
				files.length === 1
					? `Could not move ${subject} back`
					: `Could not move ${refusals.length} of ${files.length} files back`,
				{ description: describeFileRefusals(refusals) },
			);
		else toast.message(`Moved ${subject} back`);
		await refreshWorkspaceItems(queryClient);
	};
	const options = {
		description: problem,
		...(files.length
			? {
					duration: UNDO_MS,
					actions: [{ children: "Undo", onClick: () => void undo() }],
				}
			: {}),
	};
	const id = problem
		? toast.error(title, options)
		: toast.message(title, options);
}
