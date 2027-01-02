import type { Session } from "electron";
import {
	RuntimeEntitlementDenialCodeSchema,
	runtimeInferenceDenialReason,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import type {
	ScreenContext,
	ScreenDrawing,
	ScreenRecord,
} from "@tedix/api-contract/utils/mac-control";
import {
	connectionLost,
	firstStepTimedOut,
	noOrganizationOpen,
	screenRequestTimedOut,
} from "./mac-assist-result";
import { isOrganizationsHost, isOsPage } from "./navigation";
import {
	OsCallError,
	osCall,
	osStream,
	OsStreamInterrupted,
	type OsStreamPhase,
	OsStreamTimeout,
} from "./os-call";

export type MacAccount =
	| { session: Session; page: string; email: string }
	| "local"
	| "signed-out";

const PREPARED_MS = 240_000;
/**
 * When each sign-in was last prepared. Every Control Mac window shares it, so a
 * window that reopens for the next request does not ask again.
 */
const prepared = new WeakMap<Session, { who: string; at: number }>();

export function screenPlanError(error: unknown, cloud: boolean) {
	if (error instanceof OsStreamTimeout)
		return error.phase === "first-step"
			? firstStepTimedOut
			: screenRequestTimedOut;
	if (error instanceof OsStreamInterrupted) return connectionLost;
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
				return "The Tedix credit limit has been reached. An organization owner can raise the limit or add credits in Billing.";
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
	/**
	 * Has Tedix Cloud answer the sign-in and access checks of a plan request
	 * ahead of the first one, which otherwise waits up to half a second for
	 * them. Tedix keeps those answers for five minutes. The request also opens
	 * the connection. Sends no picture, asks no model and is never waited for.
	 */
	function warm() {
		if (!ready) return;
		try {
			const { session, origin } = current();
			const who = `${origin} ${typeof initial !== "string" && initial.email}`;
			const last = prepared.get(session);
			if (last?.who === who && performance.now() - last.at < PREPARED_MS)
				return;
			const asked = { who, at: performance.now() };
			prepared.set(session, asked);
			void osCall(
				session,
				origin,
				"voice/prepareMacStep",
				{},
				AbortSignal.timeout(5000),
			).catch(() => {
				// Nothing was prepared. The next window or request asks again.
				if (prepared.get(session) === asked) prepared.delete(session);
			});
		} catch {
			// Plan requests still check sign-in themselves.
		}
	}
	/** The tasks that already looked again after a lost connection. */
	const replanned = new Set<string>();
	warm();
	return {
		ready,
		current,
		warm,
		/**
		 * Whether this task may look at the screen and plan once more. Only after
		 * the connection broke before `plan` gave an action: nothing reached the
		 * Mac, so nothing can happen twice. Once for each task, and never for
		 * another sign-in. The caller checks that the task is still wanted.
		 */
		replans(error: unknown, taskId: string) {
			if (!(error instanceof OsStreamInterrupted) || replanned.has(taskId))
				return false;
			replanned.add(taskId);
			try {
				current();
				return true;
			} catch {
				return false;
			}
		},
		/**
		 * The first action as soon as Tedix Cloud has all of it, and the
		 * follow-ups once the whole reply arrived for the same sign-in. A reply
		 * that broke off, was stopped or is not a plan has an unreadable tail
		 * (`undefined`), distinct from a reply that ended with no follow-ups.
		 *
		 * With `drawings` set, each drawing goes to `draw` as it arrives, for
		 * showing only. It is never a step and never a follow-up.
		 */
		async plan(
			input: ScreenContext,
			signal: AbortSignal,
			draw?: (drawing: ScreenDrawing) => void,
		) {
			const { session, origin } = current();
			const {
				timedSteps,
				verifiedCompletion,
				notes,
				declaresShow,
				drawings,
				...legacy
			} = input;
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
						!(
							timedSteps ||
							verifiedCompletion ||
							notes ||
							declaresShow ||
							drawings
						) ||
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
						if (record.type === "drawing") {
							current();
							signal.throwIfAborted();
							draw?.(record.drawing);
						} else if (
							record.type === "then" &&
							record.step &&
							typeof record.step === "object" &&
							!Array.isArray(record.step)
						)
							steps.push(record.step);
						else return undefined;
					}
					current();
					signal.throwIfAborted();
					return steps;
				} catch {
					return undefined;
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
