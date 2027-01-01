import {
	APP_RUNTIME_DOWNLOAD_EXTENSIONS,
	APP_RUNTIME_DOWNLOAD_MAX_TEXT_LENGTH,
	AppRuntimeDownloadTypeSchema,
	type AppRuntimeExportFormat,
} from "@tedix/api-contract/schemas/os-app-runtime";
import { OsOutputExportFormatSchema } from "@tedix/api-contract/schemas/os-output-content";
import { appRuntimePermission } from "@tedix/api-contract/utils/app-runtime";
import { OS_OUTPUT_CONTENT_MAX_BYTES } from "@tedix/api-contract/utils/os-output-limits";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	APP_RUNTIME_EXPORT_METHOD,
	APP_RUNTIME_EXPORT_RESULT_METHOD,
	type AppRuntimeHostResult,
} from "./app-runtime-protocol";
import type { AppRuntimeHostDeps } from "./app-runtime-host-types";
import { boundOutputId } from "./app-runtime-slots";

function isAppDownloadText(text: unknown): text is string {
	return (
		typeof text === "string" &&
		text.length <= APP_RUNTIME_DOWNLOAD_MAX_TEXT_LENGTH
	);
}

function downloadAppText(
	filename: string,
	mimeType: keyof typeof APP_RUNTIME_DOWNLOAD_EXTENSIONS,
	text: string,
): string {
	// oxlint-disable-next-line no-control-regex
	const safeFilename = filename.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_");
	const url = URL.createObjectURL(
		new Blob([text], { type: `${mimeType};charset=utf-8` }),
	);
	const link = document.createElement("a");
	link.href = url;
	link.download = safeFilename;
	document.body.append(link);
	link.click();
	link.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
	return safeFilename;
}

/** A file the running app exported, before it is downloaded or saved elsewhere. */
export type AppRuntimeExportedFile = {
	fileName: string;
	mimeType: AppRuntimeExportFormat["mimeType"];
	text: string;
};

/**
 * Request an export from the already running app, through its own sandbox
 * proxy. The file downloads unless the caller delivers it somewhere else.
 */
export async function requestAppRuntimeExport(
	proxy: Window,
	format: AppRuntimeExportFormat,
	appName: string,
	signal: AbortSignal,
	deliver?: (file: AppRuntimeExportedFile) => Promise<void>,
): Promise<void> {
	const text = await new Promise<string>((resolve, reject) => {
		const id = crypto.randomUUID();
		const origin = window.location.origin;
		const finish = () => {
			clearTimeout(timeout);
			window.removeEventListener("message", receive);
			signal.removeEventListener("abort", cancel);
		};
		const cancel = () => {
			finish();
			reject(new Error("The app could not finish the export."));
		};
		const receive = (event: MessageEvent) => {
			if (event.source !== proxy || event.origin !== origin) return;
			const data = event.data;
			if (
				!isRecord(data) ||
				data.jsonrpc !== "2.0" ||
				data.method !== APP_RUNTIME_EXPORT_RESULT_METHOD ||
				!isRecord(data.params) ||
				data.params.id !== id
			)
				return;
			finish();
			const { text } = data.params;
			if (
				typeof text !== "string" ||
				text.length > OS_OUTPUT_CONTENT_MAX_BYTES ||
				new TextEncoder().encode(text).length > OS_OUTPUT_CONTENT_MAX_BYTES
			) {
				reject(new Error("The app did not return a supported file."));
				return;
			}
			resolve(text);
		};
		const timeout = setTimeout(cancel, 30_000);
		if (signal.aborted) return cancel();
		signal.addEventListener("abort", cancel, { once: true });
		window.addEventListener("message", receive);
		proxy.postMessage(
			{
				jsonrpc: "2.0",
				method: APP_RUNTIME_EXPORT_METHOD,
				params: { id, handler: format.handler },
			},
			origin,
		);
	});
	signal.throwIfAborted();
	const extension = APP_RUNTIME_DOWNLOAD_EXTENSIONS[format.mimeType];
	const stem = appName
		.replace(/[\\/:*?"<>|\p{Cc}]/gu, "")
		.slice(0, 190)
		.replace(/^[.\s]+|[.\s]+$/g, "");
	const fileName = `${stem || "export"}.${extension}`;
	if (deliver) await deliver({ fileName, mimeType: format.mimeType, text });
	else downloadAppText(fileName, format.mimeType, text);
}

export async function exportOutput(
	deps: AppRuntimeHostDeps,
	args: unknown,
): Promise<AppRuntimeHostResult> {
	const { context } = deps;
	const format = OsOutputExportFormatSchema.safeParse(
		isRecord(args) ? args.format : null,
	);
	const linkedSheetView =
		isRecord(args) && args.linkedSheetView !== undefined
			? (
					await import("@tedix/api-contract/schemas/os-output-presentation")
				).OsSlideSheetViewSchema.safeParse(args.linkedSheetView)
			: undefined;
	if (
		!isRecord(args) ||
		typeof args.slot !== "string" ||
		!format.success ||
		linkedSheetView?.success === false ||
		(args.revisionHeader !== undefined &&
			typeof args.revisionHeader !== "boolean") ||
		(args.includeComments !== undefined &&
			typeof args.includeComments !== "boolean") ||
		(args.includeSuggestions !== undefined &&
			(typeof args.includeSuggestions !== "boolean" ||
				format.data !== "docx")) ||
		(args.downloadName !== undefined &&
			(typeof args.downloadName !== "string" ||
				!args.downloadName.trim() ||
				args.downloadName.length > 200)) ||
		!Number.isInteger(args.expectedRevision) ||
		Number(args.expectedRevision) < 1 ||
		(args.sheetId !== undefined &&
			(typeof args.sheetId !== "string" ||
				!args.sheetId ||
				args.sheetId.length > 80))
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
	const outputId = await boundOutputId(deps, args.slot);
	if (!outputId) return { ok: false, error: "slot_unbound" };
	if (!deps.exportOutput) return { ok: false, error: "host_unavailable" };
	return {
		ok: true,
		value: await deps.exportOutput({
			workspaceId: context.workspaceId,
			outputId,
			format: format.data,
			...(args.revisionHeader === true ? { revisionHeader: true } : {}),
			...(args.includeComments === true ? { includeComments: true } : {}),
			...(typeof args.includeSuggestions === "boolean"
				? { includeSuggestions: args.includeSuggestions }
				: {}),
			...(typeof args.downloadName === "string"
				? { downloadName: args.downloadName }
				: {}),
			expectedRevision: Number(args.expectedRevision),
			...(typeof args.sheetId === "string" ? { sheetId: args.sheetId } : {}),
			...(linkedSheetView?.success
				? { linkedSheetView: linkedSheetView.data }
				: {}),
		}),
	};
}

export function downloadText(
	deps: AppRuntimeHostDeps,
	args: unknown,
): AppRuntimeHostResult {
	const { context } = deps;
	if (context.role === "viewer") return { ok: false, error: "not_permitted" };
	if (
		!isRecord(args) ||
		typeof args.filename !== "string" ||
		!args.filename ||
		args.filename.length > 200 ||
		!isAppDownloadText(args.text) ||
		typeof args.mimeType !== "string"
	)
		return { ok: false, error: "bad_arguments" };
	const mimeType = AppRuntimeDownloadTypeSchema.safeParse(
		args.mimeType.split(";")[0]?.trim().toLowerCase(),
	);
	if (!mimeType.success)
		return { ok: false, error: "bad_arguments", detail: "mimeType" };
	return {
		ok: true,
		value: {
			filename: downloadAppText(args.filename, mimeType.data, args.text),
		},
	};
}
