import type { BindingDeps } from "../bindings";
import { bindingCommon } from "./common";
import {
	buildChatBinding,
	buildMachineBinding,
	buildPersonBinding,
	buildTediBinding,
	buildUsageBinding,
	buildWebBinding,
	buildWorkBinding,
} from "./work-and-runs-groups";

export function buildWorkAndRunsBindings(deps: BindingDeps) {
	const common = bindingCommon(deps);

	return {
		web: buildWebBinding(deps, common),
		machine: buildMachineBinding(deps, common),
		usage: buildUsageBinding(deps, common),
		person: buildPersonBinding(deps, common),
		tedi: buildTediBinding(deps, common),
		chat: buildChatBinding(deps, common),
		work: buildWorkBinding(deps, common),
	};
}
