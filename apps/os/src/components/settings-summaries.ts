import type {
	OrganizationPermission,
	OsCallerAuthority,
	OsUserPreferencesState,
} from "@tedix/api-contract/schemas/user-settings";
import type { AiGatewayAdmissionPolicy } from "@tedix/api-contract/schemas/tedi-config";
import { absoluteTime } from "@/lib/time";
import { germanCopy } from "@/shared/os-copy-de";
import { isRevisionConflict } from "@/lib/use-os-preferences";

/**
 * The save button's state, kept explicit so "nothing changed", "saving" and
 * "the store moved under you" never collapse into one disabled button with no
 * explanation.
 */
type SaveState = "clean" | "dirty" | "saving" | "conflict" | "error";

export function saveState(input: {
	dirty: boolean;
	isPending: boolean;
	error: unknown;
}): SaveState {
	if (input.isPending) return "saving";
	if (input.error)
		return isRevisionConflict(input.error) ? "conflict" : "error";
	return input.dirty ? "dirty" : "clean";
}

/**
 * How a stored preference set is described. A profile that has never been
 * saved must not read as a set of deliberate choices, so the two are worded
 * differently and the timestamp only appears when there is a real write.
 */
export function preferenceOrigin(
	state: OsUserPreferencesState,
	localEvaluation = false,
): string {
	if (state.source === "default" && state.revision === 0) {
		return localEvaluation
			? germanCopy(
					"Local defaults — nothing saved to this isolated profile yet.",
					"Lokale Voreinstellungen – in diesem isolierten Profil wurde noch nichts gespeichert.",
				)
			: germanCopy(
					"Platform defaults — nothing saved to your profile yet.",
					"Plattformstandard – in deinem Profil wurde noch nichts gespeichert.",
				);
	}
	if (state.source === "default") {
		return germanCopy(
			"Stored preferences could not be read and platform defaults are shown; saving replaces them.",
			"Die gespeicherten Einstellungen konnten nicht geladen werden. Der Plattformstandard wird angezeigt und ersetzt sie beim Speichern.",
		);
	}
	return `${
		localEvaluation
			? germanCopy(
					"Saved to this isolated local profile",
					"In diesem isolierten lokalen Profil gespeichert",
				)
			: germanCopy(
					"Saved to your Tedix profile",
					"In deinem Tedix-Profil gespeichert",
				)
	}${state.updatedAt ? ` · ${absoluteTime(state.updatedAt)}` : ""}.`;
}

export function inferenceAdmissionLabel(input: {
	active: boolean;
	localEvaluation: boolean;
	localInferenceEnabled: boolean;
}): string {
	if (!input.active) return germanCopy("AI is blocked", "KI ist gesperrt");
	if (!input.localEvaluation)
		return germanCopy("AI is available", "KI ist verfügbar");
	return input.localInferenceEnabled
		? germanCopy(
				"Paid remote AI is enabled for this local session",
				"Kostenpflichtige KI über einen externen Anbieter ist für diese lokale Sitzung aktiviert",
			)
		: germanCopy(
				"AI replies are off in this local session",
				"KI-Antworten sind für diese lokale Sitzung deaktiviert",
			);
}

/** Summarize the organization policy shown in Organization details. */
export function modelPolicySummary(
	policy: AiGatewayAdmissionPolicy | null,
): string {
	return policy?.allowedModelTiers?.length
		? `${germanCopy("Models:", "Modelle:")} ${policy.allowedModelTiers.join(" · ")}`
		: germanCopy("Any model allowed", "Alle Modelle sind erlaubt");
}

/**
 * What the four assignable membership roles let a person do, in one sentence
 * each. `authority.role` is a free-form membership value — custom roles exist
 * in the identity provider — so anything outside this map is summarized from
 * the granted capabilities instead. The exact codes stay under Technical
 * details in the rendered row.
 */
