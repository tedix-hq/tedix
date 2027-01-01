import type { Session } from "electron";
import {
	RuntimeEntitlementDenialCodeSchema,
	runtimeInferenceDenialReason,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import type {
	ScreenContext,
	ScreenRecord,
} from "@tedix/api-contract/utils/mac-control";
import {
	firstStepTimedOut,
	noOrganizationOpen,
	screenRequestTimedOut,
} from "./mac-assist-result";
import { isOrganizationsHost, isOsPage } from "./navigation";
import {
	OsCallError,
	osCall,
	osStream,
	type OsStreamPhase,
	OsStreamTimeout,
} from "./os-call";

export type MacAccount =
	| { session: Session; page: string; email: string }
	| "local"
	| "signed-out";

export function screenPlanError(
	error: unknown,
	cloud: boolean,
	locale: string,
) {
	if (error instanceof OsStreamTimeout)
		return error.phase === "first-step"
			? firstStepTimedOut
			: screenRequestTimedOut;
	if (!cloud)
		return "The model could not read the screen or returned an invalid action.";
	const fallback = "Tedix Cloud couldn’t read the screen. Try again.";
	const signIn = "Sign in to Tedix and reopen Control Mac.";
	if (!(error instanceof OsCallError)) return fallback;
	switch (error.code) {
		case "TOO_MANY_REQUESTS":
			return "Screen analysis is busy. Try again shortly.";
		case "UNAUTHORIZED":
			return signIn;
		case "NO_ORGANIZATION":
			return error.message;
		case "FORBIDDEN": {
			if (error.message === "Sign in to Tedix on this Mac.") return signIn;
			// Use the API's reason code. The detail may contain private billing
			// figures and chat-only advice; this result can be shared with a job.
			const denial = RuntimeEntitlementDenialCodeSchema.safeParse(
				/^Inference blocked by billing policy: ([a-z_]+)(?: — |$)/.exec(
					error.message,
				)?.[1],
			);
			if (!denial.success)
				return "Your workspace did not allow screen analysis.";
			if (denial.data === "monthly_credit_limit_reached")
				return locale.split("-")[0] === "de"
					? "Das Tedix-Kreditlimit ist erreicht. Ein Inhaber der Organisation kann unter „Abrechnung“ das Limit erhöhen oder Guthaben hinzufügen."
					: "The Tedix credit limit has been reached. An organization owner can raise the limit or add credits in Billing.";
			return runtimeInferenceDenialReason(denial.data);
		}
		default:
			return fallback;
	}
}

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
	let warmed = -Infinity;
	/**
	 * Has Tedix Cloud answer the sign-in and access checks of a plan request
	 * ahead of the first one, which otherwise waits up to half a second for
	 * them. Tedix keeps those answers for five minutes. Sends no picture, asks
	 * no model and is never waited for.
	 */
	function warm() {
		if (!ready || performance.now() - warmed < 240_000) return;
		warmed = performance.now();
		try {
			const { session, origin } = current();
			// Also opens the connection before any request or picture is sent.
			session.preconnect({ url: origin, numSockets: 1 });
			void osCall(
				session,
				origin,
				"voice/prepareMacStep",
				{},
				AbortSignal.timeout(5000),
			).catch(() => {});
		} catch {
			// Plan requests still check sign-in and can open their own connection.
		}
	}
	warm();
	return {
		ready,
		current,
		warm,
		/**
		 * The first action as soon as Tedix Cloud has all of it, and the
		 * follow-ups once the whole reply arrived for the same sign-in. A reply
		 * that broke off, was stopped or is not a plan has no follow-ups.
		 */
		async plan(input: ScreenContext, signal: AbortSignal) {
			const { session, origin } = current();
			const { timedSteps, verifiedCompletion, notes, ...legacy } = input;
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
						!(timedSteps || verifiedCompletion || notes) ||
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
