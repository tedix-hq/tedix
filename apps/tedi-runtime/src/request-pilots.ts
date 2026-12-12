import {
	handleSessionObjectivePilot,
	SESSION_OBJECTIVE_PILOT_PATH,
} from "./session-objective-pilot";
import {
	handleTelegramSecretPilot,
	TELEGRAM_SECRET_PILOT_PATH,
} from "./telegram-secret-pilot";
import {
	handlePrivateDelegationCheck,
	PRIVATE_DELEGATION_CHECK_PATH,
} from "./private-delegation-check";
import type { RuntimeRequestHost } from "./runtime-request-handler";

export function handlePilotRequest(
	host: Pick<
		RuntimeRequestHost,
		"ctx" | "env" | "sessionObjectivePilotInstance"
	>,
	request: Request,
	url: URL,
) {
	if (url.pathname === SESSION_OBJECTIVE_PILOT_PATH)
		return handleSessionObjectivePilot(
			request,
			host.ctx,
			host.env,
			host.sessionObjectivePilotInstance,
		);
	if (url.pathname === TELEGRAM_SECRET_PILOT_PATH)
		return handleTelegramSecretPilot(request, host.ctx, host.env);
	if (url.pathname === PRIVATE_DELEGATION_CHECK_PATH)
		return handlePrivateDelegationCheck(request, host.ctx, host.env);
}
