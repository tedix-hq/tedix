import { snapshotFingerprint } from "./plan";
import {
	owned,
	removalConfirmed,
	requireAdapter,
	sameInterval,
	type Action,
	type CalendarAdapter,
	type CalendarEvent,
	type Configuration,
	type Mutation,
	type Plan,
	type Receipt,
} from "./types";

export interface ApplyStore {
	guard(): Promise<void>;
	previous(): Promise<Mutation[]>;
	record(mutation: Mutation): Promise<void>;
	mirror(action: Action, event: CalendarEvent | null): Promise<void>;
}

/** Every action has a durable intent before the provider call, then independent readback. */
export async function applyPlan(
	config: Configuration,
	plan: Plan,
	adapters: Map<string, CalendarAdapter>,
	store: ApplyStore,
): Promise<Receipt> {
	if (
		plan.purpose !== "reconcile" ||
		config.mode !== "active" ||
		config.revision !== plan.configurationRevision ||
		plan.configurationId !== config.id
	)
		throw new Error("Calendar activation or preview revision changed");
	if (!plan.complete || plan.conflicts.length)
		throw new Error("Preview has incomplete reads or unresolved conflicts");
	if (Date.now() - Date.parse(plan.createdAt) > 15 * 60_000)
		throw new Error("Calendar preview expired; create a new preview");
	const routes = new Map(config.calendars.map((r) => [r.key, r]));
	const previous = new Map(
		(await store.previous()).map((m) => [m.actionId, m]),
	);
	await store.guard();
	for (const route of config.calendars) {
		const adapter = requireAdapter(adapters, route.key);
		const snapshot = await adapter.snapshot(route, plan.window);
		if (
			!snapshot.complete ||
			(await snapshotFingerprint(snapshot, plan.window)) !==
				plan.snapshotFingerprints[route.key]
		)
			throw new Error("Calendar source or destination changed since preview");
	}
	const mutations: Mutation[] = [];
	for (const action of plan.actions) {
		const route = routes.get(action.destinationKey);
		const sourceRoute = routes.get(action.sourceRouteKey);
		if (!route || !sourceRoute || !config.actions.includes(action.kind))
			throw new Error("Action is outside the activated calendar policy");
		const adapter = requireAdapter(adapters, route.key);
		if (action.kind !== "create" && !adapter.conditionalWrites)
			throw new Error("Conditional destination writes are not verified");
		const prior = previous.get(action.id);
		if (prior?.state === "confirmed") {
			mutations.push(prior);
			continue;
		}
		let mutation: Mutation = {
			actionId: action.id,
			state: "intent",
			eventId: action.destinationEventId,
			revision: null,
			error: null,
		};
		const confirm = async (event: CalendarEvent | null) => {
			if (
				action.kind !== "delete" &&
				(!event ||
					!owned(event, action.ownership) ||
					!action.after ||
					!sameInterval(event.interval, action.after))
			)
				throw new Error(
					"Provider blocker readback differs from the private owned intent",
				);
			if (action.kind === "delete" && !removalConfirmed(adapter, event, action))
				throw new Error("Provider deletion was not confirmed");
			mutation = {
				...mutation,
				state: "confirmed",
				removalMode:
					action.kind === "delete"
						? (adapter.removalMode ?? "delete")
						: undefined,
				compensationEligible:
					action.kind !== "delete" && adapter.conditionalWrites,
				eventId: event?.id ?? action.destinationEventId,
				revision: event?.revision ?? null,
				error: null,
			};
			await store.guard();
			await store.mirror(action, event);
			await store.record(mutation);
		};
		const recover = async () => {
			if (action.kind === "create") {
				const found = await adapter.findOwned(
					route,
					action.ownership,
					plan.window,
				);
				if (found.length !== 1)
					throw new Error(
						"Uncertain create requires unique owned provider readback; no blind retry",
					);
				await confirm(found[0]!);
			} else {
				const current = await adapter.get(route, action.destinationEventId);
				await confirm(current);
			}
		};
		if (prior?.state === "uncertain" || prior?.state === "intent") {
			mutation = prior;
			try {
				await recover();
			} catch {
				mutation = {
					...prior,
					state: "uncertain",
					error:
						"Previous provider call remains uncertain; readback required before retry",
				};
				await store.record(mutation);
			}
			mutations.push(mutation);
			continue;
		}
		const sourceAdapter = requireAdapter(adapters, sourceRoute.key);
		try {
			await store.guard();
			const source = await sourceAdapter.get(sourceRoute, action.sourceEventId);
			if (
				(action.sourceRevision === null
					? source !== null
					: !source || source.revision !== action.sourceRevision) ||
				(action.kind !== "delete" &&
					(!source ||
						!source.busy ||
						source.cancelled ||
						!action.after ||
						!sameInterval(source.interval, action.after)))
			)
				throw new Error("Source occurrence changed before apply");
			if (action.kind === "delete" && source?.busy && !source.cancelled) {
				if (
					action.deleteReason !== "moved_outside_window" ||
					!action.expectedSourceInterval ||
					!sameInterval(source.interval, action.expectedSourceInterval) ||
					(Date.parse(source.interval.start) < Date.parse(plan.window.end) &&
						Date.parse(source.interval.end) > Date.parse(plan.window.start))
				)
					throw new Error(
						"Original source still blocks time inside the reviewed window",
					);
			}
			const current = await adapter.get(route, action.destinationEventId);
			if (action.kind === "create" && current) {
				if (
					current.ownership === action.ownership &&
					action.after &&
					sameInterval(current.interval, action.after)
				) {
					await confirm(current);
					mutations.push(mutation);
					continue;
				}
				throw new Error("Destination event ID is occupied");
			}
			if (
				action.kind !== "create" &&
				(!current ||
					!owned(current, action.ownership) ||
					current.revision !== action.expectedDestinationRevision ||
					!action.before ||
					!sameInterval(current.interval, action.before))
			)
				throw new Error(
					"Destination ownership or revision changed before apply",
				);
			await store.record(mutation);
			await store.guard();
			// Provider preconditions fence destination revisions. Cross-provider writes cannot be atomic.
			mutation = {
				...mutation,
				state: "uncertain",
				error: "Provider write awaits independent readback",
			};
			if (action.kind === "create") {
				const response = await adapter.create(route, action);
				mutation.eventId = response.id;
			} else if (action.kind === "update") await adapter.update(route, action);
			else await adapter.remove(route, action);
			await confirm(await adapter.get(route, mutation.eventId));
		} catch (error) {
			mutation = {
				...mutation,
				state: mutation.state === "intent" ? "conflict" : "uncertain",
				error: error instanceof Error ? error.message : "Calendar apply failed",
			};
			if (mutation.state === "uncertain") {
				try {
					await recover();
				} catch {
					/* Preserve durable uncertainty; do not resend a create. */
				}
			}
			await store.record(mutation);
		}
		mutations.push(mutation);
	}
	return {
		planId: plan.id,
		outcome: mutations.every((m) => m.state === "confirmed")
			? "confirmed"
			: mutations.some((m) => m.state === "confirmed")
				? "partial"
				: "conflict",
		mutations,
	};
}

