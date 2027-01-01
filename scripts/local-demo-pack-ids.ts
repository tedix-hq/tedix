import { uid } from "../apps/os/dev/demo-pack";

export const ORG = "00000000-0000-4000-8000-000000000001";
export const USER = "00000000-0000-4000-8000-000000000002";
export const TEDI = "00000000-0000-4000-8000-000000000004";
export const REVENUE_OPS = "00000000-0000-4000-8000-000000000007";
export const SHARED_DRAFT = "00000000-0000-4000-8000-000000000008";
export const WORKSPACE = "00000000-0000-4000-8000-0000000000a0";
export const APP_WORKSPACE = uid(48, 1);
export const OPPORTUNITIES_SHEET = uid(64, 20);
export const REPLY_COLLECTION_APP = uid(49, 23);
export const REPLY_COLLECTION_SHEET = uid(64, 23);
export const REPLY_COLLECTION_SHARE = "demoReplyCollection001";

/** A fictional customer for the customer page: sheet, files, task, chat. */
export const demoCustomer = {
	name: "Harbor & Pine Cafe",
	sheet: { id: uid(180, 1), revisionId: uid(180, 2) },
	orderNotes: { id: uid(180, 3), revisionId: uid(180, 4) },
	terms: { id: uid(180, 5), revisionId: uid(180, 6) },
	app: { id: uid(180, 7), revisionId: uid(180, 8) },
	taskId: uid(180, 9),
	// In a teammate's private workspace: the demo owner must not see it.
	privateNotes: { id: uid(180, 10), revisionId: uid(180, 11) },
};

export const memberHandover = {
	workspaceId: uid(179, 1),
	taskId: uid(179, 2),
	scheduleId: uid(179, 3),
	connectionId: uid(179, 4),
	documents: [
		{
			id: uid(179, 5),
			revisionId: uid(179, 6),
			linkId: uid(179, 7),
			publicId: "demoStockroomChecklist",
			title: "Stockroom checklist",
			text: "Compare the packing list with the boxes on the shelf.",
		},
		{
			id: uid(179, 8),
			revisionId: uid(179, 9),
			linkId: uid(179, 10),
			publicId: "demoStockroomHandoverNotes",
			title: "Stockroom handover notes",
			text: "The weekly count covers the west shelf and returns bin.",
		},
	],
};
