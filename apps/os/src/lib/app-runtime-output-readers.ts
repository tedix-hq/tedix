import { appRuntimePermission } from "@tedix/api-contract/utils/app-runtime";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { outputAssetDigest } from "@tedix/api-contract/utils/os-output-assets";
import type { AppRuntimeHostDeps } from "./app-runtime-host-types";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";
import { boundOutputId, slotOutputId } from "./app-runtime-slots";

export async function readOutput(
	deps: AppRuntimeHostDeps,
	args: unknown,
): Promise<AppRuntimeHostResult> {
	const { context } = deps;
	if (!isRecord(args) || typeof args.slot !== "string")
		return { ok: false, error: "bad_arguments", detail: "slot" };
	const permission = appRuntimePermission({
		role: context.role,
		operation: "outputs.read",
		grants: context.grants,
		slot: args.slot,
	});
	if (!permission.allowed)
		return { ok: false, error: "not_permitted", detail: permission.reason };
	if (deps.readSlot) return { ok: true, value: await deps.readSlot(args.slot) };
	const outputId = await boundOutputId(deps, args.slot);
	if (!outputId) return { ok: false, error: "slot_unbound" };
	return { ok: true, value: await deps.readOutput(outputId) };
}

export async function readOutputRevision(
	deps: AppRuntimeHostDeps,
	args: unknown,
): Promise<AppRuntimeHostResult> {
	const { context } = deps;
	if (!isRecord(args) || typeof args.slot !== "string")
		return { ok: false, error: "bad_arguments", detail: "slot" };
	const permission = appRuntimePermission({
		role: context.role,
		operation: "outputs.read",
		grants: context.grants,
		slot: args.slot,
	});
	if (!permission.allowed)
		return { ok: false, error: "not_permitted", detail: permission.reason };
	if (!deps.readOutputRevision) return { ok: false, error: "host_unavailable" };
	const outputId = await slotOutputId(deps, args.slot);
	if (outputId === null) return { ok: false, error: "slot_unbound" };
	if (
		args.revision !== undefined &&
		(!Number.isInteger(args.revision) || Number(args.revision) < 1)
	)
		return { ok: false, error: "bad_arguments", detail: "revision" };
	return {
		ok: true,
		value: await deps.readOutputRevision(
			outputId,
			args.revision === undefined ? undefined : Number(args.revision),
			args.slot,
			...(args.fresh === true ? [true] : []),
		),
	};
}

export async function readOutputChanges(
	deps: AppRuntimeHostDeps,
	args: unknown,
): Promise<AppRuntimeHostResult> {
	const { context } = deps;
	if (
		!isRecord(args) ||
		typeof args.slot !== "string" ||
		!Number.isInteger(args.sinceRevision) ||
		Number(args.sinceRevision) < 1
	)
		return { ok: false, error: "bad_arguments" };
	const permission = appRuntimePermission({
		role: context.role,
		operation: "outputs.read",
		grants: context.grants,
		slot: args.slot,
	});
	if (!permission.allowed)
		return { ok: false, error: "not_permitted", detail: permission.reason };
	const outputId = await slotOutputId(deps, args.slot);
	if (outputId === null) return { ok: false, error: "slot_unbound" };
	if (!deps.readOutputChanges) return { ok: false, error: "host_unavailable" };
	return {
		ok: true,
		value: await deps.readOutputChanges({
			workspaceId: context.workspaceId,
			outputId,
			slot: args.slot,
			sinceRevision: Number(args.sinceRevision),
		}),
	};
}

export async function readOutputImage(
	deps: AppRuntimeHostDeps,
	args: unknown,
): Promise<AppRuntimeHostResult> {
	const { context } = deps;
	if (
		!isRecord(args) ||
		typeof args.slot !== "string" ||
		typeof args.url !== "string" ||
		args.url.length > 2_000 ||
		(!/^https:\/\//i.test(args.url) && !outputAssetDigest(args.url))
	)
		return { ok: false, error: "bad_arguments" };
	const permission = appRuntimePermission({
		role: context.role,
		operation: "outputs.read",
		grants: context.grants,
		slot: args.slot,
	});
	if (!permission.allowed)
		return { ok: false, error: "not_permitted", detail: permission.reason };
	const outputId = await slotOutputId(deps, args.slot);
	if (outputId === null) return { ok: false, error: "slot_unbound" };
	if (!deps.readOutputImage) return { ok: false, error: "host_unavailable" };
	return {
		ok: true,
		value: {
			dataUrl: await deps.readOutputImage({
				workspaceId: context.workspaceId,
				outputId,
				slot: args.slot,
				url: args.url,
			}),
		},
	};
}
