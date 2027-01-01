import {
	canonicalizeOutputContent,
	type OsOutputContentDraft,
} from "@tedix/api-contract/utils/os-output-content";
import {
	demoRevenueRevisionId,
	demoRevenueSheetId,
	demoTodayContent,
	demoTodayId,
	uid,
} from "../apps/os/dev/demo-pack";
import { sheetContent } from "../apps/os/dev/local-output-content";
import cards from "../apps/os/dev/demo-pack/cards.json";
import { LOCAL_DEMO_TEAMMATES } from "../packages/auth/src/local-demo";
import {
	APP_WORKSPACE,
	demoCustomer,
	memberHandover,
	OPPORTUNITIES_SHEET,
	ORG,
	REPLY_COLLECTION_SHEET,
	WORKSPACE,
} from "./local-demo-pack-ids";

type Row = Record<string, string | number | null>;
const ENVELOPE = JSON.stringify({ version: 1, sources: [] });
const owner = { created_by_kind: "user", created_by_id: "local-demo-owner" };

/** An inline body; the workspace stores it the way a save does when it seeds. */
export function inlineRevisionBody(content: OsOutputContentDraft) {
	return { content: JSON.stringify(canonicalizeOutputContent(content)) };
}

/** The sample company's files, written into each workspace's own store. */
export function demoPackWorkspaceFiles(
	nowMs: number = Date.now(),
): Array<{ workspaceId: string; tables: Record<string, Row[]> }> {
	const now = new Date(nowMs).toISOString();
	const sheetId = OPPORTUNITIES_SHEET;
	const sheetRevision = uid(65, 20);
	const repliesRevision = uid(65, 23);
	const sheet: OsOutputContentDraft = {
		kind: "sheet",
		columns: ["#", "Source (link)", "Who", "Why (rule)", "Draft", "Useful?"],
		rows: cards
			.filter((card) => card.category === "Reddit")
			.slice(0, 8)
			.map((card, index) => [
				index + 1,
				`https://reddit.example/r/BuyItForLife/fable-${String(index + 1).padStart(2, "0")}`,
				card.agent,
				card.title,
				card.story,
				card.status === "decided" ? "yes" : "",
			]),
	};
	const customerFiles: Array<
		[{ id: string; revisionId: string }, string, OsOutputContentDraft]
	> = [
		[
			demoCustomer.sheet,
			"Customers",
			{
				kind: "sheet",
				columns: ["Customer", "Contact", "Email", "Phone", "Terms"],
				rows: [
					[
						demoCustomer.name,
						"Jo Rivera",
						"jo@harborpine.example",
						"+1 555 0134",
						`http://localhost:3030/outputs/${demoCustomer.terms.id}`,
					],
					["Quill Books", "Sam Lee", "sam@quill.example", "+1 555 0172", ""],
				],
			},
		],
		[
			demoCustomer.orderNotes,
			"Harbor & Pine Cafe order notes",
			{
				kind: "document",
				blocks: [
					{
						type: "paragraph",
						text: "Harbor & Pine Cafe ordered 40 cups. Twelve arrived late.",
					},
				],
			},
		],
		[
			demoCustomer.terms,
			"Delivery terms",
			{
				kind: "document",
				blocks: [
					{ type: "paragraph", text: "Deliveries are due within ten days." },
				],
			},
		],
	];
	const fileTables = (
		files: typeof customerFiles,
		workspaceId: string,
		authorId: string,
	): Record<string, Row[]> => ({
		os_outputs: files.map(([file, title, content]) => ({
			id: file.id,
			organization_id: ORG,
			workspace_id: workspaceId,
			kind: content.kind,
			title,
			status: "active",
			current_revision_id: file.revisionId,
			created_by_kind: "user",
			created_by_id: authorId,
			created_at: now,
			updated_at: now,
		})),
		os_output_revisions: files.map(([file, , content]) => ({
			id: file.revisionId,
			organization_id: ORG,
			output_id: file.id,
			revision: 1,
			...inlineRevisionBody(content),
			access_envelope: ENVELOPE,
			created_by_kind: "user",
			created_by_id: authorId,
			created_at: now,
		})),
	});
	const appFiles = fileTables(customerFiles, APP_WORKSPACE, "local-demo-owner");
	const privateFiles = fileTables(
		[
			[
				demoCustomer.privateNotes,
				"Harbor & Pine Cafe discount plan",
				{
					kind: "document",
					blocks: [{ type: "paragraph", text: "Private draft." }],
				},
			],
		],
		memberHandover.workspaceId,
		LOCAL_DEMO_TEAMMATES[0].id,
	);
	return [
		{
			workspaceId: memberHandover.workspaceId,
			tables: {
				os_outputs: [
					...privateFiles.os_outputs!,
					...memberHandover.documents.map(({ id, title, revisionId }) => ({
						id,
						organization_id: ORG,
						workspace_id: memberHandover.workspaceId,
						kind: "document",
						title,
						status: "active",
						current_revision_id: revisionId,
						created_by_kind: "user",
						created_by_id: LOCAL_DEMO_TEAMMATES[0].id,
						created_at: now,
						updated_at: now,
					})),
				],
				os_output_revisions: [
					...privateFiles.os_output_revisions!,
					...memberHandover.documents.map(({ id, revisionId, text }) => ({
						id: revisionId,
						organization_id: ORG,
						output_id: id,
						revision: 1,
						...inlineRevisionBody({
							kind: "document",
							blocks: [{ type: "paragraph", text }],
						}),
						access_envelope: ENVELOPE,
						created_by_kind: "user",
						created_by_id: LOCAL_DEMO_TEAMMATES[0].id,
						created_at: now,
					})),
				],
			},
		},
		{
			workspaceId: APP_WORKSPACE,
			tables: {
				os_outputs: [
					{
						id: REPLY_COLLECTION_SHEET,
						organization_id: ORG,
						workspace_id: APP_WORKSPACE,
						kind: "sheet",
						title: "Collection replies",
						current_revision_id: repliesRevision,
						...owner,
					},
					{
						id: sheetId,
						organization_id: ORG,
						workspace_id: APP_WORKSPACE,
						kind: "sheet",
						title: "Opportunities",
						current_revision_id: sheetRevision,
						...owner,
					},
					{
						id: demoRevenueSheetId,
						organization_id: ORG,
						workspace_id: APP_WORKSPACE,
						kind: "sheet",
						title: "Weekly Revenue Summary",
						current_revision_id: demoRevenueRevisionId,
						...owner,
					},
					...appFiles.os_outputs!,
				],
				os_output_revisions: [
					{
						id: repliesRevision,
						organization_id: ORG,
						output_id: REPLY_COLLECTION_SHEET,
						revision: 1,
						...inlineRevisionBody({
							kind: "sheet",
							columns: ["Recipient", "Reply"],
							rows: [],
						}),
						access_envelope: ENVELOPE,
						...owner,
					},
					{
						id: sheetRevision,
						organization_id: ORG,
						output_id: sheetId,
						revision: 1,
						...inlineRevisionBody(sheet),
						access_envelope: ENVELOPE,
						...owner,
					},
					{
						id: demoRevenueRevisionId,
						organization_id: ORG,
						output_id: demoRevenueSheetId,
						revision: 1,
						...inlineRevisionBody(sheetContent),
						access_envelope: ENVELOPE,
						...owner,
					},
					...appFiles.os_output_revisions!,
				],
			},
		},
		{
			workspaceId: WORKSPACE,
			tables: {
				os_outputs: [
					{
						id: demoTodayId,
						organization_id: ORG,
						workspace_id: WORKSPACE,
						kind: "document",
						title: "PricePilot Today",
						status: "active",
						current_revision_id: uid(177, 1),
						...owner,
						created_at: now,
						updated_at: now,
					},
				],
				os_output_revisions: [
					{
						id: uid(177, 1),
						organization_id: ORG,
						output_id: demoTodayId,
						revision: 1,
						...inlineRevisionBody(demoTodayContent(nowMs)),
						access_envelope: ENVELOPE,
						...owner,
						created_at: now,
					},
				],
			},
		},
	];
}
