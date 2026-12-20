import { statSync } from "node:fs";
import { answerDeliveryPath } from "./hooks/answer-delivery";
import type { ReadJson } from "./hooks/cli-json-read";
import { type Binding, bindingFor } from "./hooks/decision-capture-calls";
import type { HostAgentDeps } from "./host-agent";
import { protectedResumeReason } from "./supervise-privacy";
import type { LocalSession } from "./supervise-questions";
import type { SupervisorAnswersState } from "./supervisor-answers";

const BINDING_TTL_MS = 10 * 60 * 1000;

export type SessionReadDeps = Pick<HostAgentDeps, "env" | "read">;

export function deliveryPath(
	env: NodeJS.ProcessEnv,
	local: LocalSession,
	key: string,
): string {
	return answerDeliveryPath(env, local.host, local.session, key);
}

/**
 * Reads that resolve their context from the session's checkout, as in its
 * hooks. The read gets `cwd` instead of this process changing directory:
 * `process.chdir` round trips made `getcwd` fail with EINTR under launchd.
 * Check protected-folder access before inspecting the checkout itself.
 */
export function reader(deps: SessionReadDeps, cwd: string): ReadJson {
	// Keep the bounded privacy check before filesystem reads: TCC can stall them.
	const blocked = protectedResumeReason(cwd, deps.env);
	return (args, timeoutMs, input) => {
		if (blocked) return Promise.reject(new Error(blocked));
		try {
			if (!statSync(cwd).isDirectory()) throw new Error("not a directory");
		} catch {
			return Promise.reject(
				new Error(`session checkout is missing or unavailable: ${cwd}`),
			);
		}
		return deps.read(args, timeoutMs, input, {
			cwd,
			env: deps.env,
		});
	};
}

export function hookDeps(deps: SessionReadDeps, cwd: string) {
	return {
		env: deps.env,
		stdin: "",
		cwd,
		read: reader(deps, cwd),
		write: () => {},
	};
}

export async function bindingOf(
	state: SupervisorAnswersState,
	local: LocalSession,
	now: number,
): Promise<Binding | undefined> {
	const cached = state.bindings.get(local.session);
	if (cached && now - cached.at < BINDING_TTL_MS) return cached.binding;
	let binding: Binding | undefined;
	try {
		binding = await bindingFor(hookDeps(state.deps, local.cwd), local.session);
	} catch (error) {
		const reason = `${local.host} ${local.session}: no usable binding for answer delivery: ${(error as Error).message?.slice(0, 600)}`;
		if (state.noted.get(local.session) !== reason) {
			state.noted.set(local.session, reason);
			state.log(reason);
		}
	}
	state.bindings.set(local.session, { at: now, binding });
	return binding;
}
