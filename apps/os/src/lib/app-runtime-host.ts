import {
	readRuntimeContext,
	readPlatformCosts,
	openAppLink,
	handleAgentCall,
	callAppServer,
} from "./app-runtime-context";
import { exportOutput, downloadText } from "./app-runtime-download";
import type { AppRuntimeHostDeps } from "./app-runtime-host-types";
import { liveOutput } from "./app-runtime-live-output";
import { handleDraftCall } from "./app-runtime-output-drafts";
import { handleCoverageHandoff } from "./app-runtime-coverage";
import { handleRecommendationReview } from "./app-runtime-recommendation";
import { handleGoalCheckIn } from "./app-runtime-goal-check-in";
import {
	handleDocumentTasks,
	handleLinkedDocumentTasks,
} from "./app-runtime-document-tasks";
import { workspaceDocumentLook } from "./app-runtime-doc-look";
import { readAppRuntimeFont } from "./app-runtime-font";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { appRuntimePermission } from "@tedix/api-contract/utils/app-runtime";
import { workspaceSlidesBrand } from "./app-runtime-slides-brand";
import {
	readOutput,
	readOutputRevision,
	readOutputChanges,
	readOutputImage,
} from "./app-runtime-output-readers";
import {
	replaceOutput,
	patchOutput,
	uploadOutputImage,
} from "./app-runtime-output-writers";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";
import { SheetCellSourceSchema } from "@tedix/api-contract/schemas/os-sheet-source";
import { sheetSourceHref } from "./sheet-source-link";
import {
	WORKSPACE_FILE_IMAGE_TYPES,
	WORKSPACE_PHOTO_MAX_BYTES,
	WORKSPACE_PHOTO_UPLOAD_CAPABILITY,
} from "@tedix/api-contract/schemas/workspace-files";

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
type AppRuntimeCallHandler = (
	deps: AppRuntimeHostDeps,
	args: unknown,
	method: string,
) => AppRuntimeHostResult | Promise<AppRuntimeHostResult>;

const handlers = new Map<string, AppRuntimeCallHandler>([
	["context", readRuntimeContext],
	["billing.platformCosts", readPlatformCosts],
	["app.openLink", openAppLink],
	[
		WORKSPACE_PHOTO_UPLOAD_CAPABILITY,
		async ({ context, uploadWorkspacePhoto, onWrite }, file) => {
			if (
				!uploadWorkspacePhoto ||
				!context.capabilities?.includes(WORKSPACE_PHOTO_UPLOAD_CAPABILITY) ||
				!["owner", "build", "use"].includes(context.role) ||
				!window.navigator.userActivation?.isActive
			)
				return { ok: false, error: "not_permitted" };
			if (
				!(file instanceof File) ||
				!file.size ||
				!WORKSPACE_FILE_IMAGE_TYPES.includes(file.type)
			)
				return { ok: false, error: "bad_arguments" };
			if (file.size > WORKSPACE_PHOTO_MAX_BYTES)
				return { ok: false, error: "too_large" };
			const digest = await crypto.subtle.digest(
				"SHA-256",
				await file.arrayBuffer(),
			);
			const fingerprint = Array.from(new Uint8Array(digest), (byte) =>
				byte.toString(16).padStart(2, "0"),
			).join("");
			const outputId = await uploadWorkspacePhoto(file);
			onWrite?.(outputId);
			// A new workspace upload uses its file ID as its first revision ID.
			return {
				ok: true,
				value: { outputId, revisionId: outputId, fingerprint },
			};
		},
	],
	[
		"sheet.openSource",
		(deps, args) => {
			const source = SheetCellSourceSchema.partial({ locator: true }).safeParse(
				args,
			);
			if (!source.success) return { ok: false, error: "bad_arguments" };
			const url = new URL(sheetSourceHref(source.data), window.location.origin);
			return openAppLink(deps, { url: url.href, newTab: true });
		},
	],
	[
		"outputs.open",
		(deps, args) => {
			if (!isRecord(args) || typeof args.slot !== "string")
				return { ok: false, error: "bad_arguments" };
			const { slot } = args;
			const { workspaceId, role, grants } = deps.context;
			if (
				deps.serverResolvesSlots ||
				!appRuntimePermission({ role, grants, slot, operation: "outputs.read" })
					.allowed
			)
				return { ok: false, error: "not_permitted" };
			const resource = deps.resources.find(
				(row) =>
					row.workspaceId === workspaceId &&
					row.slot === slot &&
					row.status === "active" &&
					row.providerId === "tedix" &&
					row.resourceType === "output",
			);
			if (!resource) return { ok: false, error: "slot_unbound" };
			const url = new URL(`/workspace/${workspaceId}`, window.location.origin);
			url.searchParams.set("pane", "workpiece");
			url.searchParams.set(
				"workpiece",
				`output:${resource.providerResourceId}`,
			);
			return openAppLink(deps, { url: url.href });
		},
	],
	[
		"app.replyLink",
		async ({ context, readReplyLink }) => {
			if (
				context.settings.acceptsShareInput !== true ||
				(context.role !== "owner" && context.role !== "build") ||
				!readReplyLink
			)
				return { ok: false, error: "not_permitted" };
			return { ok: true, value: await readReplyLink() };
		},
	],
	["agent.ask", handleAgentCall],
	["agent.status", handleAgentCall],
	["work.coverageHandoff.options", handleCoverageHandoff],
	["work.coverageHandoff.send", handleCoverageHandoff],
	["work.recommendationReview.options", handleRecommendationReview],
	["work.recommendationReview.send", handleRecommendationReview],
	["work.goalCheckIn.list", handleGoalCheckIn],
	["work.goalCheckIn.save", handleGoalCheckIn],
	["work.documentTasks.list", handleDocumentTasks],
	["work.documentTasks.create", handleDocumentTasks],
	["work.documentTasks.readLinked", handleLinkedDocumentTasks],
	["work.documentTasks.updateLinked", handleLinkedDocumentTasks],
	[
		"members.activePeople",
		async ({ context, readActivePeople }) => {
			if (
				!readActivePeople ||
				!context.capabilities?.includes("members.activePeople") ||
				!["owner", "build", "use"].includes(context.role)
			)
				return { ok: false, error: "not_permitted" };
			return { ok: true, value: await readActivePeople() };
		},
	],
	["app.call", callAppServer],

	["outputs.read", readOutput],
	["outputs.readRevision", readOutputRevision],
	["outputs.changes", readOutputChanges],
	["outputs.live", liveOutput],
	["outputs.image", readOutputImage],
	["outputs.font", readAppRuntimeFont],
	["outputs.replace", replaceOutput],
	["outputs.patch", patchOutput],
	["outputs.uploadImage", uploadOutputImage],
	["slides.workspaceBrand", workspaceSlidesBrand],
	["doc.workspaceLook", workspaceDocumentLook],
	["app.draft.read", handleDraftCall],
	["app.draft.write", handleDraftCall],
	["app.draft.clear", handleDraftCall],
	[
		"sheet.evaluate",
		// The formula library is large, and only a Sheet needs it.
		async (deps, args) =>
			(await import("./app-runtime-sheet")).evaluateSheet(deps, args),
	],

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
