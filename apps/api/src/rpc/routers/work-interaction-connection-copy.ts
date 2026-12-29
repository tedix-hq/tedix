import { ConnectionAccessRequestSchema } from "@tedix/api-contract/schemas/connection-credentials";
import {
	buildConnectionProviderMaps,
	listConnectionProviders,
} from "@tedix/db/queries/connection-providers";
import type { BaseContext } from "../orpc";
import { loadShownProviderApps } from "./connections/saved-provider-apps";
import type { InteractionRow } from "./work-interactions-shared";

export async function connectionAccessPrompts(
	context: Pick<BaseContext, "db" | "env" | "waitUntil">,
	rows: readonly InteractionRow[],
) {
	const prompts = new Map<string, string>();
	const unnamed = rows.flatMap((row) => {
		if (row.creatorType !== "system" || row.creatorId !== "tedix") return [];
		const access = ConnectionAccessRequestSchema.safeParse(
			row.metadata?.connectionAccess,
		).data;
		if (!access) return [];
		// Older cards saved the effects as separate sentences, without a recommendation.
		const prompt = row.prompt.replace(
			/\. Approve to allow (this tedi|this skill revision, and later ones that need no more access)\. Decline to keep access blocked\.$/,
			(_, allowed: string) =>
				`; approve to allow ${allowed.replace(", and", " and")}, or decline to keep access blocked (recommended unless you expect this request).`,
		);
		if (prompt !== row.prompt) prompts.set(row.id, prompt);
		const scope =
			access.scope === "user" ? "your personal" : "the organization’s";
		const prefix = `needs your permission to use ${scope} `;
		const marker = ["unnamed app", access.providerId, ""]
			.map((name) => `${prefix}${name} connection`)
			.find((text) => row.prompt.includes(text));
		return marker
			? [{ id: row.id, prompt, providerId: access.providerId, marker, prefix }]
			: [];
	});
	if (!unnamed.length) return prompts;

	const { byId, byDescopeAppId } = buildConnectionProviderMaps(
		await listConnectionProviders(context.db),
	);
	const registryName = (id: string) =>
		(byDescopeAppId.get(id) ?? byId.get(id))?.name.trim();
	const missing = [
		...new Set(unnamed.map(({ providerId }) => providerId)),
	].filter((id) => !registryName(id));
	const vaultApps = missing.length
		? await loadShownProviderApps(context, Promise.resolve(missing)).catch(
				() => undefined,
			)
		: undefined;
	const vaultNames = new Map(vaultApps?.data?.map((app) => [app.id, app.name]));
	for (const { id, prompt, providerId, marker, prefix } of unnamed) {
		const name =
			registryName(providerId) ||
			vaultNames.get(providerId)?.trim() ||
			"unnamed app";
		prompts.set(
			id,
			prompt.replace(marker, () => `${prefix}${name} connection`),
		);
	}
	return prompts;
}
