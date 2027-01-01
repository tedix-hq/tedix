import type { WorkspaceChatActionName } from "@tedix/api-contract/schemas/workspace-chat-action";
import {
	CallRefusedError,
	type MethodPolicy,
	wrapBinding,
} from "@tedix/agent-governance/wrap-binding";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { BindingDeps } from "../bindings";
import { CallNotApplied } from "../call-failure";
import {
	CHAT_ACTION_POLICY,
	type ChatActionBinding,
	chatActionGate,
	chatActionMethods,
} from "../chat-actions";
import { bindingCommon } from "./common";

export interface ApprovalTarget {
	id: string;
	title: string;
}

/** What a held action would change, read before its card is shown. */
const approvalTargets = new WeakMap<CallRefusedError, ApprovalTarget>();

export function approvalTargetOf(error: unknown): ApprovalTarget | undefined {
	return error instanceof CallRefusedError
		? approvalTargets.get(error)
		: undefined;
}

function targetId(input: Record<string, unknown>): string | undefined {
	return [
		input.appId,
		input.blueprintId,
		input.changeId,
		input.siteId,
		input.outputId,
		input.shareId,
	].find((id): id is string => typeof id === "string");
}

type Method = (input?: unknown) => Promise<unknown>;

/**
 * The template, app run, file comment and website actions of one binding. Each call is
 * checked and recorded by the same gate as every other binding. An action
 * that waits for the person first asks the product what it would change, so
 * one that cannot run is refused before anyone sees a card.
 */
export function buildChatActions(
	deps: BindingDeps,
	binding: ChatActionBinding,
	resource: "app" | "blueprint" | "output" | "share" | "site",
): Record<string, Method> {
	const methods = chatActionMethods(binding);
	const nameOf = (method: string) =>
		`${binding}.${method}` as WorkspaceChatActionName;
	const policies: Record<string, MethodPolicy> = {};
	const actions: Record<string, Method> = {};
	for (const method of methods) {
		policies[method] = CHAT_ACTION_POLICY[chatActionGate(binding, method)!];
		actions[method] = async (input) =>
			deps.chatAction!.run(nameOf(method), input as Record<string, unknown>);
	}
	const gated = wrapBinding(actions, {
		...bindingCommon(deps),
		resource,
		methods: policies,
	});
	return Object.fromEntries(
		methods.map((method): [string, Method] => [
			method,
			async (input = {}) => {
				if (!deps.chatAction)
					throw new CallNotApplied(
						"Templates, app runs, file comments, sharing and websites need a message a person sent themself",
					);
				if (!isRecord(input))
					throw new CallNotApplied("Give the arguments as one object");
				const name = nameOf(method);
				await deps.chatAction.check(name);
				const gate = chatActionGate(binding, method);
				if (gate !== "read" && Object.keys(input).length === 0)
					throw new CallNotApplied(
						`Missing arguments for ${name}. Check the method's required fields before requesting approval.`,
					);
				if (gate !== "ask" && name !== "sharing.addPerson")
					return gated[method]!(input);
				const title = await deps.chatAction.describe(name, input);
				try {
					return await gated[method]!(input);
				} catch (error) {
					if (title && error instanceof CallRefusedError)
						approvalTargets.set(error, {
							id: targetId(input) ?? name,
							title,
						});
					throw error;
				}
			},
		]),
	);
}
