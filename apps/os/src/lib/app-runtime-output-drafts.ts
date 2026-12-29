import { OsOutputContentInputSchema } from "@tedix/api-contract/schemas/os-output-content";
import {
	appRuntimeMaySuggest,
	appRuntimePermission,
} from "@tedix/api-contract/utils/app-runtime";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import type { AppRuntimeHostDeps } from "./app-runtime-host-types";
import { outputPayloadTooLarge } from "./app-runtime-output-size";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";
import { boundOutputId } from "./app-runtime-slots";
import { forgetUnsavedWords, keepUnsavedWords } from "./unsaved-words-notice";

export async function handleDraftCall(
	deps: AppRuntimeHostDeps,
	args: unknown,
	method: string,
): Promise<AppRuntimeHostResult> {
	const { context } = deps;
	if (
		!isRecord(args) ||
		typeof args.slot !== "string" ||
		typeof args.outputId !== "string"
	)
		return { ok: false, error: "bad_arguments" };
	// Where the server
	// resolves slots, the id the app read with the file names them.
	const outputId = deps.serverResolvesSlots
		? args.outputId
		: await boundOutputId(deps, args.slot);
	if (!outputId || outputId !== args.outputId)
		return { ok: false, error: "slot_unbound" };
	// A draft of the bound file belongs to the gadget, not to one app
	// code revision: a live editor upgraded by the server must still
	// find the unsaved changes it wrote before the upgrade.
	const key = `${context.workspaceId}:${context.gadget.id}:${deps.appRevisionId ?? "current"}:${outputId}`;
	if (
		(!appRuntimePermission({
			role: context.role,
			operation: "outputs.write",
			grants: context.grants,
			slot: args.slot,
		}).allowed &&
			!appRuntimeMaySuggest({ ...context, slot: args.slot })) ||
		!appRuntimePermission({
			role: context.role,
			operation: "outputs.read",
			grants: context.grants,
			slot: args.slot,
		}).allowed
	) {
		deps.drafts?.delete(key);
		return { ok: false, error: "not_permitted" };
	}
	if (!deps.drafts) return { ok: false, error: "host_unavailable" };
	if (method === "app.draft.clear") {
		if (args.lost !== true) forgetUnsavedWords(outputId);
		deps.drafts.delete(key);
		return { ok: true, value: null };
	}
	if (method === "app.draft.read") {
		await deps.drafts.recover?.(key).catch(() => undefined);
		// Opening a file with nothing kept needs no second read of it.
		if (!deps.drafts.has(key)) return { ok: true, value: null };
		try {
			const current = deps.serverResolvesSlots
				? await deps.readSlot!(args.slot)
				: await deps.readOutput(outputId);
			const draft = deps.drafts.get(key);
			if (draft && draft.content.kind !== current.kind) {
				deps.drafts.delete(key);
				return { ok: true, value: null };
			}
			return { ok: true, value: draft ? structuredClone(draft) : null };
		} catch (error) {
			deps.drafts.delete(key);
			throw error;
		}
	}
	if (!Number.isInteger(args.revision) || Number(args.revision) < 1)
		return { ok: false, error: "bad_arguments" };
	if (outputPayloadTooLarge(args.content) || outputPayloadTooLarge(args.unsent))
		return { ok: false, error: "too_large" };
	const content = OsOutputContentInputSchema.safeParse(args.content);
	if (!content.success) return { ok: false, error: "bad_arguments" };
	if (typeof args.words === "string")
		keepUnsavedWords(outputId, args.words.slice(0, 4_000));
	deps.drafts.set(key, {
		revision: Number(args.revision),
		content: canonicalizeOutputContent(content.data),
		...(isRecord(args.unsent) ? { unsent: args.unsent } : {}),
		...(isRecord(args.sent) ? { sent: args.sent } : {}),
		...(isRecord(args.suggesting) ? { suggesting: args.suggesting } : {}),
	});
	return { ok: true, value: null };
}
