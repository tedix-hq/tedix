import { loginRecovery } from "./setup-login-recovery";
import { saveSettings, settings, steps, working } from "./setup-runtime";
import {
	activeProfile,
	organization,
	profiles,
	signInOnMac,
} from "./setup-sign-ins";
import { refreshSetup } from "./setup-state";
import { step } from "./setup-step";

export async function selectOrganization(id: string): Promise<void> {
	if (working() || !profiles.some((profile) => profile.org === id)) return;
	saveSettings({ organization: id });
	for (const key of Object.keys(steps))
		if (key.startsWith("run:")) delete steps[key];
	return refreshSetup(false);
}

export async function signInOrganization(existing: boolean): Promise<void> {
	if (working()) return;
	const profile = activeProfile;
	const recovery = existing ? loginRecovery() : undefined;
	const target = recovery
		? { workspace: recovery.workspace }
		: existing
			? { org: profile?.org ?? settings().organization }
			: undefined;
	await step("sign-in", (say) => signInOnMac("sign-in", say, target));
	if (profile?.org !== organization())
		for (const key of Object.keys(steps))
			if (key.startsWith("run:") && !steps[key]?.working) delete steps[key];
	return refreshSetup(false);
}
