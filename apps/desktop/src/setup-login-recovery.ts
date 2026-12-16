import { changed } from "./setup-runtime";
import type { SetupState } from "./setup-state";

export const loginAlerts = new Map<
	string,
	NonNullable<SetupState["loginRecovery"]>
>();
let requestedRecovery: string | undefined;
export let loginRecovered: SetupState["loginRecovered"];

export function loginRecovery(): SetupState["loginRecovery"] {
	const alerts = [...loginAlerts.values()];
	return (
		(requestedRecovery ? loginAlerts.get(requestedRecovery) : undefined) ??
		alerts.find((alert) => alert.state === "needs-sign-in") ??
		alerts[0]
	);
}

export function loginRecoveryState() {
	return {
		loginRecovery: loginRecovery(),
		loginRecovered,
		needsSignIn: [...loginAlerts.values()].some(
			(alert) => alert.state === "needs-sign-in",
		),
	};
}

export function focusLoginRecovery(workspace: string): void {
	requestedRecovery = workspace;
	changed();
}

export function finishLoginRecovery(
	workspace: string,
	recovering: boolean,
): void {
	if (recovering) loginRecovered = { workspace, at: Date.now() };
	requestedRecovery = undefined;
	loginAlerts.delete(workspace);
}
