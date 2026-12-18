import { OsOutputContentInputSchema } from "@tedix/api-contract/schemas/os-output-content";
import { appRuntimePermission } from "@tedix/api-contract/utils/app-runtime";
import { OS_OUTPUT_CONTENT_MAX_BYTES } from "@tedix/api-contract/utils/os-output-limits";
import {
	OS_OUTPUT_ASSET_MAX_BYTES,
	outputAssetDigest,
} from "@tedix/api-contract/utils/os-output-assets";
import { OsOutputContentPatchSchema } from "@tedix/api-contract/schemas/os-output-patch";
import { evaluateWorkbook } from "./workbook-formulas";
import {
	canonicalizeOutputContent,
	projectWorkbook,
} from "@tedix/api-contract/utils/os-output-content";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";
import type { AppRuntimeHostDeps } from "./app-runtime-host";
import { boundOutputId, slotOutputId } from "./app-runtime-slots";

/** Whether content is more than one save may carry. */
const tooLarge = (content: unknown) =>
	new TextEncoder().encode(JSON.stringify(content) ?? "").length >
	OS_OUTPUT_CONTENT_MAX_BYTES;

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

const LIVE_ACTIONS = ["join", "ops", "stamp", "leave"] as const;

export async function liveOutput(
	deps: AppRuntimeHostDeps,
	args: unknown,
): Promise<AppRuntimeHostResult> {
	const { context } = deps;
	if (
		!isRecord(args) ||
		typeof args.slot !== "string" ||
		!LIVE_ACTIONS.includes(args.action as (typeof LIVE_ACTIONS)[number])
	)
		return { ok: false, error: "bad_arguments" };
	if (tooLarge(args)) return { ok: false, error: "too_large" };
	const action = args.action as (typeof LIVE_ACTIONS)[number];
	const slot = args.slot;
	// Following a file needs read access; changing it, write access.
	const operations =
		action === "join" || action === "leave"
			? (["outputs.read"] as const)
			: (["outputs.patch", "outputs.write"] as const);
	const permission = operations
		.map((operation) =>
			appRuntimePermission({
				role: context.role,
				operation,
				grants: context.grants,
				slot,
			}),
		)
		.sort((a, b) => Number(b.allowed) - Number(a.allowed))[0]!;
	if (!permission.allowed) return { ok: false, error: "not_permitted" };
	if (deps.serverResolvesSlots || !deps.liveOutput)
		return { ok: false, error: "host_unavailable" };
	try {
		const outputId = await boundOutputId(deps, slot);
		if (outputId === null) return { ok: false, error: "slot_unbound" };
		return {
			ok: true,
			value: await deps.liveOutput({ outputId, action, args }),
		};
	} catch (error) {
		// The room currently sends failures as text. Recognize only its fixed
		// messages and never forward exception text to the sandbox.
		switch (error instanceof Error ? error.message : undefined) {
			case "This document is too large to share live; changes still save normally.":
				return { ok: false, error: "too_large" };
			case "You can no longer edit this file.":
				return { ok: false, error: "not_permitted" };
			default:
				return { ok: false, error: "host_unavailable" };
		}
	}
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

export async function replaceOutput(
	deps: AppRuntimeHostDeps,
	args: unknown,
): Promise<AppRuntimeHostResult> {
	const { context } = deps;
	if (
		!isRecord(args) ||
		typeof args.slot !== "string" ||
		!Number.isInteger(args.expectedRevision) ||
		Number(args.expectedRevision) < 1
	)
		return { ok: false, error: "bad_arguments" };
	if (tooLarge(args.content)) return { ok: false, error: "too_large" };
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
		});
	} catch (error) {
		if (
			isRecord(error) &&
			error.code === "CONFLICT" &&
			isRecord(error.data) &&
			error.data.expectedRevision === args.expectedRevision &&
			Number.isSafeInteger(error.data.currentRevision) &&
			Number(error.data.currentRevision) > Number(args.expectedRevision)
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
		Number(args.baseRevision) < 1
	)
		return { ok: false, error: "bad_arguments" };
	if (tooLarge(args.patch)) return { ok: false, error: "too_large" };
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
	if (!permission.allowed)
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
	// Unsaved changes stay in this page's memory. Where the server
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
		!appRuntimePermission({
			role: context.role,
			operation: "outputs.write",
			grants: context.grants,
			slot: args.slot,
		}).allowed ||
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
		deps.drafts.delete(key);
		return { ok: true, value: null };
	}
	if (method === "app.draft.read") {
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
	if (tooLarge(args.content)) return { ok: false, error: "too_large" };
	const content = OsOutputContentInputSchema.safeParse(args.content);
	if (!content.success) return { ok: false, error: "bad_arguments" };
	deps.drafts.set(key, {
		revision: Number(args.revision),
		content: canonicalizeOutputContent(content.data),
	});
	return { ok: true, value: null };
}

export function evaluateSheet(
	deps: AppRuntimeHostDeps,
	args: unknown,
): AppRuntimeHostResult {
	const { context } = deps;
	if (context.role === "viewer") return { ok: false, error: "not_permitted" };
	if (!isRecord(args)) return { ok: false, error: "bad_arguments" };
	if (tooLarge(args.content)) return { ok: false, error: "too_large" };
	const parsed = OsOutputContentInputSchema.safeParse(args.content);
	if (!parsed.success) return { ok: false, error: "bad_arguments" };
	const content = canonicalizeOutputContent(parsed.data);
	if (content.kind !== "sheet") return { ok: false, error: "bad_arguments" };
	return {
		ok: true,
		value: projectWorkbook(evaluateWorkbook(content.workbook)),
	};
}
