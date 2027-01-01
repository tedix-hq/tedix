import type { AppStarterSummary } from "@tedix/api-contract/schemas/os-blueprint-management";
import bookings from "@/runtime-apps/bookings/manifest.json";
import goalCheckIn from "@/runtime-apps/goal-check-in/manifest.json";
import quarterClose from "@/runtime-apps/quarter-close/manifest.json";
import requestForm from "@/runtime-apps/request-form/manifest.json";
import teamVote from "@/runtime-apps/team-vote/manifest.json";

/**
 * The apps the dialog builds itself, so search finds them beside the saved
 * templates. Only names and descriptions: their files stay with the dialog.
 */
export const BUILTIN_APP_STARTERS: readonly AppStarterSummary[] = [
	["bookings", bookings.config.settings.copy.title, bookings.description],
	["team-vote", teamVote.config.settings.copy.title, teamVote.description],
	["request-form", "Request form", requestForm.description],
	[
		"weekly-goal-check-in",
		goalCheckIn.config.settings.copy.title,
		goalCheckIn.description,
	],
	[
		"quarter-close",
		quarterClose.config.settings.copy.title,
		quarterClose.description,
	],
].map(([id, name, description]) => ({
	id: id!,
	name: name!,
	appName: name!,
	description: description!,
	templateDescription: null,
	from: "gallery",
	sourceIds: [],
}));
