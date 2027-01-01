import type { Session } from "electron";
import type {
	ScreenContext,
	ScreenRecord,
} from "@tedix/api-contract/utils/mac-control";
import { noOrganizationOpen } from "./mac-assist-result";
import { isOrganizationsHost, isOsPage } from "./navigation";
import { OsCallError, osStream, type OsStreamPhase } from "./os-call";

export type MacAccount =
	| { session: Session; page: string; email: string }
	| "local"
	| "signed-out";

export function macCloud(
	account: () => MacAccount,
	onTimeout?: (phase: OsStreamPhase) => void,
) {
	const initial = account();
	if (initial === "local") return;
	function current() {
		const next = account();
		if (
			typeof initial === "string" ||
			typeof next === "string" ||
			!isOsPage(initial.page) ||
			!isOsPage(next.page) ||
			new URL(initial.page).origin !== new URL(next.page).origin ||
			initial.session !== next.session ||
			initial.email !== next.email
		)
			throw Error("Reopen Control Mac after signing in to Tedix Cloud.");
		return { session: next.session, origin: new URL(next.page).origin };
	}
	const ready = typeof initial !== "string" && isOsPage(initial.page);
	if (ready) {
		try {
			const { session, origin } = current();
			// Warm DNS/TLS while the panel is open, before sending any request or picture.
			session.preconnect({ url: origin, numSockets: 1 });
		} catch {
			// Plan requests still check sign-in and can open their own connection.
		}
	}
	return {
		ready,
		current,
		/**
		 * The first action as soon as Tedix Cloud has all of it, and the
		 * follow-ups once the whole reply arrived for the same sign-in. A reply
		 * that broke off, was stopped or is not a plan has no follow-ups.
		 */
		async plan(input: ScreenContext, signal: AbortSignal) {
			const { session, origin } = current();
			const { timedSteps, verifiedCompletion, ...legacy } = input;
			const stream = (request: ScreenContext) =>
				osStream<ScreenRecord>(
					session,
					origin,
					"voice/streamMacStep",
					request,
					signal,
					onTimeout,
				);
			let records = stream(input);
			const first = await records
				.next()
				.catch((error: unknown) => {
					if (
						!(timedSteps || verifiedCompletion) ||
						signal.aborted ||
						!(error instanceof OsCallError) ||
						error.code !== "BAD_REQUEST"
					)
						throw error;
					// Older servers reject the capability field before opening a stream.
					current();
					records = stream(legacy);
					return records.next();
				})
				.catch((error: unknown) => {
					// Tedix refuses there because it can't tell which organization to use.
					if (
						error instanceof OsCallError &&
						error.code === "FORBIDDEN" &&
						isOrganizationsHost(origin)
					)
						throw new OsCallError("NO_ORGANIZATION", noOrganizationOpen);
					throw error;
				});
			if (first.done || first.value.type !== "step") {
				await records.return();
				throw new OsCallError(
					"BAD_RESPONSE",
					"Tedix sent a reply that couldn’t be read. Try again.",
				);
			}
			try {
				current();
			} catch (error) {
				await records.return();
				throw error;
			}
			const then = (async () => {
				const steps: unknown[] = [];
				try {
					for await (const record of records) {
						if (record.type !== "then") return [];
						steps.push(record.step);
					}
					current();
					return steps;
				} catch {
					return [];
				}
			})();
			return { step: first.value.step, then };
		},
		async transcribe(body: FormData, signal: AbortSignal) {
			const { session, origin } = current();
			const options = {
				credentials: "include",
				redirect: "error",
				cache: "no-store",
				signal,
			} as const;
			const response = await session.fetch(
				origin + "/api/kernel/ws-token",
				options,
			);
			if (!response.ok) throw Error("Voice sign-in failed");
			const { token } = (await response.json()) as { token?: string };
			if (!token || typeof token !== "string")
				throw Error("Voice sign-in failed");
			current();
			const transcript = await session.fetch(
				origin + "/api/kernel/voice/transcribe",
				{
					...options,
					method: "POST",
					headers: { Authorization: "Bearer " + token },
					body,
				},
			);
			current();
			return transcript;
		},
	};
}
