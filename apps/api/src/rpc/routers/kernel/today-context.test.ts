import { beforeEach, expect, it, vi } from "vite-plus/test";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import type { DbClient } from "@tedix/db/client";
import { readWorkApps } from "../../../services/work-apps";
import { getOsOutput } from "../../../services/workspace-output-storage-reads";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { readFullOutputRevision } from "../../../services/workspace-output-revisions";
import { readSavedToday } from "./today-context";

vi.mock("../../../services/work-apps", () => ({
	readWorkApps: vi.fn(),
}));
vi.mock("../../../services/workspace-output-storage-reads", () => ({
	getOsOutput: vi.fn(),
}));
vi.mock("../../../services/workspace-output-revisions", () => ({
	readFullOutputRevision: vi.fn(),
}));
vi.mock("@tedix/db/queries/os-workspaces/workspaces", () => ({
	getOsWorkspace: vi.fn(),
}));
const db = {} as DbClient;
const outputId = "11111111-1111-4111-8111-111111111111";
const content = canonicalizeOutputContent({
	kind: "document",
	blocks: [
		{ type: "paragraph", text: "Help the team." },
		{ type: "paragraph", text: "Updated 18 October at 06:45." },
		{ type: "paragraph", text: "6 projects quiet" },
		{
			type: "table",
			headers: [
				"Project",
				"Goal",
				"Progress",
				"Running",
				"Needs you",
				"Project link",
				"Receipts link",
				"Deck link",
			],
			rows: [
				[
					"Website",
					"Make it useful.",
					"1 task finished.",
					"Running now: Review (Codex)",
					"2",
					"/work/projects/website",
					"/work?tab=in-progress&project=website",
					"/work?tab=needs-you&type=decisions&project=website",
				],
			],
		},
	],
});
beforeEach(() => {
	vi.resetAllMocks();
	vi.mocked(readWorkApps).mockResolvedValue([
		{
			revision: {
				manifest: JSON.stringify({
					entry: "tedix:app/activity-feed",
					config: {
						version: 1,
						scope: "organization",
						projects: [],
						today: {
							outputId,
							skillId: outputId,
							tediId: outputId,
							personId: "fictional-person",
						},
					},
				}),
			},
		},
	] as never);
	vi.mocked(getOsOutput).mockResolvedValue({
		id: outputId,
		currentRevisionId: "edition",
		workspaceId: "shared",
		status: "active",
	} as never);
	vi.mocked(getOsWorkspace).mockResolvedValue({
		visibility: "org",
		status: "active",
	} as never);
	vi.mocked(readFullOutputRevision).mockResolvedValue({
		outputId,
		content: JSON.stringify(content),
		accessEnvelope: '{"version":1,"sources":[]}',
	} as never);
});
it("reads the saved Feed edition without recomputing progress, retaining its date and links", async () => {
	const text = await readSavedToday(db, "fictional-org", "fictional-person");
	expect(text).toContain("Help the team.");
	expect(text).toContain("Updated 18 October at 06:45.");
	expect(text).toContain("[Website](/work/projects/website)");
	expect(text).toContain(
		"[1 task finished.](/work?tab=in-progress&project=website)",
	);
	expect(text).toContain("6 projects quiet");
	expect(readWorkApps).toHaveBeenCalledWith(
		db,
		"fictional-org",
		{ userIds: [] },
		201,
	);
});
it("does not read another person's configured digest", async () => {
	expect(
		await readSavedToday(db, "fictional-org", "another-person"),
	).toBeNull();
	expect(getOsOutput).not.toHaveBeenCalled();
});
it("excludes private workspaces even when the Feed refers to one", async () => {
	vi.mocked(getOsWorkspace).mockResolvedValue({
		visibility: "private",
		status: "active",
	} as never);
	expect(
		await readSavedToday(db, "fictional-org", "fictional-person"),
	).toBeNull();
	expect(readFullOutputRevision).not.toHaveBeenCalled();
});
it("does not inject content carrying derived resource restrictions", async () => {
	vi.mocked(readFullOutputRevision).mockResolvedValue({
		outputId,
		content: JSON.stringify(content),
		accessEnvelope: '{"version":1,"sources":[{}]}',
	} as never);
	expect(
		await readSavedToday(db, "fictional-org", "fictional-person"),
	).toBeNull();
});
