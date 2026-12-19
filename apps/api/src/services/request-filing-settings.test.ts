import { expect, it } from "vite-plus/test";
import { migratedCoreFixture } from "../../test/core-postgres";
import {
	automaticFilingEnabled,
	requestFilingSettings,
	setAutomaticFiling,
} from "./request-filing-settings";
it("sharing requires an explicit choice scoped to both the owner and the organization", async () => {
	const { db } = await migratedCoreFixture();
	const owner = { organizationId: "org-example", userId: "user-ada" };
	expect(await automaticFilingEnabled(db, owner)).toBe(false);
	await setAutomaticFiling(db, owner, true, "project-intake");
	expect(await automaticFilingEnabled(db, owner)).toBe(true);
	expect(
		await automaticFilingEnabled(db, { ...owner, organizationId: "org-other" }),
	).toBe(false);
	expect(
		await automaticFilingEnabled(db, { ...owner, userId: "user-grace" }),
	).toBe(false);
	await setAutomaticFiling(db, owner, false);
	expect(await automaticFilingEnabled(db, owner)).toBe(false);
	expect((await requestFilingSettings(db, owner)).intakeProjectId).toBe(
		"project-intake",
	);
	expect(
		(await requestFilingSettings(db, { ...owner, userId: "user-grace" }))
			.intakeProjectId,
	).toBeNull();
	await setAutomaticFiling(db, owner, true, null);
	expect((await requestFilingSettings(db, owner)).intakeProjectId).toBeNull();
});
