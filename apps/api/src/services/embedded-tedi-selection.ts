import { ORPCError } from "@orpc/server";
import {
	EmbeddedTediSelectionPolicySchema,
	type EmbeddedTediSelectionPolicy,
} from "@tedix/api-contract/schemas/embedded-widget-access";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import type { BaseContext } from "../rpc/orpc";

export async function resolveEmbeddedTediSelection(
	context: BaseContext,
	organizationId: string,
	policy: EmbeddedTediSelectionPolicy | null | undefined,
	selectedTediId?: string,
	options: {
		/**
		 * The OS quick chat of an organization that never published widget
		 * tedis: every active tedi of the organization is selectable and the
		 * tedi the host already cleared access for is the default. External
		 * hosts keep the explicit policy requirement.
		 */
		unconfiguredFallback?: "organization";
	} = {},
) {
	const parsed = EmbeddedTediSelectionPolicySchema.safeParse(policy);
	// A published selection is checked before reading any tedi record, so an
	// unlisted tedi is refused without touching the roster. Only an
	// organization that never published one may fall back to its active tedis.
	if (parsed.success) {
		const id = selectedTediId ?? parsed.data.defaultTediId;
		if (!parsed.data.allowedTediIds.includes(id))
			throw new ORPCError("FORBIDDEN", {
				message: "This tedi is not available in this widget",
			});
	} else if (options.unconfiguredFallback !== "organization" || !selectedTediId)
		throw new ORPCError("FORBIDDEN", {
			message: "Configure the widget's selectable tedis and default first",
		});
	const active = (
		await getTedisByOrganization(context.db, organizationId)
	).filter((row) => row.status === "active" && !row.retiredAt);
	const selection = parsed.success
		? parsed.data
		: selectedTediId && active.some((row) => row.id === selectedTediId)
			? {
					defaultTediId: selectedTediId,
					allowedTediIds: active.map((row) => row.id),
				}
			: null;
	if (!selection)
		throw new ORPCError("FORBIDDEN", {
			message: "Configure the widget's selectable tedis and default first",
		});
	const id = selectedTediId ?? selection.defaultTediId;
	const rows = active.filter((row) =>
		selection.allowedTediIds.includes(row.id),
	);
	const tedi = rows.find((row) => row.id === id);
	// A listed tedi that is retired, paused or gone stays unavailable until an
	// admin edits the widget, so retrying cannot help.
	if (!tedi)
		throw new ORPCError("CONFLICT", {
			message:
				"The selected tedi is no longer active. Ask an admin to update the widget's selectable tedis",
			data: { reason: "tedi_unavailable", retryable: false },
		});
	return {
		tedi,
		tediSelection: {
			defaultTediId: selection.defaultTediId,
			selectedTediId: id,
			tedis: rows.map((row) => ({
				id: row.id,
				name: row.displayName || row.name,
			})),
		},
	};
}
export async function validateEmbeddedTediSelection(
	context: BaseContext,
	organizationId: string,
	policy: EmbeddedTediSelectionPolicy,
) {
	const rows = await getTedisByOrganization(context.db, organizationId);
	if (
		policy.allowedTediIds.some(
			(id) =>
				!rows.some(
					(row) => row.id === id && row.status === "active" && !row.retiredAt,
				),
		)
	)
		throw new ORPCError("BAD_REQUEST", {
			message: "Choose active tedis belonging to this organization",
		});
}
