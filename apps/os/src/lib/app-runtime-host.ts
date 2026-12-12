import {
	APP_RUNTIME_AGENT_ASK_CAPABILITY,
	APP_RUNTIME_AGENT_ASK_MAX_TEXT_LENGTH,
	APP_RUNTIME_CLIENT_MODULE,
	APP_RUNTIME_DOWNLOAD_EXTENSIONS,
	APP_RUNTIME_DOWNLOAD_MAX_TEXT_LENGTH,
	AppRuntimeDownloadTypeSchema,
	type AppRuntimeExportFormat,
	AppRuntimeMethodSchema,
	AppRuntimeArgumentsSchema,
	type AppRuntimeFiles,
	type AppRuntimeRole,
} from "@tedix/api-contract/schemas/os-app-runtime";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";
import { appRuntimePermission } from "@tedix/api-contract/utils/app-runtime";
import { isLoopbackHostname } from "@tedix/auth/local-demo";
import { OS_OUTPUT_CONTENT_MAX_BYTES } from "@tedix/api-contract/utils/os-output-limits";
import {
	OS_OUTPUT_ASSET_MAX_BYTES,
	outputAssetDigest,
} from "@tedix/api-contract/utils/os-output-assets";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { PresentationAppearance } from "@tedix/api-contract/utils/presentation-style";
import {
	OsOutputContentInputSchema,
	OsOutputExportFormatSchema,
	type OsOutputExportFormat,
} from "@tedix/api-contract/schemas/os-output-content";
import {
	OsOutputContentPatchSchema,
	type OsOutputContentPatch,
} from "@tedix/api-contract/schemas/os-output-patch";
import { appRuntimeFormattingBootstrap } from "./app-runtime-formatting";
import { evaluateWorkbook } from "./workbook-formulas";
import {
	canonicalizeOutputContent,
	projectWorkbook,
} from "@tedix/api-contract/utils/os-output-content";
import {
	APP_RUNTIME_COLOR_SCHEME_SCRIPT,
	APP_RUNTIME_THEME_METHOD,
	APP_RUNTIME_THEME_PLACEHOLDER,
	APP_RUNTIME_THEME_STYLE_ID,
} from "./app-runtime-theme";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	APP_RUNTIME_CALL_METHOD,
	APP_RUNTIME_ERROR_METHOD,
	APP_RUNTIME_EXPORT_METHOD,
	APP_RUNTIME_EXPORT_RESULT_METHOD,
	APP_RUNTIME_FOCUS_METHOD,
	APP_RUNTIME_MAX_ERROR_BYTES,
	APP_RUNTIME_MAX_ERROR_REPORTS,
	APP_RUNTIME_LANGUAGE_METHOD,
	APP_RUNTIME_NAVIGATE_METHOD,
	APP_RUNTIME_TRANSLATE_TEXT_METHOD,
	APP_RUNTIME_TRANSLATION_METHOD,
	type AppRuntimeHostResult,
	type AppRuntimeOutputRevision,
	APP_RUNTIME_OUTPUTS_CHANGED_METHOD,
} from "./app-runtime-protocol";
import { prepareGadgetUiBundle } from "./app-runtime-ui-bundle";

/**
 * The browser half of the workspace app host. `client.js` runs in the OS
 * sandbox and can only talk to this module; this module decides what the app
 * may ask for (the shared role x operation matrix plus the manifest's grants)
 * and performs the allowed reads with the signed-in person's own session. The
 * app never sees a cookie, a token or another app's data.
 *
 * Server-side calls (`app.call`) belong to the app's own isolated instance,
 * served by the runtime through a signed session pinned to the displayed revision.
 */

/** A resource slot that names an Output the app may read: `providerId` tedix, `resourceType` output. */
export const APP_RUNTIME_OUTPUT_RESOURCE = {
	providerId: "tedix",
	resourceType: "output",
} as const;

export interface AppRuntimeContext {
	workspaceId: string;
	gadget: { id: string; name: string; revision: number };
	role: AppRuntimeRole;
	/** The organization's name, logo link and theme, so slides look as they do elsewhere. */
	appearance?: PresentationAppearance;
	/** `config.settings` from the manifest: the tenant's data, never code. */
	settings: Record<string, JsonValue>;
	/** Slots the app may read or write, with the operations each allows. */
	grants: ReadonlyArray<{ slot: string; operations: readonly string[] }>;
	/** Tedix capabilities the manifest declares, such as `agent.ask`. */
	capabilities?: readonly string[];
}