/** Recovery performs reads only at the provider: a lost response can never cause a duplicate write. */
export async function recoverPlan(
	config: Configuration,
	plan: Plan,
	adapters: Map<string, CalendarAdapter>,
	store: ApplyStore,
): Promise<Receipt> {
	if (plan.configurationId !== config.id)
		throw new Error("Recovery plan belongs to another configuration");
	const prior = await store.previous();
	const mutations: Mutation[] = [];
	for (const action of plan.actions) {
		const previous = prior.find((m) => m.actionId === action.id);
		if (!previous) continue;
		if (previous.state !== "intent" && previous.state !== "uncertain") {
			mutations.push(previous);
			continue;
		}
		let mutation = { ...previous, state: "uncertain" as Mutation["state"] };
		const route = config.calendars.find((r) => r.key === action.destinationKey);
		const adapter = adapters.get(action.destinationKey);
		if (!route || !adapter)
			throw new Error("Recovery destination is no longer selected");
		try {
			const matches =
				action.kind === "create"
					? await adapter.findOwned(route, action.ownership, plan.window)
					: [await adapter.get(route, previous.eventId)];
			const current = matches[0] ?? null;
			if (
				action.kind === "delete"
					? !removalConfirmed(adapter, current, action)
					: matches.length !== 1 ||
						!current ||
						!owned(current, action.ownership) ||
						!action.after ||
						!sameInterval(current.interval, action.after)
			)
				throw new Error(
					"Provider result remains ambiguous; no write was retried",
				);
			await store.guard();
			await store.mirror(action, current);
			mutation = {
				...mutation,
				state: "confirmed",
				removalMode:
					action.kind === "delete"
						? (adapter.removalMode ?? "delete")
						: undefined,
				compensationEligible:
					plan.purpose === "reconcile" &&
					action.kind !== "delete" &&
					adapter.conditionalWrites,
				eventId: current?.id ?? previous.eventId,
				revision: current?.revision ?? null,
				error: null,
			};
		} catch (error) {
			mutation.error =
				error instanceof Error ? error.message : "Provider recovery failed";
		}
		await store.record(mutation);
		mutations.push(mutation);
	}
	return {
		planId: plan.id,
		outcome:
			mutations.length && mutations.every((m) => m.state === "confirmed")
				? "confirmed"
				: mutations.some((m) => m.state === "confirmed")
					? "partial"
					: "conflict",
		mutations,
	};
}
