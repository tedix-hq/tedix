import { OS_OUTPUT_BATCH_LIMIT } from "@tedix/api-contract/schemas/os-output-bulk";
import { fileActionRefusal } from "./file-action-refusal";
import { rowInUseDependents, type RowInUseDependent } from "./orpc-error";

type FileTarget = { outputId: string; title: string };
type Selection = { outputId: string } | { outputIds: string[] };
type Result =
	| { output: { id: string } }
	| {
			applied: { output: { id: string } }[];
			refused: {
				outputId: string;
				code: string;
				message: string;
				data?: unknown;
			}[];
	  };

export async function applyFileSelection<T extends FileTarget>(
	files: readonly T[],
	request: (selection: Selection) => Promise<Result>,
	action: string,
) {
	const applied: T[] = [];
	const refusals: { file: T; reason: string; uses?: RowInUseDependent[] }[] =
		[];
	const refuse = (file: T, error: unknown) => {
		const uses = rowInUseDependents(error);
		refusals.push({
			file,
			reason: fileActionRefusal(error, action),
			...(uses.length ? { uses } : {}),
		});
	};
	for (let offset = 0; offset < files.length; offset += OS_OUTPUT_BATCH_LIMIT) {
		const batch = files.slice(offset, offset + OS_OUTPUT_BATCH_LIMIT);
		try {
			const result = await request(
				batch.length === 1
					? { outputId: batch[0]!.outputId }
					: { outputIds: batch.map((file) => file.outputId) },
			);
			if (!("refused" in result)) {
				applied.push(...batch);
				continue;
			}
			const byId = new Map(
				result.refused.map((refusal) => [refusal.outputId, refusal]),
			);
			const appliedIds = new Set(result.applied.map(({ output }) => output.id));
			for (const file of batch) {
				if (appliedIds.has(file.outputId)) applied.push(file);
				else refuse(file, byId.get(file.outputId));
			}
		} catch (error) {
			for (const file of batch) refuse(file, error);
		}
	}
	return { applied, refusals };
}

export function describeFileRefusals(
	refusals: readonly { file: { title: string }; reason: string }[],
) {
	return refusals
		.map(({ file, reason }) => `“${file.title}”: ${reason}`)
		.join("\n");
}
