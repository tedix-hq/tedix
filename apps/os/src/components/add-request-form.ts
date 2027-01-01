import type { OsGadget } from "@tedix/api-contract/schemas/os-gadgets";
import type { OsOutput } from "@tedix/api-contract/schemas/os-output-content";
import {
	freeSlot,
	isSheetLink,
	remapManifestSlots,
} from "@tedix/api-contract/utils/os-app-starter-slots";
import { workbookFromProjection } from "@tedix/api-contract/utils/os-output-content";
import { osApi } from "@/lib/api";
import { requestFormStarter } from "./create-app-starters";

export const NEW_REQUEST_SHEET = "new";

const SLOT = "requests";

/** The columns a new request sheet starts with, from the starter's own wording. */
function requestSheetContent() {
	const { columns, questions } = requestFormStarter.app.manifest.config!
		.settings as {
		columns: Record<"sentAt" | "sentBy" | "requestId", string>;
		questions: { label: string }[];
	};
	const grid = {
		kind: "sheet" as const,
		columns: [
			columns.sentAt,
			columns.sentBy,
			...questions.map(({ label }) => label),
			columns.requestId,
		],
		rows: [],
	};
	return { ...grid, workbook: workbookFromProjection(grid) };
}

/**
 * App names are unique in a workspace, and one may want several forms: the
 * next free name, or the form an earlier try made without its first version.
 */
async function nextForm(workspaceId: string) {
	const { items } = await osApi.osWorkspaces.gadgets.list({
		workspaceId,
		limit: 200,
	});
	const base = requestFormStarter.app.name;
	for (let n = 1; ; n += 1) {
		const name = n === 1 ? base : `${base} ${n}`;
		const app = items.find((item) => item.name === name);
		if (!app) return { name };
		if (app.status === "active" && !app.currentRevisionId)
			return { name, unfinished: app };
	}
}

/**
 * Adds a request form to a workspace: the sheet its answers go to (a new one
 * unless the person chose theirs), the workspace link to that sheet, then the
 * app. `made` keeps the sheet a failed try already created, so a retry reuses it.
 */
export async function addRequestForm(
	workspaceId: string,
	chosen: OsOutput | undefined,
	made: { sheet?: OsOutput },
): Promise<OsGadget> {
	const sheet =
		chosen ??
		(made.sheet ??= (
			await osApi.osWorkspaces.outputs.create({
				workspaceId,
				kind: "sheet",
				title: "Requests",
				content: requestSheetContent(),
			})
		).output);
	const { items } = await osApi.osWorkspaces.resources.list({
		workspaceId,
		limit: 200,
	});
	const taken = new Set(items.flatMap((row) => (row.slot ? [row.slot] : [])));
	const linked = items.find(
		(row) => row.status === "active" && isSheetLink(row, sheet.id),
	);
	let slot = linked?.slot ?? freeSlot(SLOT, taken);
	if (!linked)
		await osApi.osWorkspaces.resources.create({
			workspaceId,
			slot,
			selection: {
				providerId: "tedix",
				connectionScope: "tenant",
				resourceType: "output",
				providerResourceId: sheet.id,
				name: sheet.title,
				requiredScopes: [],
				metadata: {},
			},
		});
	else if (!linked.slot) {
		slot = freeSlot(SLOT, taken);
		await osApi.osWorkspaces.resources.rename({
			workspaceId,
			resourceId: linked.id,
			slot,
			expectedUpdatedAt: linked.updatedAt,
		});
	}
	const next = await nextForm(workspaceId);
	const app =
		next.unfinished ??
		(
			await osApi.osWorkspaces.gadgets.create({
				workspaceId,
				name: next.name,
				description: requestFormStarter.description ?? undefined,
			})
		).gadget;
	const { gadget } = await osApi.osWorkspaces.gadgets.revise({
		workspaceId,
		gadgetId: app.id,
		manifest: remapManifestSlots(
			requestFormStarter.app.manifest,
			new Map([[SLOT, slot]]),
		),
		files: requestFormStarter.app.files,
		expectedRevision: 0,
	});
	delete made.sheet;
	return gadget;
}
