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
