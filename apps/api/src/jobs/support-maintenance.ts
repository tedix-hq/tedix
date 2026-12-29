import { coreDb } from "@tedix/db/core-store/scope";
import { getSupportConfiguration } from "@tedix/db/queries/support/configuration";
import {
	clearExpiredSupportDiagnostics,
	listPendingSupportMirrors,
} from "@tedix/db/queries/support/tickets";
import { deliverSupportTicket } from "../services/support";

export async function maintainSupport(
	env: CloudflareEnv,
): Promise<Record<string, number>> {
	const db = coreDb(env),
		config = await getSupportConfiguration(db);
	if (!config) return { mirrors: 0, expired: 0 };
	const expired = await clearExpiredSupportDiagnostics(
		db,
		config.platformOrgId,
	);
	if (!config.enabled) return { mirrors: 0, expired };
	let mirrors = 0;
	for (const ticket of await listPendingSupportMirrors(
		db,
		config.platformOrgId,
	)) {
		await deliverSupportTicket({ db }, ticket);
		mirrors++;
	}
	return { mirrors, expired };
}
