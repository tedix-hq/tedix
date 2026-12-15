import type { AppRuntimeRole } from "@tedix/api-contract/schemas/os-app-runtime";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import type {
	OsOutputContent,
	OsOutputExportFormat,
} from "@tedix/api-contract/schemas/os-output-content";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { PresentationAppearance } from "@tedix/api-contract/utils/presentation-style";
import type { OsOutputContentPatch } from "@tedix/api-contract/schemas/os-output-patch";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";
import {
	readRuntimeContext,
	readPlatformCosts,
	openAppLink,
	handleAgentCall,
	callAppServer,
} from "./app-runtime-context";
import {
	readOutput,
	readOutputRevision,
	readOutputChanges,
	liveOutput,
	readOutputImage,
	replaceOutput,
	patchOutput,
	uploadOutputImage,
	handleDraftCall,
	evaluateSheet,
} from "./app-runtime-outputs";
import { exportOutput, downloadText } from "./app-runtime-download";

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
	/**
	 * Live editing of the bound Output through the workspace room: join,
	 * send block ops, report a save, or leave. Absent or failing when the
	 * room is not connected; the editor then saves as usual.
	 */
	liveOutput?: (input: {
		outputId: string;
		action: "join" | "ops" | "stamp" | "leave";
		args: Record<string, unknown>;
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

type AppRuntimeCallHandler = (
	deps: AppRuntimeHostDeps,
	args: unknown,
	method: string,
) => AppRuntimeHostResult | Promise<AppRuntimeHostResult>;

const handlers = new Map<string, AppRuntimeCallHandler>([
	["context", readRuntimeContext],
	["billing.platformCosts", readPlatformCosts],
	["app.openLink", openAppLink],
	["agent.ask", handleAgentCall],
	["agent.status", handleAgentCall],
	["app.call", callAppServer],

	["outputs.read", readOutput],
	["outputs.readRevision", readOutputRevision],
	["outputs.changes", readOutputChanges],
	["outputs.live", liveOutput],
	["outputs.image", readOutputImage],
	["outputs.replace", replaceOutput],
	["outputs.patch", patchOutput],
	["outputs.uploadImage", uploadOutputImage],
	["app.draft.read", handleDraftCall],
	["app.draft.write", handleDraftCall],
	["app.draft.clear", handleDraftCall],
	["sheet.evaluate", evaluateSheet],

	["app.exportOutput", exportOutput],
	["app.download", downloadText],
]);

/** Answer one call from the sandboxed client. */
export async function handleAppRuntimeCall(
	deps: AppRuntimeHostDeps,
	method: unknown,
	args: unknown,
): Promise<AppRuntimeHostResult> {
	if (typeof method !== "string") return { ok: false, error: "unknown_method" };
	const handler = handlers.get(method);
	if (!handler) return { ok: false, error: "unknown_method" };
	return handler(deps, args, method);
}
