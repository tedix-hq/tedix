import type { BindingDeps } from "../bindings";
import { bindingCommon } from "./common";
import {
	buildChatBinding,
	buildMachineBinding,
	buildPersonBinding,
	buildSettingsBinding,
	buildTeamBinding,
	buildTediBinding,
	buildOrganizationBinding,
	buildDiagnosticsBinding,
	buildUsageBinding,
	buildWebBinding,
	buildWorkBinding,
} from "./work-and-runs-groups";

export function buildWorkAndRunsBindings(deps: BindingDeps) {
	const common = bindingCommon(deps);

	return {
		web: buildWebBinding(deps, common),
		machine: buildMachineBinding(deps, common),
		organization: buildOrganizationBinding(deps, common),
		diagnostics: buildDiagnosticsBinding(deps, common),
		usage: buildUsageBinding(deps, common),
		person: buildPersonBinding(deps, common),
		settings: buildSettingsBinding(deps, common),
		team: buildTeamBinding(deps, common),
		tedi: buildTediBinding(deps, common),
		chat: buildChatBinding(deps, common),
		work: buildWorkBinding(deps, common),
	};
}
