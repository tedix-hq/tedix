import { createHash } from "node:crypto";
import {
	canonicalizeOutputContent,
	type OsOutputContentDraft,
} from "@tedix/api-contract/utils/os-output-content";
import { demoTodayContent, demoTodayId, uid } from "../apps/os/dev/demo-pack";
import cards from "../apps/os/dev/demo-pack/cards.json";
import {
	APP_WORKSPACE,
	OPPORTUNITIES_SHEET,
	ORG,
	WORKSPACE,
} from "./local-demo-pack-ids";

type Row = Record<string, string | number | null>;
const ENVELOPE = JSON.stringify({ version: 1, sources: [] });
const owner = { created_by_kind: "user", created_by_id: "local-demo-owner" };

/** An inline body with its digest, so a sheet read can upgrade it to blocks. */
export function inlineRevisionBody(content: OsOutputContentDraft) {
	const text = JSON.stringify(canonicalizeOutputContent(content));
	const digest = createHash("sha256").update(text).digest("hex");
	return {
		content: text,
		content_sha256: digest,
		body_r2_key: `os-output-revisions/v1/${ORG}/${digest}.gz`,
		content_bytes: Buffer.byteLength(text),
	};
}

/** The sample company's files, written into each workspace's own store. */
export function demoPackWorkspaceFiles(
	nowMs: number = Date.now(),
): Array<{ workspaceId: string; tables: Record<string, Row[]> }> {
	const now = new Date(nowMs).toISOString();
	const sheetId = OPPORTUNITIES_SHEET;
	const sheetRevision = uid(65, 20);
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
	return [
		{
			workspaceId: APP_WORKSPACE,
			tables: {
				os_outputs: [
					{
						id: sheetId,
						organization_id: ORG,
						workspace_id: APP_WORKSPACE,
						kind: "sheet",
						title: "Opportunities",
						current_revision_id: sheetRevision,
						...owner,
					},
				],
				os_output_revisions: [
					{
						id: sheetRevision,
						organization_id: ORG,
						output_id: sheetId,
						revision: 1,
						...inlineRevisionBody(sheet),
						access_envelope: ENVELOPE,
						...owner,
					},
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
