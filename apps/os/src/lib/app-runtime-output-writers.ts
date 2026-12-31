import { OsOutputContentInputSchema } from "@tedix/api-contract/schemas/os-output-content";
import { OsOutputContentPatchSchema } from "@tedix/api-contract/schemas/os-output-patch";
import {
	appRuntimeMaySuggest,
	appRuntimePermission,
} from "@tedix/api-contract/utils/app-runtime";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { OS_OUTPUT_ASSET_MAX_BYTES } from "@tedix/api-contract/utils/os-output-assets";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import type { AppRuntimeHostDeps } from "./app-runtime-host-types";
import { outputPayloadTooLarge } from "./app-runtime-output-size";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";
import { boundOutputId, slotOutputId } from "./app-runtime-slots";

export async function replaceOutput(
	deps: AppRuntimeHostDeps,
	args: unknown,
): Promise<AppRuntimeHostResult> {
	const { context } = deps;
	if (
		!isRecord(args) ||
		typeof args.slot !== "string" ||
		!Number.isInteger(args.expectedRevision) ||
		Number(args.expectedRevision) < 1 ||
		(args.expectedRevisionId !== undefined &&
			(typeof args.expectedRevisionId !== "string" ||
				args.expectedRevisionId.length === 0))
	)
		return { ok: false, error: "bad_arguments" };
	if (outputPayloadTooLarge(args.content))
		return { ok: false, error: "too_large" };
	const content = OsOutputContentInputSchema.safeParse(args.content);
	if (!content.success) return { ok: false, error: "bad_arguments" };
	const permission = appRuntimePermission({
		role: context.role,
		operation: "outputs.write",
		grants: context.grants,
		slot: args.slot,
	});
	if (!permission.allowed)
		return { ok: false, error: "not_permitted", detail: permission.reason };
	const outputId = await boundOutputId(deps, args.slot);
	if (!outputId) return { ok: false, error: "slot_unbound" };
	if (!deps.replaceOutput) return { ok: false, error: "host_unavailable" };
	let value: unknown;
	try {
		value = await deps.replaceOutput({
			workspaceId: context.workspaceId,
			outputId,
			content: canonicalizeOutputContent(content.data),
			expectedRevision: Number(args.expectedRevision),
			...(typeof args.expectedRevisionId === "string" && {
				expectedRevisionId: args.expectedRevisionId,
			}),
		});
	} catch (error) {
		if (
			isRecord(error) &&
			error.code === "CONFLICT" &&
			isRecord(error.data) &&
			Number.isSafeInteger(error.data.currentRevision) &&
			(args.expectedRevisionId !== undefined ||
				(error.data.expectedRevision === args.expectedRevision &&
					Number(error.data.currentRevision) > Number(args.expectedRevision)))
		)
			return {
				ok: false,
				error: "revision_conflict",
				detail: `A newer revision (${error.data.currentRevision}) has been saved. Your changes have not replaced it`,
			};
		// The server refused the content itself: sending it again cannot work.
		if (
			isRecord(error) &&
			error.code === "BAD_REQUEST" &&
			typeof error.message === "string"
		)
			return { ok: false, error: "bad_arguments", detail: error.message };
		throw error;
	}
	deps.onWrite?.();
	return { ok: true, value };
}

