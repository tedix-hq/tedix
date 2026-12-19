import criticalActions from "@tedix/api-contract/assets/critical-actions.v1.json";

/** Every action class that always waits for a person, in plain words. */
const PERSON_ONLY_LABELS: Record<string, string> = {
	legal: "Legal commitments",
	money: "Paying or moving money",
	external_message: "Sending messages",
	public_publish: "Publishing",
	credentials: "Sign-ins and secrets",
	access_control: "Changing who has access",
	delete_data: "Deleting data",
	production_settings: "Production settings",
};

export function personOnlyClasses(): string[] {
	return criticalActions.classes.map(
		(rule) => PERSON_ONLY_LABELS[rule.id] ?? rule.id.replace(/_/g, " "),
	);
}

/** Mirrors the API gate on deleting a rule: `os:admin` or `settings:manage`. */
export function hasOsAdminAuthority(
	authority: { permissions: readonly string[] } | undefined,
): boolean {
	return (
		authority?.permissions.some(
			(permission) =>
				permission === "os:admin" || permission === "settings:manage",
		) ?? false
	);
}
