import type { ApplyStore } from "./apply";
import {
	digest,
	owned,
	removalConfirmed,
	requireAdapter,
	sameInterval,
	type Action,
	type CalendarAdapter,
	type CalendarEvent,
	type CalendarRoute,
	type Configuration,
	type Mirror,
	type Mutation,
	type Plan,
	type Receipt,
	type Snapshot,
} from "./types";

/** Compensation is deliberately conditional and touches only an unchanged, confirmed owned blocker. */
export async function compensateBlocker(
	route: CalendarRoute,
	action: Action,
	confirmed: Mutation,
	adapter: CalendarAdapter,
	guard: () => Promise<void>,
): Promise<CalendarEvent | null> {
	if (
		confirmed.state !== "confirmed" ||
		!confirmed.revision ||
		action.kind === "delete" ||
		!adapter.conditionalWrites
	)
		throw new Error("This mutation cannot be safely compensated");
	const current = await adapter.get(route, confirmed.eventId);
	if (
		!current ||
		!owned(current, action.ownership) ||
		current.revision !== confirmed.revision ||
		!action.after ||
		!sameInterval(current.interval, action.after)
	)
		throw new Error("Owned blocker changed after confirmation");
	await guard();
	const reverse = {
		...action,
		before: current.interval,
		destinationEventId: confirmed.eventId,
		expectedDestinationRevision: confirmed.revision,
	};
	if (action.kind === "create") {
		await adapter.remove(route, reverse);
		const released = await adapter.get(route, confirmed.eventId);
		if (!removalConfirmed(adapter, released, reverse))
			throw new Error("Compensation delete readback failed");
		return released;
	}
	if (!action.before) throw new Error("Compensation lacks prior interval");
	await adapter.update(route, { ...reverse, after: action.before });
	const result = await adapter.get(route, confirmed.eventId);
	if (
		!result ||
		!owned(result, action.ownership) ||
		!sameInterval(result.interval, action.before)
	)
		throw new Error("Compensation update readback failed");
	return result;
}
export async function collectSnapshots(
	config: Configuration,
	adapters: Map<string, CalendarAdapter>,
	mirrors: Mirror[],
): Promise<Snapshot[]> {
	const snapshots: Snapshot[] = [];
	for (const route of config.calendars) {
		const adapter = requireAdapter(adapters, route.key);
		snapshots.push(await adapter.snapshot(route, config.window));
	}
	const covered = mirrors.filter(
		(m) =>
			(Date.parse(m.interval.start) < Date.parse(config.window.end) &&
				Date.parse(m.interval.end) > Date.parse(config.window.start)) ||
			snapshots.some(
				(s) =>
					s.route.key === m.sourceRouteKey &&
					s.events.some((e) => e.id === m.sourceEventId),
			),
	);
	for (const snapshot of snapshots) {
		const route = snapshot.route;
		const adapter = requireAdapter(adapters, route.key);
		for (const mirror of covered.filter(
			(m) => m.sourceRouteKey === route.key,
		)) {
			if (snapshot.events.some((e) => e.id === mirror.sourceEventId)) continue;
			const exact = await adapter.get(route, mirror.sourceEventId);
			if (exact) snapshot.events.push(exact);
			else
				snapshot.events.push({
					id: mirror.sourceEventId,
					sourceIdentity: mirror.sourceEventId,
					revision: "absent",
					interval: mirror.interval,
					busy: false,
					cancelled: true,
					ownership: null,
					privateBlocker: false,
				});
		}
		for (const mirror of covered.filter(
			(m) => m.destinationKey === route.key,
		)) {
			if (snapshot.events.some((e) => e.id === mirror.eventId)) continue;
			const exact = await adapter.get(route, mirror.eventId);
			if (exact) snapshot.events.push(exact);
		}
	}
	return snapshots;
}
export async function previewCompensation(
	config: Configuration,
	original: Plan,
	mutations: Mutation[],
	actionIds: string[],
	adapters: Map<string, CalendarAdapter>,
): Promise<Plan> {
	if (
		original.purpose !== "reconcile" ||
		original.configurationId !== config.id ||
		!actionIds.length ||
		actionIds.length > 20
	)
		throw new Error("Compensation requires a bounded original reconcile plan");
	const actions: Action[] = [];
	for (const id of new Set(actionIds)) {
		const action = original.actions.find((a) => a.id === id);
		const mutation = mutations.find((m) => m.actionId === id);
		if (
			!action ||
			!mutation ||
			mutation.state !== "confirmed" ||
			!mutation.revision ||
			action.kind === "delete"
		)
			throw new Error("Compensation requires a confirmed create or update");
		const route = config.calendars.find((r) => r.key === action.destinationKey);
		const adapter = adapters.get(action.destinationKey);
		if (!route || !adapter?.conditionalWrites)
			throw new Error("Compensation requires verified conditional writes");
		const current = await adapter.get(route, mutation.eventId);
		if (
			!current ||
			!owned(current, action.ownership) ||
			current.revision !== mutation.revision ||
			!action.after ||
			!sameInterval(current.interval, action.after)
		)
			throw new Error(
				"Blocker changed after confirmation; compensation denied",
			);
		actions.push({
			...action,
			id: await digest(
				`${config.id}:${config.revision}:undo:${id}:${mutation.revision}`,
			),
			kind: action.kind === "create" ? "delete" : "update",
			destinationEventId: mutation.eventId,
			expectedDestinationRevision: mutation.revision,
			before: current.interval,
			after: action.kind === "create" ? null : action.before,
			compensatesActionId: id,
		});
	}
	return {
		id: crypto.randomUUID(),
		configurationId: config.id,
		configurationRevision: config.revision,
		purpose: "compensate",
		originalPlanId: original.id,
		window: original.window,
		complete: true,
		createdAt: new Date().toISOString(),
		actions,
		conflicts: [],
		snapshotFingerprints: {},
	};
}
export async function applyCompensation(
	config: Configuration,
	plan: Plan,
	adapters: Map<string, CalendarAdapter>,
	store: ApplyStore,
): Promise<Receipt> {
	if (
		plan.purpose !== "compensate" ||
		!plan.originalPlanId ||
		config.mode !== "active" ||
		config.id !== plan.configurationId ||
		config.revision !== plan.configurationRevision ||
		plan.actions.length > 20 ||
		Date.now() - Date.parse(plan.createdAt) > 15 * 60_000
	)
		throw new Error("Compensation preview expired or activation changed");
	const previous = await store.previous();
	const mutations: Mutation[] = [];
	for (const action of plan.actions) {
		const prior = previous.find((m) => m.actionId === action.id);
		if (prior?.state === "confirmed") {
			mutations.push(prior);
			continue;
		}
		const route = config.calendars.find((r) => r.key === action.destinationKey);
		const adapter = adapters.get(action.destinationKey);
		if (
			!route ||
			!adapter?.conditionalWrites ||
			!config.actions.includes(action.kind) ||
			!action.compensatesActionId
		)
			throw new Error("Compensation is outside the activated policy");
		let mutation: Mutation = {
			actionId: action.id,
			state: "intent",
			eventId: action.destinationEventId,
			revision: null,
			error: null,
		};
		const confirm = async () => {
			const current = await adapter.get(route, action.destinationEventId);
			if (
				action.kind === "delete"
					? !removalConfirmed(adapter, current, action)
					: !current ||
						!owned(current, action.ownership) ||
						!action.after ||
						!sameInterval(current.interval, action.after)
			)
				throw new Error("Compensation provider readback failed");
			await store.guard();
			await store.mirror(action, current);
			mutation = {
				...mutation,
				state: "confirmed",
				removalMode:
					action.kind === "delete"
						? (adapter.removalMode ?? "delete")
						: undefined,
				revision: current?.revision ?? null,
				error: null,
			};
			await store.record(mutation);
		};
		try {
			if (prior?.state === "intent" || prior?.state === "uncertain") {
				mutation = { ...prior, state: "uncertain" };
				await confirm();
			} else {
				const current = await adapter.get(route, action.destinationEventId);
				if (
					!current ||
					!owned(current, action.ownership) ||
					current.revision !== action.expectedDestinationRevision ||
					!action.before ||
					!sameInterval(current.interval, action.before)
				)
					throw new Error("Compensation destination changed since preview");
				await store.guard();
				await store.record(mutation);
				await store.guard();
				mutation = { ...mutation, state: "uncertain" };
				if (action.kind === "delete") await adapter.remove(route, action);
				else await adapter.update(route, action);
				await confirm();
			}
		} catch (error) {
			mutation = {
				...mutation,
				state: mutation.state === "intent" ? "conflict" : "uncertain",
				error: error instanceof Error ? error.message : "Compensation failed",
			};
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
