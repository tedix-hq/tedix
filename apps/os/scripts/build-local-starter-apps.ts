import type { OsBlueprintDefinition } from "@tedix/api-contract/schemas/os-blueprint-definition";
import { buildContractRemindersStarter } from "./build-contract-reminders-starter";
import { buildDesignReviewStarter } from "./build-design-review-starter";
import { buildReceiptReconciliationStarter } from "./build-receipt-reconciliation-starter";
import { buildReceiptReviewStarter } from "./build-receipt-review-starter";
import { buildSignOffStarter } from "./build-sign-off-starter";
import { buildTeamAbsencesStarter } from "./build-team-absences-starter";
import { buildWeeklyHoursStarter } from "./build-weekly-hours-starter";
import { buildWorkshopToolsStarter } from "./build-workshop-tools-starter";
import design from "../src/runtime-apps/design-review/manifest.json";

const owner = { id: "dev-operator", name: "Alex" };
const teammate = { id: "sample-avery", name: "Avery Example" };
const trip = {
	people: ["Alex", "Sam", "Jo"],
	currency: "EUR",
	minorDigits: 2,
};
const emptyReceipts = {
	canReview: true,
	rows: [],
	counted: 0,
	pending: 0,
	totals: [],
	nextOffset: null,
};
async function sample(
	built: Promise<OsBlueprintDefinition>,
	reads?: Record<string, unknown>,
	settings?: Record<string, unknown>,
) {
	const definition = await built;
	const { manifest } = definition.gadgets[0]!;
	if (settings)
		manifest.config = {
			...manifest.config,
			settings: { ...manifest.config?.settings, ...settings },
		};
	return { definition, reads: reads ?? null };
}

// First open after Add: no data has been entered, and Weekly hours needs setup.
const starters = await Promise.all([
	sample(
		buildTeamAbsencesStarter(),
		{
			read: {
				manager: true,
				mine: [],
				answered: [],
				pending: [],
				minimumPresent: 2,
			},
			teamPlan: { days: [] },
		},
		{ roster: [{ ...owner, manager: true }, teammate] },
	),
	sample(buildWeeklyHoursStarter(), {
		readWeek: { setup: true, ownerId: owner.id },
	}),
	sample(buildReceiptReviewStarter(trip), {
		list: {
			...emptyReceipts,
			trip: {
				currency: trip.currency,
				total: "0.00",
				expenses: [],
				transfers: [],
			},
		},
	}),
	sample(
		buildWorkshopToolsStarter(),
		{ list: { tools: [] } },
		{ roster: [owner, teammate] },
	),
	sample(
		buildDesignReviewStarter(),
		{
			list: {
				designer: true,
				files: design.config.settings.files.map((file, slot) => ({
					...file,
					slot,
					revision: 0,
				})),
				points: [],
			},
		},
		{ designerId: owner.id, people: [owner, teammate] },
	),
	sample(buildContractRemindersStarter()),
	sample(buildSignOffStarter(), {
		read: {
			me: owner.id,
			mayStart: true,
			people: [owner, teammate],
			document: {
				title: "Document to sign off",
				version: 1,
				body: { type: "doc", content: [{ type: "paragraph" }] },
			},
			signoff: null,
			earlier: [],
		},
	}),
	sample(buildReceiptReviewStarter(), { list: emptyReceipts }),
	sample(buildReceiptReconciliationStarter()),
]);

console.log(JSON.stringify(starters));