const ROLE_SUMMARIES: Record<string, readonly [string, string]> = {
	owner: [
		"You can manage this organization, including billing and members.",
		"Du kannst diese Organisation verwalten, einschließlich Abrechnung und Mitgliedern.",
	],
	admin: [
		"You can manage this organization, except billing.",
		"Du kannst diese Organisation verwalten, mit Ausnahme der Abrechnung.",
	],
	member: [
		"You can do everyday work and build apps here. An owner or admin manages members and settings; owners manage billing.",
		"Du kannst hier Aufgaben erledigen und Apps erstellen. Die Administration und der Eigentümer verwalten Mitglieder und Einstellungen. Die Abrechnung liegt beim Eigentümer.",
	],
	viewer: [
		"You can view this organization's work, but you can't make changes.",
		"Du kannst die Aufgaben dieser Organisation ansehen, aber keine Änderungen vornehmen.",
	],
};

export function joinPhrases(phrases: readonly string[]): string {
	if (phrases.length <= 2) return phrases.join(" and ");
	return `${phrases.slice(0, -1).join(", ")}, and ${phrases.at(-1)}`;
}

export function capabilityPhrases(permissions: readonly string[]): string[] {
	const has = (...codes: OrganizationPermission[]) =>
		codes.some((code) => permissions.includes(code));
	const phrases: string[] = [];
	if (has("apps:create", "apps:update", "apps:delete"))
		phrases.push("manage apps");
	else if (has("apps:read")) phrases.push("view apps");
	if (has("tedis:create", "tedis:update", "tedis:delete"))
		phrases.push("manage agents");
	else if (has("tedis:read")) phrases.push("view agents");
	if (has("os:admin")) phrases.push("administer the OS");
	else if (has("os:publish", "os:approve"))
		phrases.push("publish and approve work in the OS");
	else if (has("os:author")) phrases.push("build apps and work in the OS");
	else if (has("os:run")) phrases.push("run work in the OS");
	else if (has("os:read")) phrases.push("use the OS");
	if (has("team:manage")) phrases.push("manage members and roles");
	else if (has("team:read")) phrases.push("view members");
	if (
		has(
			"settings:manage",
			"secrets:manage",
			"integrations:manage",
			"api_keys:manage",
		)
	)
		phrases.push("manage organization settings, keys, and integrations");
	if (has("billing:manage")) phrases.push("manage billing");
	else if (has("billing:read")) phrases.push("view billing");
	if (has("analytics:read")) phrases.push("view analytics");
	if (has("catalog:manage")) phrases.push("manage the app catalog");
	if (has("platform:admin")) phrases.push("administer the platform");
	return phrases;
}

/**
 * What the caller's role allows, in plain words: a hand-written sentence for
 * the known roles, a capability summary for a custom role, and an honest
 * statement for machine or permissionless sign-ins.
 */
export function authoritySummary(
	authority: OsCallerAuthority,
	local = false,
): string {
	const role = authority.role?.toLowerCase();
	if (local && role === "owner")
		return germanCopy(
			"You can manage Tedix, its agents and its connections on this Mac.",
			"Du kannst Tedix, seine Agenten und Verbindungen auf diesem Mac verwalten.",
		);
	const summary =
		role && Object.hasOwn(ROLE_SUMMARIES, role)
			? ROLE_SUMMARIES[role]
			: undefined;
	if (!local && summary) return germanCopy(...summary);
	if (authority.permissions.length > 0) {
		const phrases = capabilityPhrases(authority.permissions);
		if (phrases.length > 0) return `You can ${joinPhrases(phrases)}.`;
	}
	if (authority.authType === "tedi") {
		return "This is an agent identity — its access comes from its granted capabilities.";
	}
	if (authority.machineScopes.length > 0) {
		return "This is a machine sign-in; its access is set by the permissions listed under Advanced.";
	}
	return local
		? "This sign-in has no permissions on this Mac."
		: "This sign-in has no permissions in this organization.";
}