export type AppRuntimeDraft = { revision: number; content: OsOutputContent };

export interface AppRuntimeHostDeps {
	context: AppRuntimeContext;
	/** The API checks platform authority on every read, using the viewer's session. */
	readPlatformCostMargin?: (input: {
		from: string;
		to: string;
	}) => Promise<unknown>;
	resources: readonly OsWorkspaceResource[];
	/**
	 * The workspace's resource rows read again, for a slot the rows above do
	 * not name yet: a file connected after they were loaded, such as one an
	 * app was approved to read moments ago.
	 */
	refreshResources?: () => Promise<readonly OsWorkspaceResource[]>;
	readOutput: (outputId: string) => Promise<OsOutputContent>;
	/**
	 * Read a granted slot where the host cannot see the workspace's resource
	 * rows (a share-link guest): the server resolves the slot itself.
	 */
	readSlot?: (slot: string) => Promise<OsOutputContent>;
	/**
	 * True where the host cannot see the workspace's resource rows (a
	 * share-link visitor). The callbacks below then get the slot with an empty
	 * `outputId`, and the server finds the file and checks the visitor itself.
	 */
	serverResolvesSlots?: boolean;
	/**
	 * The bound Output with its current revision, or with the numbered one an
	 * editor made unsaved changes against.
	 */
	readOutputRevision?: (
		outputId: string,
		revision?: number,
		slot?: string,
	) => Promise<{ output: unknown; revision: unknown }>;
	/**
	 * Save only the changed parts of the bound Output, as a patch against the
	 * revision they were made from. Resolves to the new revision and what the
	 * stored content has beyond what was sent.
	 */
	patchOutput?: (input: {
		workspaceId: string;
		outputId: string;
		slot: string;
		baseRevision: number;
		patch: OsOutputContentPatch;
		/** Someone asked for this save; otherwise the app saved by itself. */
		explicit: boolean;
	}) => Promise<unknown>;
	/** What changed in the bound Output since a revision the app holds. */
	readOutputChanges?: (input: {
		workspaceId: string;
		outputId: string;
		slot: string;
		sinceRevision: number;
	}) => Promise<unknown>;
	callServer?: (method: string, args: JsonValue[]) => Promise<JsonValue>;
	operations?: OsGadgetManifest["operations"];
	/** Something was written; `patchedOutputId` names a file saved by patch. */
	onWrite?: (patchedOutputId?: string) => void;
	appRevisionId?: string;
	drafts?: Map<string, AppRuntimeDraft>;
	replaceOutput?: (input: {
		workspaceId: string;
		outputId: string;
		content: OsOutputContent;
		expectedRevision: number;
	}) => Promise<unknown>;
	exportOutput?: (input: {
		workspaceId: string;
		outputId: string;
		format: OsOutputExportFormat;
		expectedRevision: number;
		sheetId?: string;
		revisionHeader?: boolean;
	}) => Promise<{
		filename: string;
		revision: number;
		format: OsOutputExportFormat;
	}>;
	/**
	 * One image of the bound Output as a data URL: an image stored with the
	 * file (`tedix-asset:` reference) or a link its saved revision uses. The
	 * app has no network, so the server reads it. Supply a cached reader: an
	 * app asks once per place it shows the image.
	 */
	readOutputImage?: (input: {
		workspaceId: string;
		outputId: string;
		slot: string;
		url: string;
	}) => Promise<string>;
	/**
	 * Store one image with the bound Output and return its `tedix-asset:`
	 * reference, so the app's edits and saves carry the reference only.
	 */
	uploadOutputImage?: (input: {
		workspaceId: string;
		outputId: string;
		dataUrl: string;
	}) => Promise<string>;
	/**
	 * Send a message to the workspace agent as the signed-in person, shown in
	 * the workspace chat as theirs. Resolves to the turn id, or null when no
	 * chat can send it. Only a signed-in member's page supplies it.
	 */
	askAgent?: (input: {
		text: string;
		conversation: "new" | "current";
	}) => Promise<string | null>;
	/** How a turn this app asked for is going, or null when it is not one. */
	agentStatus?: (turnId: string) => {
		status: "running" | "waiting" | "done" | "error";
		text: string;
	} | null;
}

/**
 * Roles that may ask the workspace agent from an app: signed-in people with
 * at least `use` access. A share-link visitor (`edit`) and a viewer may not.
 */
