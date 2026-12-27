import type { GuestBrowserTakeoverInput } from "@tedix/api-contract/schemas/tedi-guest-turn";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type { WorkspaceEnv } from "./env";
import type { TediGuestService } from "./tedi";

export interface GuestProfile {
	systemPrompt: string;
	addenda: string;
}

/** A tedi's own object as the workspace service calls it. */
type TediObject = TediGuestService & {
	guestProfile(input: {
		tediId: string;
		organizationId: string;
		sessionKey: string;
		userText: string;
		trust: "trusted" | "untrusted";
		personaOnly?: true;
		compact?: true;
		turnId?: string;
	}): Promise<GuestProfile>;
	guestBrowserTakeover(input: GuestBrowserTakeoverInput): Promise<unknown>;
};

/** Every workspace call to a tedi opens it here, so all reach the same object. */
export function tediStub(
	env: WorkspaceEnv,
	isolateAgentId: string,
): TediObject {
	return durableObjectStubByName(
		env.TEDI_AGENT,
		env,
		isolateAgentId,
	) as unknown as TediObject;
}
