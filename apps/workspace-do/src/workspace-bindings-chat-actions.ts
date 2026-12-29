import type {
	WorkspaceChatActionName,
	WorkspaceChatActionRequest,
} from "@tedix/api-contract/schemas/workspace-chat-action";
import type { BindingDeps } from "./bindings";
import { CallNotApplied } from "./call-failure";
import { chatActionNeedsPrivateWorkspace } from "./chat-actions";
import type {
	WorkspaceBindingContext,
	WorkspaceBindingHost,
} from "./workspace-bindings-types";

/** Runs named product actions as the person who sent this message. */
export function workspaceChatActionDeps(
	host: WorkspaceBindingHost,
	{ scope, turn, started, policy, accountActor }: WorkspaceBindingContext,
): Pick<BindingDeps, "chatAction"> {
	if (!accountActor || !policy.personSent) return {};
	const send = async (
		phase: WorkspaceChatActionRequest["phase"],
		action: WorkspaceChatActionName,
		input: Record<string, unknown>,
	) => {
		const result = await host.workspaceChatAction({
			organizationId: scope.organizationId,
			workspaceId: scope.workspaceId,
			turnId: turn.turnId,
			userId: accountActor.id,
			...(started?.tedi_id ? { tediId: started.tedi_id } : {}),
			phase,
			action,
			// Script values such as undefined are not JSON.
			input: JSON.parse(JSON.stringify(input)),
		});
		if (result.status === "refused") throw new CallNotApplied(result.message);
		return result.value;
	};
	return {
		chatAction: {
			check: async (action) => {
				// Read live: the workspace may have been shared since the turn began.
				if (
					chatActionNeedsPrivateWorkspace(action) &&
					(policy.shared ||
						!(await host.onlyOpenableBy(scope, accountActor.id)))
				)
					throw new CallNotApplied(
						"Other people can open this workspace, so its chat cannot use the organization's websites or manage its templates. Ask in a workspace only you can open.",
					);
			},
			describe: async (action, input) => {
				const title = await send("describe", action, input);
				return typeof title === "string" ? title.slice(0, 200) : null;
			},
			run: (action, input) => send("run", action, input),
		},
	};
}
