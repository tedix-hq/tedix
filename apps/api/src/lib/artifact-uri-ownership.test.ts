import { describe, expect, it } from "vite-plus/test";
import { inspectArtifactUriOwnership } from "./artifact-uri-ownership";

const OWNER = {
	organizationId: "org-1",
	tediId: "11111111-1111-4111-8111-111111111111",
};
const PEER = "22222222-2222-4222-8222-222222222222";

const inspect = (uri: string | null | undefined) =>
	inspectArtifactUriOwnership({ ...OWNER, uri });

describe("inspectArtifactUriOwnership", () => {
	it("accepts direct artifacts and same-organization workstation keys", () => {
		for (const uri of [
			`r2://test-tedi-artifacts/${OWNER.tediId}/artifacts/deliverable/report.md`,
			`r2://test-tedi-artifacts/${OWNER.tediId}/artifacts/deliverable/bundle/a/`,
			`r2://test-tedi-artifacts/orgs/${OWNER.organizationId}/tedis/${PEER}/workstations/coding/processes/p/terminal/stdout.log`,
			`r2://tedi-storage/orgs/${OWNER.organizationId}/tedis/${OWNER.tediId}/workstations/coding/processes/p/terminal/stdout.log`,
		]) {
			expect(inspect(uri)).toMatchObject({ kind: "owned-r2" });
		}
	});

	it("denies cross-org, organization-less, malformed peer, other-bucket, and foreign direct keys", () => {
		for (const uri of [
			`r2://test-tedi-artifacts/tedis/${OWNER.tediId}/workstations/coding/processes/p/terminal/stdout.log`,
			`r2://test-tedi-artifacts/orgs/org-2/tedis/${PEER}/workstations/coding/processes/p/terminal/evidence.json`,
			`r2://test-tedi-artifacts/orgs/${OWNER.organizationId}/tedis/not-a-uuid/workstations/coding/processes/p/terminal/evidence.json`,
			`r2://test-skill-artifacts/${OWNER.tediId}/artifacts/report.md`,
			`r2://test-tedi-artifacts/${PEER}/artifacts/report.md`,
		]) {
			expect(inspect(uri)).toEqual({ kind: "invalid-r2" });
		}
	});

	it("denies ambiguous and malformed R2 keys", () => {
		for (const suffix of [
			"../secret",
			"%2e%2e/secret",
			"safe/%2Fsecret",
			"safe\\secret",
			"safe\0secret",
			"safe?version=1",
			"safe#fragment",
		]) {
			expect(
				inspect(`r2://test-tedi-artifacts/${OWNER.tediId}/artifacts/${suffix}`),
			).toEqual({ kind: "invalid-r2" });
		}
		expect(inspect("R2://test-tedi-artifacts/key")).toEqual({
			kind: "invalid-r2",
		});
	});
});
