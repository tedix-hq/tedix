import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { findProviderExecutionAdmission } from "@tedix/db/queries/provider-executions";

const REPLAY_READ_ATTEMPT_TIMEOUT_MS = 1_000;

export async function readProviderExecutionReplay(
	...args: Parameters<typeof findProviderExecutionAdmission>
) {
	async function attempt() {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				findProviderExecutionAdmission(...args),
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new Error("Provider execution replay read timed out")),
						REPLAY_READ_ATTEMPT_TIMEOUT_MS,
					);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}

	try {
		// Both attempts are read-only. An unavailable read cannot prove absence.
		return await attempt().catch(() => attempt());
	} catch (cause) {
		throw baseErrorConstructors.SERVICE_UNAVAILABLE({
			message: "Inference admission replay read unavailable; retry shortly.",
			cause,
		});
	}
}
