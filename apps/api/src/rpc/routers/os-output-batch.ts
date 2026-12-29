import { ORPCError } from "@orpc/server";
import { OutputInUseSchema } from "@tedix/api-contract/schemas/os-output-bulk";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { ErrorCodes } from "../orpc";

export function outputRefusal(outputId: string, error: unknown) {
	if (
		error instanceof ORPCError &&
		error.code !== ErrorCodes.INTERNAL_SERVER_ERROR
	) {
		const uses = OutputInUseSchema.safeParse(error.data);
		return {
			outputId,
			code: error.code,
			message: error.message,
			...(uses.success ? { data: uses.data } : {}),
		};
	}
	console.error("OS file operation did not finish", {
		outputId,
		exception: safeExceptionTopology(error),
	});
	return {
		outputId,
		code: ErrorCodes.SERVICE_UNAVAILABLE,
		message:
			"The operation did not finish. Read the file again before retrying.",
	};
}

/** Bound concurrent transfers and dependency checks even for a full selection. */
export async function mapOutputBatches<T>(
	ids: readonly string[],
	apply: (id: string) => Promise<T>,
) {
	const results: T[] = [];
	for (let offset = 0; offset < ids.length; offset += 8)
		results.push(
			...(await Promise.all(ids.slice(offset, offset + 8).map(apply))),
		);
	return results;
}

export async function applyOutputBatch<T>(
	outputIds: readonly string[],
	apply: (outputId: string) => Promise<T>,
) {
	const applied: T[] = [];
	const refused: ReturnType<typeof outputRefusal>[] = [];
	const results = await mapOutputBatches(
		[...new Set(outputIds)],
		async (id) => {
			try {
				return { applied: await apply(id) };
			} catch (error) {
				return { refused: outputRefusal(id, error) };
			}
		},
	);
	for (const result of results) {
		if (result.refused) refused.push(result.refused);
		else applied.push(result.applied);
	}
	return { applied, refused };
}
