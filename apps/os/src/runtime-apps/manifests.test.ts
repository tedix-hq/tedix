import { OsGadgetManifestWriteSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { describe, expect, it } from "vite-plus/test";
import bookings from "./bookings/manifest.json";
import contractReminders from "./contract-reminders/manifest.json";
import customerUpdates from "./customer-updates/manifest.json";
import designReview from "./design-review/manifest.json";
import eventPrep from "./event-prep/manifest.json";
import handbookPublication from "./handbook-publication/manifest.json";
import holidayHandoff from "./holiday-handoff/manifest.json";
import monthClose from "./month-close/manifest.json";
import quarterClose from "./quarter-close/manifest.json";
import requestForm from "./request-form/manifest.json";
import signOff from "./sign-off/manifest.json";
import quoteHandoff from "./quote-handoff/manifest.json";
import receiptReconciliation from "./receipt-reconciliation/manifest.json";
import receiptReview from "./receipt-review/manifest.json";
import replyCollection from "./reply-collection/manifest.json";
import teamAbsences from "./team-absences/manifest.json";
import teamVote from "./team-vote/manifest.json";
import translationReview from "./translation-review/manifest.json";
import weeklyHours from "./weekly-hours/manifest.json";
import weeklyTasks from "./weekly-tasks/manifest.json";
import workOutcomes from "./work-outcomes/manifest.json";
import workProgress from "./work-progress/manifest.json";
import workshopTools from "./workshop-tools/manifest.json";

// The API rejects a revision whose manifest fails this schema, so a checked-in
// manifest that fails here cannot be installed in any workspace.
describe("bundled runtime app manifests", () => {
	it.each([
		["bookings", bookings],
		["contract-reminders", contractReminders],
		["customer-updates", customerUpdates],
		["design-review", designReview],
		["event-prep", eventPrep],
		["handbook-publication", handbookPublication],
		["holiday-handoff", holidayHandoff],
		["month-close", monthClose],
		["quarter-close", quarterClose],
		["quote-handoff", quoteHandoff],
		["receipt-reconciliation", receiptReconciliation],
		["receipt-review", receiptReview],
		["request-form", requestForm],
		["sign-off", signOff],
		["reply-collection", replyCollection],
		["team-absences", teamAbsences],
		["team-vote", teamVote],
		["translation-review", translationReview],
		["weekly-hours", weeklyHours],
		["weekly-tasks", weeklyTasks],
		["work-outcomes", workOutcomes],
		["work-progress", workProgress],
		["workshop-tools", workshopTools],
	])("%s is accepted as an app revision", (_name, manifest) => {
		const result = OsGadgetManifestWriteSchema.safeParse(manifest);
		expect(result.error?.issues ?? []).toEqual([]);
	});
});
