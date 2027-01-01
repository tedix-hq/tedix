import { expect, it } from "vite-plus/test";
import { workspaceSourceRows, type WorkspaceSource } from "./workspace-sources";

function row(fields: Partial<WorkspaceSource> & Pick<WorkspaceSource, "id">) {
	return {
		name: fields.id,
		providerId: "google-drive",
		resourceType: "account",
		providerResourceId: "account-1",
		connectionScope: "tenant",
		availability: null,
		metadata: {},
		updatedAt: "2026-12-01T10:00:00.000Z",
		...fields,
	} as WorkspaceSource;
}

it("lists one row per app: a skill-linked app drops out when its account is listed", () => {
	const account = row({ id: "account" });
	const appLink = row({
		id: "app-link",
		providerId: "tedix",
		resourceType: "connection",
		providerResourceId: "google-drive",
	});
	const otherApp = row({
		id: "other-link",
		providerId: "tedix",
		resourceType: "connection",
		providerResourceId: "github",
	});
	expect(
		workspaceSourceRows([appLink, account, otherApp]).map((item) => item.id),
	).toEqual(["account", "other-link"]);
});
