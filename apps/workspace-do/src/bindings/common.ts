import { CallNotApplied } from "../call-failure";
import { parseWorkspaceFileAction } from "../file-actions";
import type { BindingDeps } from "../bindings";

export function bindingCommon(deps: BindingDeps) {
	return {
		compliance: deps.compliance,
		accountability: deps.accountability,
		actor: deps.actor,
		source: deps.source,
		onRecorded: deps.onRecorded,
	};
}

export function fileActionFor(deps: BindingDeps) {
	return (binding: "outputs" | "apps" | "resources", method: string) =>
		(input: unknown) => {
			if (!deps.fileAction)
				throw new CallNotApplied(
					"A person must send the turn to change workspace files, apps or resources",
				);
			return deps.fileAction(parseWorkspaceFileAction(binding, method, input));
		};
}