const AGENT_ASK_ROLES: ReadonlySet<AppRuntimeRole> = new Set([
	"owner",
	"build",
	"use",
]);

/** Whether content is more than one save may carry. */
const tooLarge = (content: unknown) =>
	new TextEncoder().encode(JSON.stringify(content) ?? "").length >
	OS_OUTPUT_CONTENT_MAX_BYTES;

/** Resolve a granted slot to the Output it is bound to in this workspace. */
export function outputIdForSlot(
	resources: readonly OsWorkspaceResource[],
	slot: string,
): string | null {
	const resource = resources.find(
		(candidate) =>
			candidate.slot === slot &&
			candidate.status === "active" &&
			candidate.providerId === APP_RUNTIME_OUTPUT_RESOURCE.providerId &&
			candidate.resourceType === APP_RUNTIME_OUTPUT_RESOURCE.resourceType,
	);
	return resource?.providerResourceId ?? null;
}

/**
 * The file a slot names for this host: its id from the workspace's resource
 * rows, or an empty id where the server resolves the slot itself.
 */
async function slotOutputId(
	deps: AppRuntimeHostDeps,
	slot: string,
): Promise<string | null> {
	if (deps.serverResolvesSlots) return "";
	return boundOutputId(deps, slot);
}

/** The file a slot names in this workspace's resource rows, read again once if they do not name it. */
async function boundOutputId(
	deps: AppRuntimeHostDeps,
	slot: string,
): Promise<string | null> {
	const find = (rows: readonly OsWorkspaceResource[]) =>
		outputIdForSlot(
			rows.filter((row) => row.workspaceId === deps.context.workspaceId),
			slot,
		);
	const found = find(deps.resources);
	if (found || !deps.refreshResources) return found;
	return find(await deps.refreshResources());
}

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
	const fileName = `${appName.slice(0, 190)}.${extension}`;
	if (deliver) await deliver({ fileName, mimeType: format.mimeType, text });
	else downloadAppText(fileName, format.mimeType, text);
}

