import type { DbClient } from "@tedix/db/client";
import {
	coreConnectionString,
	type CoreStoreEnv,
} from "@tedix/db/core-store/client";
import { coreDb } from "@tedix/db/core-store/scope";

export type FleetAuthorityMode = "disabled" | "co-located";

export interface FleetAuthorityEnv extends CoreStoreEnv {
	// Self-hosted installations can run tenant features with fleet billing and
	// cross-installation jobs disabled.
	TEDIX_FLEET_AUTHORITY_MODE?: string;
}

export class FleetAuthorityUnavailableError extends Error {
	readonly reason: "disabled" | "invalid-mode" | "missing-binding";

	constructor(
		reason: FleetAuthorityUnavailableError["reason"],
		message: string,
	) {
		super(message);
		this.name = "FleetAuthorityUnavailableError";
		this.reason = reason;
	}
}

export function resolveFleetAuthorityMode(
	env: FleetAuthorityEnv,
): FleetAuthorityMode {
	switch (env.TEDIX_FLEET_AUTHORITY_MODE) {
		case "disabled":
		case "co-located":
			return env.TEDIX_FLEET_AUTHORITY_MODE;
		default:
			throw new FleetAuthorityUnavailableError(
				"invalid-mode",
				"TEDIX_FLEET_AUTHORITY_MODE must be explicitly set to disabled or co-located",
			);
	}
}

export function fleetAuthorityModeIssue(env: FleetAuthorityEnv) {
	try {
		resolveFleetAuthorityMode(env);
		return null;
	} catch (error) {
		if (
			!(error instanceof FleetAuthorityUnavailableError) ||
			error.reason !== "invalid-mode"
		)
			throw error;
		return {
			error: "fleet_authority_mode_invalid",
			message: error.message,
		};
	}
}

export function resolveFleetAuthorityDb(env: FleetAuthorityEnv): DbClient {
	assertFleetAuthorityAvailable(env);
	return coreDb(env);
}

export function assertFleetAuthorityAvailable(env: FleetAuthorityEnv): void {
	if (resolveFleetAuthorityMode(env) === "disabled")
		throw new FleetAuthorityUnavailableError(
			"disabled",
			"Fleet authority is disabled for this installation",
		);
	if (!coreConnectionString(env))
		throw new FleetAuthorityUnavailableError(
			"missing-binding",
			"Co-located fleet authority requires CORE_HYPERDRIVE or CORE_DATABASE_URL for Postgres",
		);
}

export function fleetAuthorityIsEnabled(env: FleetAuthorityEnv): boolean {
	if (resolveFleetAuthorityMode(env) === "disabled") return false;
	assertFleetAuthorityAvailable(env);
	return true;
}
