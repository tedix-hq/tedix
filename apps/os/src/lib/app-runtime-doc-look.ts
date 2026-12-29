import { appRuntimePermission } from "@tedix/api-contract/utils/app-runtime";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { outputAssetDigest } from "@tedix/api-contract/utils/os-output-assets";
import type { AppRuntimeHostDeps } from "./app-runtime-host-types";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";
import { boundOutputId } from "./app-runtime-slots";

/** The looks and templates a workspace keeps for its documents. */
export async function workspaceDocumentLook(
	deps: AppRuntimeHostDeps,
	args: unknown,
): Promise<AppRuntimeHostResult> {
	if (!isRecord(args) || typeof args.slot !== "string")
		return { ok: false, error: "bad_arguments" };
	const { context, workspaceLooks } = deps;
	if (
		!workspaceLooks ||
		!context.capabilities?.includes("docs.workspaceLook") ||
		!appRuntimePermission({
			...context,
			operation: "outputs.write",
			slot: args.slot,
		}).allowed
	)
		return { ok: false, error: "not_permitted" };
	const outputId = await boundOutputId(deps, args.slot);
	if (!outputId) return { ok: false, error: "slot_unbound" };
	if (args.action === "list")
		return {
			ok: true,
			value: (await workspaceLooks.list()).filter(({ id }) => id !== outputId),
		};
	if (args.action === "use" && typeof args.id === "string") {
		const known = (await workspaceLooks.list()).some(
			({ id }) => id === args.id,
		);
		const content = known ? await deps.readOutput(args.id) : undefined;
		const look =
			content?.kind === "document" ? content.appearance?.look : undefined;
		if (!look) return { ok: false, error: "bad_arguments" };
		if (!look.logo || !outputAssetDigest(look.logo.src))
			return { ok: true, value: look };
		// A stored picture belongs to one file, so this document stores its own.
		const { workspaceId } = context;
		const dataUrl = await deps.readOutputImage?.({
			workspaceId,
			outputId: args.id,
			slot: args.slot,
			url: look.logo.src,
		});
		const src =
			dataUrl &&
			(await deps.uploadOutputImage?.({ workspaceId, outputId, dataUrl }));
		if (!src) return { ok: false, error: "host_unavailable" };
		return { ok: true, value: { ...look, logo: { ...look.logo, src } } };
	}
	if (
		args.action === "save" &&
		typeof args.title === "string" &&
		args.title.trim() &&
		(args.savedAs === "look" || args.savedAs === "template")
	) {
		const value = await workspaceLooks.save({
			outputId,
			title: args.title.trim().slice(0, 120),
			savedAs: args.savedAs,
		});
		deps.onWrite?.();
		return { ok: true, value: { id: value.id } };
	}
	return { ok: false, error: "bad_arguments" };
}