/** Answer one call from the sandboxed client. Every branch is the matrix's decision, not the app's. */
export async function handleAppRuntimeCall(
	deps: AppRuntimeHostDeps,
	method: unknown,
	args: unknown,
): Promise<AppRuntimeHostResult> {
	const { context } = deps;
	switch (method) {
		case "context":
			return { ok: true, value: context };
		case "billing.platformCosts": {
			if (
				context.role === "viewer" ||
				!context.capabilities?.includes("billing.platformCosts") ||
				!deps.readPlatformCostMargin
			)
				return { ok: false, error: "not_permitted" };
			const { PlatformCostMarginInputSchema } =
				await import("@tedix/api-contract/schemas/billing");
			const parsed = PlatformCostMarginInputSchema.safeParse(args);
			if (!parsed.success) return { ok: false, error: "bad_arguments" };
			try {
				return {
					ok: true,
					value: await deps.readPlatformCostMargin(parsed.data),
				};
			} catch (error) {
				const denied = isRecord(error) && error.code === "FORBIDDEN";
				return {
					ok: false,
					error: denied ? "not_permitted" : "host_unavailable",
					detail: denied
						? "Platform administrator access is required."
						: "Platform cost report unavailable. Try Reload.",
				};
			}
		}
		case "app.draft.read":
		case "app.draft.write":
		case "app.draft.clear": {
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
		case "sheet.evaluate": {
			if (context.role === "viewer")
				return { ok: false, error: "not_permitted" };
			const parsed = OsOutputContentInputSchema.safeParse(
				isRecord(args) ? args.content : null,
			);
			if (!parsed.success) return { ok: false, error: "bad_arguments" };
			const content = canonicalizeOutputContent(parsed.data);
			if (content.kind !== "sheet")
				return { ok: false, error: "bad_arguments" };
			return {
				ok: true,
				value: projectWorkbook(evaluateWorkbook(content.workbook)),
			};
		}
		case "outputs.replace": {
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
		case "outputs.patch": {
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
		case "outputs.changes": {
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
			if (!deps.readOutputChanges)
				return { ok: false, error: "host_unavailable" };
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
		case "app.exportOutput": {
			const format = OsOutputExportFormatSchema.safeParse(
				isRecord(args) ? args.format : null,
			);
			if (
				!isRecord(args) ||
				typeof args.slot !== "string" ||
				!format.success ||
				(args.revisionHeader !== undefined &&
					typeof args.revisionHeader !== "boolean") ||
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
					expectedRevision: Number(args.expectedRevision),
					...(typeof args.sheetId === "string"
						? { sheetId: args.sheetId }
						: {}),
				}),
			};
		}
		case "outputs.image": {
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
			if (!deps.readOutputImage)
				return { ok: false, error: "host_unavailable" };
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
		case "outputs.uploadImage": {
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
			if (!deps.uploadOutputImage)
				return { ok: false, error: "host_unavailable" };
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
		case "app.openLink": {
			if (
				!isRecord(args) ||
				typeof args.url !== "string" ||
				args.url.length > 4096
			)
				return { ok: false, error: "bad_arguments" };
			let url: URL;
			try {
				url = new URL(args.url);
			} catch {
				return { ok: false, error: "bad_arguments" };
			}
			const { location, navigator } = window;
			const localHttp =
				url.protocol === "http:" &&
				isLoopbackHostname(location.hostname) &&
				isLoopbackHostname(url.hostname);
			if (
				(url.protocol !== "https:" && !localHttp) ||
				url.username ||
				url.password
			)
				return { ok: false, error: "bad_arguments" };
			// The click activates ancestor frames. Check before either navigation,
			// while the browser can still open a tab from that interaction.
			if (!navigator.userActivation?.isActive)
				return {
					ok: false,
					error: "not_permitted",
					detail: "user_activation_required",
				};
			if (url.origin === location.origin && url.pathname.startsWith("/s/"))
				location.assign(url.href);
			else window.open(url.href, "_blank", "noopener,noreferrer");
			return { ok: true, value: null };
		}
		case "app.download": {
			if (context.role === "viewer")
				return { ok: false, error: "not_permitted" };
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
		case "agent.ask":
		case "agent.status": {
			if (
				!AGENT_ASK_ROLES.has(context.role) ||
				!context.capabilities?.includes(APP_RUNTIME_AGENT_ASK_CAPABILITY)
			)
				return { ok: false, error: "not_permitted" };
			if (method === "agent.status") {
				if (!isRecord(args) || typeof args.turnId !== "string")
					return { ok: false, error: "bad_arguments", detail: "turnId" };
				if (!deps.agentStatus) return { ok: false, error: "host_unavailable" };
				const status = deps.agentStatus(args.turnId);
				if (!status)
					return { ok: false, error: "bad_arguments", detail: "unknown_turn" };
				return { ok: true, value: status };
			}
			if (
				!isRecord(args) ||
				typeof args.text !== "string" ||
				!args.text.trim() ||
				args.text.length > APP_RUNTIME_AGENT_ASK_MAX_TEXT_LENGTH ||
				(args.conversation !== undefined &&
					args.conversation !== "new" &&
					args.conversation !== "current")
			)
				return { ok: false, error: "bad_arguments" };
			if (!deps.askAgent) return { ok: false, error: "host_unavailable" };
			// Only the person's own click sends a message in their name.
			if (!window.navigator.userActivation?.isActive)
				return {
					ok: false,
					error: "not_permitted",
					detail: "user_activation_required",
				};
			const turnId = await deps.askAgent({
				text: args.text.trim(),
				conversation: args.conversation ?? "new",
			});
			if (!turnId) return { ok: false, error: "host_unavailable" };
			return { ok: true, value: { turnId } };
		}
		case "outputs.read": {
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
			if (deps.readSlot)
				return { ok: true, value: await deps.readSlot(args.slot) };
			const outputId = await boundOutputId(deps, args.slot);
			if (!outputId) return { ok: false, error: "slot_unbound" };
			return { ok: true, value: await deps.readOutput(outputId) };
		}
		case "outputs.readRevision": {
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
			if (!deps.readOutputRevision)
				return { ok: false, error: "host_unavailable" };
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
		case "app.call": {
			const permission = appRuntimePermission({
				role: context.role,
				operation: "app.call",
				grants: context.grants,
			});
			if (!permission.allowed)
				return { ok: false, error: "not_permitted", detail: permission.reason };
			if (!isRecord(args)) return { ok: false, error: "bad_arguments" };
			const name = AppRuntimeMethodSchema.safeParse(args.method);
			const parameters = AppRuntimeArgumentsSchema.safeParse(args.args ?? []);
			if (!name.success || !parameters.success)
				return { ok: false, error: "bad_arguments" };
			if (!deps.callServer) return { ok: false, error: "host_unavailable" };
			const value = await deps.callServer(name.data, parameters.data);
			const operation = deps.operations?.find(
				(entry) => entry.name === name.data,
			);
			if (operation && operation.effect !== "read") deps.onWrite?.();
			return { ok: true, value };
		}
		default:
			return { ok: false, error: "unknown_method" };
	}
}

/** `config.settings` from an app manifest, or none. */
export function appRuntimeSettings(
	manifest: OsGadgetManifest | undefined,
): Record<string, JsonValue> {
	const config = isRecord(manifest?.config) ? manifest.config : {};
	return isRecord(config.settings)
		? (config.settings as Record<string, JsonValue>)
		: {};
}

/** The grants and settings an app context carries, read from its manifest. */
export function appRuntimeContextFromManifest(
	manifest: OsGadgetManifest,
	base: Omit<AppRuntimeContext, "settings" | "grants">,
): AppRuntimeContext {
	return {
		...base,
		settings: appRuntimeSettings(manifest),
		grants: (manifest.resourceGrants ?? []).map((grant) => ({
			slot: grant.slot,
			operations: grant.operations,
		})),
		capabilities: manifest.capabilities ?? [],
	};
}

const escapeScript = (source: string) =>
	source.replace(/<\/script/gi, "<\\/script");

/** Host to app: translate the visible text (`target`) or show the original (`target: null`). */
export const APP_RUNTIME_TRANSLATE_METHOD = "tedix/translate";
/** Host to app: name the language of the text the app shows. */
export const APP_RUNTIME_DETECT_LANGUAGE_METHOD = "tedix/detect-language";
export interface AppRuntimeTranslateParams {
	/** BCP 47 code of the app's own text. */
	source: string;
	/** Target language, or null to restore the original text. */
	target: string | null;
	/** Fixed wording for whole texts, keyed by the trimmed original. */
	glossary?: Record<string, string>;
	/** The host holds a translator and answers `tedix/translate-text`. */
	host?: boolean;
}

export type AppRuntimeTranslationStatus =
	| { state: "downloading"; progress: number }
	| { state: "translating" | "translated"; language: string }
	| { state: "original" }
	| { state: "unavailable"; detail?: string };

/** The fixed wording `settings.glossary[target]` names, strings only. */
export function appRuntimeGlossary(
	settings: Record<string, JsonValue>,
	target: string,
): Record<string, string> {
	const glossary = settings.glossary;
	const entries = isRecord(glossary) ? glossary[target] : undefined;
	if (!isRecord(entries)) return {};
	return Object.fromEntries(
		Object.entries(entries).filter(
			(entry): entry is [string, string] => typeof entry[1] === "string",
		),
	);
}

/**
 * Translation inside the app document, driven only by the host. It swaps the
 * visible text and placeholders in place with the browser's on-device
 * translator, keeps the app's own nodes (so its handlers and state survive),
 * follows re-renders, and restores the original on request. Elements marked
 * `translate="no"` and texts without letters stay as they are; the app's code
 * and data are never changed, so copies and server calls keep the original.
 */
const APP_RUNTIME_TRANSLATION_SCRIPT = `(function(){
	var post=function(method,params){window.parent.postMessage({jsonrpc:"2.0",method:method,params:params},"*");};
	var status=function(params){post(${JSON.stringify(APP_RUNTIME_TRANSLATION_METHOD)},params);};
	var letters=/\\p{L}/u;
	var t={run:0,target:null,translator:null,glossary:{},pair:null,done:new Map(),pending:new Map(),pairs:new Map(),tracked:new Map()};
	function items(){
		var out=[];
		var walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT,{acceptNode:function(node){
			var parent=node.parentElement;
			return !parent||parent.closest("script,style,noscript,[translate=no]")||!letters.test(node.nodeValue)?NodeFilter.FILTER_REJECT:NodeFilter.FILTER_ACCEPT;
		}});
		for(var node=walker.nextNode();node;node=walker.nextNode())out.push([node,"nodeValue"]);
		document.body.querySelectorAll("input[placeholder],textarea[placeholder]").forEach(function(field){
			if(!field.closest("[translate=no]")&&letters.test(field.placeholder))out.push([field,"placeholder"]);
		});
		return out;
	}
	function write(node,key,original,value){
		t.tracked.set(node,{key:key,original:original,written:value});
		node[key]=value;
	}
	function translate(text){
		var job=t.pending.get(text);
		if(!job){
			job=t.translator.translate(text).then(function(result){t.done.set(text,result);return result;});
			job.catch(function(){t.pending.delete(text);});
			t.pending.set(text,job);
		}
		return job;
	}
	// Swap known texts in at once, then fetch the rest. A text the app changed
	// meanwhile is left for the next pass.
	function pass(){
		var run=t.run;
		if(!t.target)return Promise.resolve();
		t.tracked.forEach(function(seen,node){if(!node.isConnected)t.tracked.delete(node);});
		var jobs=[];
		items().forEach(function(item){
			var node=item[0],key=item[1],value=node[key],seen=t.tracked.get(node);
			if(seen&&seen.written===value)return;
			var parts=/^(\\s*)([\\s\\S]*?)(\\s*)$/.exec(value);
			var known=Object.prototype.hasOwnProperty.call(t.glossary,parts[2])?t.glossary[parts[2]]:t.done.get(parts[2]);
			if(known!==undefined){write(node,key,value,parts[1]+known+parts[3]);return;}
			jobs.push(translate(parts[2]).then(function(result){
				if(run===t.run&&node.isConnected&&node[key]===value)write(node,key,value,parts[1]+result+parts[3]);
			},function(){}));
		});
		return Promise.all(jobs);
	}
	var observer=new MutationObserver(function(){pass();});
	function restore(){
		observer.disconnect();
		t.tracked.forEach(function(seen,node){if(node[seen.key]===seen.written)node[seen.key]=seen.original;});
		t.tracked.clear();
		t.target=null;
	}
	// The browser lets a page fetch or open a translator only from the person's
	// click, and that click lands in the host, never in this frame. A host that
	// opened one says so (params.host) and translates each text for the app.
	var hostSeq=0,hostPending=new Map();
	function hostTranslator(source,target){
		return {translate:function(text){
			return new Promise(function(resolve,reject){
				var id="tedix-translate-"+(++hostSeq);
				hostPending.set(id,{resolve:resolve,reject:reject});
				window.parent.postMessage({jsonrpc:"2.0",id:id,method:${JSON.stringify(APP_RUNTIME_TRANSLATE_TEXT_METHOD)},params:{text:text,source:source,target:target}},"*");
			});
		}};
	}
	function translator(source,target,viaHost){
		var pair=(viaHost?"host:":"")+source+">"+target,job=t.pairs.get(pair);
		if(!job){
			job=viaHost?Promise.resolve(hostTranslator(source,target)):Translator.create({sourceLanguage:source,targetLanguage:target,monitor:function(monitor){
				monitor.addEventListener("downloadprogress",function(event){status({state:"downloading",progress:event.loaded});});
			}});
			job.catch(function(){t.pairs.delete(pair);});
			t.pairs.set(pair,job);
		}
		return job.then(function(created){
			if(t.pair!==pair){t.pair=pair;t.done=new Map();t.pending=new Map();}
			return created;
		});
	}
	function setLanguage(params){
		var run=++t.run;
		restore();
		if(!params.target){status({state:"original"});return;}
		if(!params.host&&typeof Translator==="undefined"){status({state:"unavailable",detail:"no_translator"});return;}
		status({state:"translating",language:params.target});
		translator(String(params.source),String(params.target),params.host===true).then(function(created){
			if(run!==t.run)return;
			var glossary={};
			if(params.glossary&&typeof params.glossary==="object")Object.keys(params.glossary).forEach(function(key){
				if(typeof params.glossary[key]==="string")glossary[key]=params.glossary[key];
			});
			t.target=params.target;t.translator=created;t.glossary=glossary;
			observer.observe(document.body,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:["placeholder"]});
			return pass().then(function(){if(run===t.run)status({state:"translated",language:params.target});});
		},function(error){
			if(run===t.run)status({state:"unavailable",detail:error&&error.name||"failed"});
		});
	}
	// An app that is still loading gets a few seconds to show its first text.
	function detect(waited){
		var text=document.body.innerText.trim();
		if(!letters.test(text)&&!waited&&typeof LanguageDetector!=="undefined"){
			var wait=new MutationObserver(function(){if(letters.test(document.body.innerText)){wait.disconnect();clearTimeout(timer);detect(true);}});
			var timer=setTimeout(function(){wait.disconnect();detect(true);},5000);
			wait.observe(document.body,{subtree:true,childList:true,characterData:true});
			return;
		}
		if(typeof LanguageDetector==="undefined"||!letters.test(text)){post(${JSON.stringify(APP_RUNTIME_LANGUAGE_METHOD)},{language:null});return;}
		LanguageDetector.create().then(function(detector){return detector.detect(text.slice(0,2000));}).then(function(results){
			var best=results&&results[0];
			post(${JSON.stringify(APP_RUNTIME_LANGUAGE_METHOD)},{language:best&&best.detectedLanguage!=="und"&&best.confidence>=0.5?best.detectedLanguage:null});
		},function(){post(${JSON.stringify(APP_RUNTIME_LANGUAGE_METHOD)},{language:null});});
	}
	window.addEventListener("message",function(event){
		var data=event.data;
		if(event.source!==window.parent||!data||typeof data!=="object"||data.jsonrpc!=="2.0")return;
		var waiting=typeof data.id==="string"&&hostPending.get(data.id);
		if(waiting){
			hostPending.delete(data.id);
			if(typeof data.result==="string")waiting.resolve(data.result);else waiting.reject(new Error("host_translation"));
			return;
		}
		if(data.method===${JSON.stringify(APP_RUNTIME_TRANSLATE_METHOD)}&&data.params&&typeof data.params==="object")setLanguage(data.params);
		else if(data.method===${JSON.stringify(APP_RUNTIME_DETECT_LANGUAGE_METHOD)})detect(false);
	});
})();`;

/**
 * The document the sandbox runs: a small `tedix` object that turns
 * `tedix.call(method, args)` into a JSON-RPC message for the host, then the
 * app's `client.js` as an inline module. The proxy adds the CSP; the app has
 * no network and no origin of its own.
 *
 * The page also tells the host about its failures: uncaught errors,
 * unhandled promise rejections and `console.error`, each cut to size and
 * only so many per loaded page. The browser counts lines from the top of
 * this document; the page reads its own line once and the builder knows how
 * far below `client.js` starts, so an error names the line of `client.js`.
 */
export function buildAppRuntimeDocument(
	files: AppRuntimeFiles | Record<string, string>,
	bundleOptions?: Parameters<typeof prepareGadgetUiBundle>[1],
): string {
	const { entryCode, importMapJson } = prepareGadgetUiBundle(
		files,
		bundleOptions,
	);
	const before = appRuntimeDocumentStart(importMapJson);
	const marker = before.indexOf(CLIENT_LINE_MARKER);
	const linesToClient = before.slice(marker).split("\n").length - 1;
	return `${before.replace(CLIENT_LINE_MARKER, String(linesToClient))}${escapeScript(entryCode)}
</script>
</body>
</html>`;
}

/** Replaced by the number of lines from its own line to the first of `client.js`. */
const CLIENT_LINE_MARKER = "__TEDIX_LINES_TO_CLIENT__";

/** Everything in the app document that comes before `client.js`. */
function appRuntimeDocumentStart(importMapJson: string | null = null): string {
	const importMapTag = importMapJson
		? `<script type="importmap">${importMapJson}</script>\n`
		: "";
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
:root{color-scheme:light dark;font-family:var(--tedix-font,system-ui,sans-serif);font-size:14px;line-height:1.45;accent-color:var(--tedix-primary,auto)}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:transparent;max-width:100%}
body{padding:12px;color:var(--tedix-fg,CanvasText);overflow-wrap:anywhere;overflow-x:hidden}
button{font:inherit}
</style>
${APP_RUNTIME_THEME_PLACEHOLDER}
${importMapTag}</head>
<body>
<div id="app"></div>
<script>
(function(){
	var pending=new Map();var exports=new Map();var navHandlers=new Set();var lastAnchor=null;var seq=0;
	window.addEventListener("message",function(event){
		var data=event.data;
		if(!data||typeof data!=="object"||data.jsonrpc!=="2.0")return;
		if(event.source===window.parent&&data.method===${JSON.stringify(APP_RUNTIME_THEME_METHOD)}&&data.params&&typeof data.params.css==="string"){
			var theme=document.getElementById(${JSON.stringify(APP_RUNTIME_THEME_STYLE_ID)});
			if(theme)theme.textContent=data.params.css;
			return;
		}
		if(event.source===window.parent&&data.method===${JSON.stringify(APP_RUNTIME_NAVIGATE_METHOD)}&&data.params&&typeof data.params.anchor==="string"){
			lastAnchor=data.params.anchor;
			navHandlers.forEach(function(fn){try{fn(lastAnchor);}catch(e){}});
			return;
		}
		if(event.source===window.parent&&data.method===${JSON.stringify(APP_RUNTIME_EXPORT_METHOD)}&&data.params){
			var request=data.params;
			var reply=function(text){
				window.parent.postMessage({jsonrpc:"2.0",method:${JSON.stringify(APP_RUNTIME_EXPORT_RESULT_METHOD)},params:{id:request.id,text:text}},"*");
			};
			Promise.resolve().then(function(){
				var handler=exports.get(request.handler);
				if(handler)return handler();
			}).then(function(text){
				var fits=typeof text==="string"&&text.length<=${OS_OUTPUT_CONTENT_MAX_BYTES}&&
					new TextEncoder().encode(text).length<=${OS_OUTPUT_CONTENT_MAX_BYTES};
				reply(fits?text:null);
			},function(){reply(null);});
			return;
		}
		if(data.id===undefined)return;
		var entry=pending.get(data.id);if(!entry)return;pending.delete(data.id);
		if(data.error)entry.reject(Object.assign(new Error(data.error.message||data.error.code),{code:data.error.code,detail:data.error.data}));
		else entry.resolve(data.result);
	});
	${escapeScript(appRuntimeFormattingBootstrap())}
	window.tedix={
		format:formatters,
		call:function(method,args){
			var id=++seq;
			return new Promise(function(resolve,reject){
				pending.set(id,{resolve:resolve,reject:reject});
				window.parent.postMessage({jsonrpc:"2.0",id:id,method:${JSON.stringify(APP_RUNTIME_CALL_METHOD)},params:{method:method,args:args===undefined?null:args}},"*");
			});
		},
		registerExport:function(name,handler){exports.set(name,handler);},
		reportFocus:function(focus){
			window.parent.postMessage({jsonrpc:"2.0",method:${JSON.stringify(APP_RUNTIME_FOCUS_METHOD)},params:{focus:focus===undefined?null:focus}},"*");
		},
		onNavigate:function(handler){
			if(typeof handler!=="function")return Promise.resolve();
			navHandlers.add(handler);
			if(lastAnchor!==null){return Promise.resolve().then(function(){return handler(lastAnchor);}).then(function(){});}
			return Promise.resolve();
		},
		resize:function(height){window.parent.postMessage({jsonrpc:"2.0",method:"tedix/resize",params:{height:height}},"*");},
		present:function(active){window.parent.postMessage({jsonrpc:"2.0",method:"tedix/present",params:{active:active===true}},"*");}
	};
	new ResizeObserver(function(){window.tedix.resize(document.documentElement.scrollHeight);}).observe(document.body);
	var clientLine=0;
	try{var here=/:(\\d+):\\d+\\)?\\s*$/m.exec(new Error().stack||"");if(here)clientLine=Number(here[1])+${CLIENT_LINE_MARKER};}catch(e){}
	var reports=0;
	function describe(value){
		try{
			if(value instanceof Error)return String(value);
			if(typeof value==="string")return value;
			var json=JSON.stringify(value);
			return typeof json==="string"?json:String(value);
		}catch(e){try{return String(value);}catch(e2){return "Unknown error";}}
	}
	function report(kind,message,line){
		if(reports>=${APP_RUNTIME_MAX_ERROR_REPORTS})return;
		reports++;
		try{window.parent.postMessage({jsonrpc:"2.0",method:${JSON.stringify(APP_RUNTIME_ERROR_METHOD)},params:{kind:kind,message:String(message).slice(0,${APP_RUNTIME_MAX_ERROR_BYTES}),line:line}},"*");}catch(e){}
	}
	window.addEventListener("error",function(event){
		var line=clientLine>0&&typeof event.lineno==="number"&&event.lineno>=clientLine?event.lineno-clientLine+1:undefined;
		report("error",event.error?describe(event.error):(event.message||"Script error"),line);
	});
	window.addEventListener("unhandledrejection",function(event){report("rejection",describe(event.reason));});
	var consoleError=console.error;
	console.error=function(){
		consoleError.apply(console,arguments);
		report("console",Array.prototype.map.call(arguments,describe).join(" "));
	};
})();
${APP_RUNTIME_COLOR_SCHEME_SCRIPT}
${APP_RUNTIME_TRANSLATION_SCRIPT}
</script>
<script type="module">
`;
}
