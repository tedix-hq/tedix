import { setTimeout as sleep } from "node:timers/promises";
import {
	CREDENTIAL_EXCHANGE_TIMEOUT_MESSAGE,
	RUNNER_CREDENTIAL_EXCHANGE_MS,
} from "./external-agent-session-exchange";

/** One schedule and one outstanding exchange per admitted Attempt. */
export function laneCredentialRenewal(
	write: () => Promise<{ expiresAt: number; usableUntil: number }>,
	active: () => boolean,
	report: (error: unknown) => void,
) {
	let pending: Promise<void> | undefined;
	let renewAt = 0;
	let usableUntil = 0;
	let failures = 0;

	const exchange = async () => {
		try {
			const credential = await write();
			usableUntil = credential.usableUntil;
			// Spread starts across 30 seconds. Even the latest start has a full
			// exchange window before the host's conservative renewal point.
			renewAt =
				credential.expiresAt -
				RUNNER_CREDENTIAL_EXCHANGE_MS -
				Math.random() * 30_000;
			failures = 0;
		} catch (error) {
			const delay = Math.min(5_000 * 2 ** failures, 30_000);
			failures++;
			renewAt = Date.now() + delay * (1 + Math.random());
			throw error;
		}
	};
	const beforeSend = async () => {
		try {
			await exchange();
		} catch (error) {
			if (
				!(error instanceof Error) ||
				error.message !== CREDENTIAL_EXCHANGE_TIMEOUT_MESSAGE
			)
				throw error;
			report(error);
			// A running turn retries on its timer. If there is no usable token
			// for launch, retry the same session once before refusing the turn.
			if (usableUntil > Date.now()) return;
			await sleep(Math.max(0, renewAt - Date.now()));
			if (!active()) throw error;
			await exchange();
		}
	};
	const clear = () => {
		pending = undefined;
	};
	return {
		ensure() {
			const now = Date.now();
			if (now < usableUntil && (pending || now < renewAt))
				return Promise.resolve();
			return (pending ??= beforeSend().finally(clear));
		},
		tick() {
			if (pending || Date.now() < renewAt || !active()) return;
			pending = exchange().finally(clear);
			return pending.catch(report);
		},
	};
}
