import {
	admissionRetryAt,
	missingExecutorCapability,
	savedAdmissionReasons,
} from "./lane-deferrals";
import type { DispatchItem, QueueReadiness } from "./lane-dispatch-projection";
import type { Receipt } from "./lane-receipts";
import {
	LocalExecutorCapacityError,
	LocalExecutorPaceError,
	LocalExecutorPreflightError,
} from "./lane-routing";
import { isMissingAgentSession } from "./lease-renewer";
import type {
	DeferAdmissionRead,
	ObserveAdmissionSkip,
	TickAdmissionHost,
} from "./tick-admission-host";

export async function checkRouteEligibility(
	host: TickAdmissionHost,
	item: DispatchItem,
	previous: Receipt | undefined,
	observeSkip: ObserveAdmissionSkip,
	deferItemRead: DeferAdmissionRead,
): Promise<boolean> {
	// A capacity pause is never held, so it would cost a Work read on
	// every retry; routing is local and preparation routes again.
	const route = (() => {
		try {
			return host.placement.canChooseSettings(item, host.policy)
				? host.placement.routeWithPick(item, host.policy, previous).route
				: host.offers.route(item, undefined, host.policy, {
						stick: true,
					});
		} catch (error) {
			if (error instanceof LocalExecutorCapacityError) return error;
		}
	})();
	if (route instanceof LocalExecutorCapacityError) {
		const paused = route;
		if (paused instanceof LocalExecutorPreflightError) {
			observeSkip(item, "The executor preflight check failed");
		} else {
			observeSkip(item, paused.message);
			host.logSkipped(item, String(paused));
		}
		if (
			host.options.executor === "any-local" &&
			!(paused instanceof LocalExecutorPaceError)
		)
			await host.placement.noteAllAtLimits(item);
		else await host.failOver(item, paused);
		return false;
	}
	if (!route && host.placement.canChooseSettings(item, host.policy))
		return false;
	const reassignment = route && (await host.reassignRoutedWork(item, route));
	if (reassignment) {
		observeSkip(item, reassignment.reason, reassignment.retryAt);
		host.logSkipped(item, reassignment.reason);
		return false;
	}
	if (
		previous?.session &&
		previous.executorKey &&
		route &&
		route.executor === previous.routing?.executor &&
		missingExecutorCapability(savedAdmissionReasons(previous.note))
	) {
		// The link belongs to the principal. Recheck it without opening
		// a new thread, after fresh candidates across all pages.
		let readiness: QueueReadiness;
		try {
			readiness = await host.call<QueueReadiness>(
				["work", "readiness", item.id],
				previous.session,
				previous.executorKey,
			);
		} catch (error) {
			if (!isMissingAgentSession(error)) {
				deferItemRead(item, "retained-readiness-deferred", error);
				return false;
			}
			// Only admission registers a session again. Drop the saved refusal so
			// no later pass reads through the lost one; admission rechecks the
			// capability and backs off from the same refusal count.
			previous.note = `Session ${previous.session} is gone; admission starts a fresh one`;
			host.save(host.path(item), previous);
			host.log("retained-session-missing", item.id, previous.note);
			return true;
		}
		if (host.admission.rememberAttemptLimit(item, readiness)) return false;
		const missing =
			readiness.ready === false &&
			Array.isArray(readiness.reasons) &&
			missingExecutorCapability(readiness.reasons);
		if (missing) {
			previous.admissionRefusals = (previous.admissionRefusals ?? 0) + 1;
			previous.admissionRetryAt = admissionRetryAt(previous.admissionRefusals);
			host.save(host.path(item), previous);
			observeSkip(item, missing, previous.admissionRetryAt);
			return false;
		}
	}
	return true;
}
