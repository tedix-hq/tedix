import {
	OS_PREFERENCES_NAMESPACE,
	OsUserPreferencesSchema,
} from "@tedix/api-contract/schemas/user-settings";
import { resolveCardReaderUserId } from "@tedix/db/queries/work-items/card-style-rules";
import { getUserConfig } from "@tedix/db/queries/user-configs";
import type { BaseContext } from "../rpc/context";

/** Settings are resolved from the active reader's own profile, never the organization. */
export async function cardReaderPreferences(
	db: BaseContext["db"],
	orgId: string,
	targetId: string | null,
) {
	const defaults = { language: null, writingStyle: "" };
	if (!targetId) return defaults;
	try {
		const userId = await resolveCardReaderUserId(db, orgId, targetId);
		if (!userId) return defaults;
		const row = await getUserConfig(db, {
			userId,
			namespace: OS_PREFERENCES_NAMESPACE,
			key: orgId,
		});
		const cards = OsUserPreferencesSchema.safeParse(row?.value).data
			?.decisionCards;
		return {
			language: cards?.language ?? null,
			writingStyle: cards?.writingStyle ?? "",
		};
	} catch {
		return defaults;
	}
}
