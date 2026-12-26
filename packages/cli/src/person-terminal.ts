import { PERSON_TERMINAL_HEADER } from "@tedix/api-contract/utils/billing-figure-tools";
import { nearestHostHarness } from "./host-ancestry";
import { AGENT_SESSION_ENV } from "./lane-child-env";
import { AGENT_IDENTITY_ENV, type AuthResolution } from "./shared";

/**
 * Whether a person typed this command: a terminal is attached and no coding
 * agent runs the process. An agent on the same computer can use the person's
 * saved sign-in, so the gateway cannot tell the two apart by itself.
 */
export function isPersonTerminal(
	env: NodeJS.ProcessEnv = process.env,
	stdinIsTty: boolean = process.stdin.isTTY === true,
	harness: () => string | undefined = () => nearestHostHarness(env),
): boolean {
	return (
		stdinIsTty &&
		!env.CI &&
		![...AGENT_IDENTITY_ENV, ...AGENT_SESSION_ENV, "CURSOR_AGENT"].some((key) =>
			env[key]?.trim(),
		) &&
		harness() === undefined
	);
}

/** `tedix usage` names a person's terminal; no other command does. */
export function personTerminalHeaders(
	command: string,
	auth: Pick<AuthResolution, "oauthProvider">,
	personTerminal: () => boolean = isPersonTerminal,
): Record<string, string> {
	return command === "usage" && auth.oauthProvider && personTerminal()
		? { [PERSON_TERMINAL_HEADER]: "1" }
		: {};
}
