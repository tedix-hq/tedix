import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { logKernelVoiceFailure } from "./kernel-voice-log";

const WAIT_MS = 1_500;

/** The names to listen for; none when they cannot be read in time. */
export async function dictationNames(
	env: CoreStoreEnv,
	person: { organizationId: string; userId: string },
): Promise<string[]> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		// Voice DOs are eagerly exported; keep the database graph off startup.
		const [{ coreQueryDb, withCoreStore }, { listDictationNames }] =
			await Promise.all([
				import("@tedix/db/core-store/scope"),
				import("@tedix/db/queries/dictation-names"),
			]);
		return await Promise.race([
			withCoreStore(env, () => listDictationNames(coreQueryDb(env), person)),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("Dictation names took too long")),
					WAIT_MS,
				);
			}),
		]);
	} catch (error) {
		logKernelVoiceFailure("voice.dictation_names_unavailable", error, {
			organizationId: person.organizationId,
		});
		return [];
	} finally {
		clearTimeout(timer);
	}
}