export async function patchOutput(
	deps: AppRuntimeHostDeps,
	args: unknown,
): Promise<AppRuntimeHostResult> {
	const { context } = deps;
	if (
		!isRecord(args) ||
		typeof args.slot !== "string" ||
		!Number.isInteger(args.baseRevision) ||
		Number(args.baseRevision) < 1 ||
		(args.liveSeq !== undefined &&
			(!Number.isSafeInteger(args.liveSeq) || Number(args.liveSeq) < 0))
	)
		return { ok: false, error: "bad_arguments" };
	if (outputPayloadTooLarge(args.patch))
		return { ok: false, error: "too_large" };
	const patch = OsOutputContentPatchSchema.safeParse(args.patch);
	if (!patch.success) return { ok: false, error: "bad_arguments" };
	// Whoever may replace a file's whole body may also change part of it.
	const slot = args.slot;
	const permission = (["outputs.patch", "outputs.write"] as const)
		.map((operation) =>
			appRuntimePermission({
				role: context.role,
				operation,
				grants: context.grants,
				slot,
			}),
		)
		.sort((a, b) => Number(b.allowed) - Number(a.allowed))[0]!;
	const suggesting = args.suggesting === true;
	if (
		!permission.allowed &&
		!(suggesting && appRuntimeMaySuggest({ ...context, slot }))
	)
		return { ok: false, error: "not_permitted", detail: permission.reason };
	const outputId = await slotOutputId(deps, slot);
	if (outputId === null) return { ok: false, error: "slot_unbound" };
	if (!deps.patchOutput) return { ok: false, error: "host_unavailable" };
	let value: unknown;
	try {
		value = await deps.patchOutput({
			workspaceId: context.workspaceId,
			outputId,
			slot,
			baseRevision: Number(args.baseRevision),
			patch: patch.data,
			explicit: args.explicit === true,
			...(suggesting ? { suggesting } : {}),
			...(args.liveSeq === undefined ? {} : { liveSeq: Number(args.liveSeq) }),
		});
	} catch (error) {
		if (
			isRecord(error) &&
			error.code === "CONFLICT" &&
			isRecord(error.data) &&
			Number.isSafeInteger(error.data.currentRevision)
		) {
			const parts = Array.isArray(error.data.parts)
				? error.data.parts.filter((part) => typeof part === "string")
				: [];
			return {
				ok: false,
				error: "revision_conflict",
				detail: `A newer revision (${error.data.currentRevision}) has been saved. Your changes have not replaced it${parts.length ? `: both changed ${parts.slice(0, 5).join(", ")}` : ""}`,
			};
		}
		// The server refused the change itself: sending it again cannot work.
		if (
			isRecord(error) &&
			error.code === "BAD_REQUEST" &&
			typeof error.message === "string"
		)
			return { ok: false, error: "bad_arguments", detail: error.message };
		throw error;
	}
	deps.onWrite?.(outputId || undefined);
	return { ok: true, value };
}

export async function uploadOutputImage(
	deps: AppRuntimeHostDeps,
	args: unknown,
): Promise<AppRuntimeHostResult> {
	const { context } = deps;
	if (
		!isRecord(args) ||
		typeof args.slot !== "string" ||
		typeof args.dataUrl !== "string" ||
		!/^data:image\//i.test(args.dataUrl)
	)
		return { ok: false, error: "bad_arguments" };
	// Base64 text is a third longer than the bytes it carries.
	if (args.dataUrl.length > OS_OUTPUT_ASSET_MAX_BYTES * 1.4)
		return { ok: false, error: "too_large" };
	const permission = appRuntimePermission({
		role: context.role,
		operation: "outputs.write",
		grants: context.grants,
		slot: args.slot,
	});
	if (!permission.allowed)
		return { ok: false, error: "not_permitted", detail: permission.reason };
	const outputId = await boundOutputId(deps, args.slot);
	if (!outputId) return { ok: false, error: "slot_unbound" };
	if (!deps.uploadOutputImage) return { ok: false, error: "host_unavailable" };
	try {
		return {
			ok: true,
			value: {
				reference: await deps.uploadOutputImage({
					workspaceId: context.workspaceId,
					outputId,
					dataUrl: args.dataUrl,
				}),
			},
		};
	} catch (error) {
		// The server refused the image itself: sending it again cannot work.
		if (
			isRecord(error) &&
			error.code === "BAD_REQUEST" &&
			typeof error.message === "string"
		)
			return { ok: false, error: "bad_arguments", detail: error.message };
		throw error;
	}
}
