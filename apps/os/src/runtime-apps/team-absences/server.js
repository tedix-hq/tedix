const roles = ["owner", "build", "use"];
const periods = { full: ["am", "pm"], am: ["am"], pm: ["pm"] };
const dayMs = 86_400_000;

function dayTime(day) {
	if (typeof day !== "string" || !/^\d{4}-\d\d-\d\d$/.test(day)) return NaN;
	const time = Date.parse(day);
	return Number.isFinite(time) &&
		new Date(time).toISOString().slice(0, 10) === day
		? time
		: NaN;
}

function requestDetails(input, calendar) {
	if (!input || typeof input !== "object") return null;
	const first = dayTime(input.from);
	const last = dayTime(input.through);
	if (
		!Number.isFinite(first + last) ||
		last < first ||
		last - first >= 31 * dayMs ||
		!Object.hasOwn(periods, input.period) ||
		typeof input.reason !== "string" ||
		input.reason.length > 500 ||
		!input.reason.isWellFormed()
	)
		return null;
	const dates = [];
	for (let time = first; time <= last; time += dayMs) {
		const date = new Date(time);
		const day = date.toISOString().slice(0, 10);
		if (
			calendar.workingDays.includes(date.getUTCDay()) &&
			!calendar.closures.has(day)
		)
			dates.push(day);
	}
	return {
		from: input.from,
		through: input.through,
		period: input.period,
		reason: input.reason.trim(),
		dates,
	};
}

function absentOn(request, day, period) {
	return (
		request.dates.includes(day) && periods[request.period].includes(period)
	);
}

function active(request) {
	return request.status === "pending" || request.status === "approved";
}

function coverage(day, period, requests, teamSize, candidate) {
	const overlaps = requests.filter((request) => absentOn(request, day, period));
	const approved = new Set(
		overlaps.filter((r) => r.status === "approved").map((r) => r.person),
	);
	const ifAllApproved = new Set(overlaps.map((r) => r.person));
	return {
		day,
		period,
		present: teamSize - approved.size,
		ifApproved: teamSize - new Set([...approved, candidate.person]).size,
		ifAllApproved: teamSize - ifAllApproved.size,
		overlaps: overlaps
			.filter((r) => r.id !== candidate.id)
			.map(({ person, status }) => ({ person, status })),
	};
}

export class App {
	constructor(ctx, env) {
		this.storage = ctx.storage;
		this.caller = env.CALLER;
		this.config = env.CONFIG.settings;
	}

	#user() {
		const { actorUserId, principal } = this.caller;
		return ["user", "external_agent"].includes(principal.kind)
			? actorUserId
			: undefined;
	}

	#access() {
		return !this.caller.preview && roles.includes(this.caller.role);
	}

	#calendar() {
		const { roster, workingDays, closures, minimumPresent } = this.config;
		return {
			people: new Map(roster.map(({ id, name }) => [id, name])),
			managers: new Set(
				roster.filter(({ manager }) => manager === true).map(({ id }) => id),
			),
			workingDays,
			closures: new Map(closures.map(({ day, name }) => [day, name])),
			minimumPresent,
		};
	}

	#requests() {
		// The generic Data tab exposes KV values to builders. Keep private history in SQL.
		if (
			!this.storage.sql
				.exec(
					"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'absence_requests'",
				)
				.toArray().length
		)
			return [];
		return this.storage.sql
			.exec("SELECT record FROM absence_requests ORDER BY rowid DESC")
			.toArray()
			.map(({ record }) => JSON.parse(record));
	}

	#plan(calendar, requests) {
		const approved = requests
			.filter((r) => r.status === "approved")
			.flatMap((r) =>
				r.dates.map((day) => ({
					day,
					period: r.period,
					name: calendar.people.get(r.person) ?? r.name,
				})),
			);
		return [
			...approved,
			...Array.from(calendar.closures, ([day, name]) => ({
				day,
				name,
				period: "closed",
			})),
		].sort(
			(a, b) => a.day.localeCompare(b.day) || a.name.localeCompare(b.name),
		);
	}

	teamPlan() {
		if (!this.#access()) return { error: "denied" };
		return { days: this.#plan(this.#calendar(), this.#requests()) };
	}

	read() {
		const person = this.#user();
		const calendar = this.#calendar();
		if (!this.#access() || !calendar.people.has(person))
			return { error: "denied" };
		const requests = this.#requests();
		const manager = calendar.managers.has(person);
		const activeTeam = requests.filter(
			(r) => active(r) && calendar.people.has(r.person),
		);
		return {
			manager,
			mine: requests.filter((r) => r.person === person),
			answered: manager
				? requests.filter((r) => r.status !== "pending" && r.person !== person)
				: [],
			pending: manager
				? requests
						.filter((r) => r.status === "pending")
						.map((r) => ({
							...r,
							coverage: r.dates.flatMap((day) =>
								periods[r.period].map((period) =>
									coverage(day, period, activeTeam, calendar.people.size, r),
								),
							),
						}))
				: [],
			minimumPresent: calendar.minimumPresent,
		};
	}

	save(input) {
		const person = this.#user();
		const calendar = this.#calendar();
		if (!this.#access() || !calendar.people.has(person))
			return { error: "denied" };
		const details = requestDetails(input, calendar);
		if (!details) return { error: "invalidDates" };
		if (!details.dates.length) return { error: "noWorkingDays" };
		return this.storage.transactionSync(() => {
			const requests = this.#requests();
			const existing = requests.find((r) => r.id === input.id);
			if (
				input.id !== undefined &&
				(!existing ||
					existing.person !== person ||
					existing.status !== "pending" ||
					existing.version !== input.version)
			) {
				return { error: "stale" };
			}
			if (
				requests.some(
					(r) =>
						r.person === person &&
						r.id !== input.id &&
						active(r) &&
						details.dates.some((day) =>
							periods[details.period].some((period) =>
								absentOn(r, day, period),
							),
						),
				)
			) {
				return { error: "duplicate" };
			}
			const request = {
				id: existing?.id ?? crypto.randomUUID(),
				person,
				name: calendar.people.get(person),
				status: "pending",
				version: (existing?.version ?? 0) + 1,
				...details,
				history: [
					...(existing?.history ?? []),
					{
						action: existing ? "changed" : "requested",
						by: calendar.people.get(person),
						at: new Date().toISOString(),
						...details,
					},
				],
			};
			this.#write(request);
			return { saved: true };
		});
	}

	withdraw(input) {
		return this.#finish(input, "withdrawn");
	}

	decide(input) {
		if (input?.status !== "approved" && input?.status !== "declined")
			return { error: "denied" };
		return this.#finish(input, input.status);
	}

	#finish(input, status) {
		const person = this.#user();
		const calendar = this.#calendar();
		const deciding = status !== "withdrawn";
		if (
			!input ||
			!this.#access() ||
			!calendar.people.has(person) ||
			(deciding &&
				(this.caller.principal.kind !== "user" ||
					!calendar.managers.has(person)))
		)
			return { error: "denied" };
		return this.storage.transactionSync(() => {
			const requests = this.#requests();
			const request = requests.find((r) => r.id === input.id);
			if (
				!request ||
				(deciding ? request.person === person : request.person !== person)
			)
				return { error: "denied" };
			if (request.status !== "pending" || request.version !== input.version)
				return { error: "stale" };
			if (status === "approved") {
				if (!calendar.people.has(request.person)) return { error: "denied" };
				if (
					!Number.isInteger(calendar.minimumPresent) ||
					calendar.minimumPresent < 1
				)
					return { error: "staffingSettings" };
				const current = requestDetails(request, calendar);
				if (JSON.stringify(current?.dates) !== JSON.stringify(request.dates))
					return { error: "calendarChanged" };
				const activeTeam = requests.filter(
					(r) => active(r) && calendar.people.has(r.person),
				);
				const belowFloor = request.dates.some((day) =>
					periods[request.period].some(
						(period) =>
							coverage(day, period, activeTeam, calendar.people.size, request)
								.ifApproved < calendar.minimumPresent,
					),
				);
				if (belowFloor) return { error: "staffingFloor" };
			}
			this.#write({
				...request,
				status,
				version: request.version + 1,
				history: [
					...request.history,
					{
						action: status,
						by: calendar.people.get(person),
						at: new Date().toISOString(),
					},
				],
			});
			return { saved: true };
		});
	}

	#write(request) {
		this.storage.sql.exec(
			"CREATE TABLE IF NOT EXISTS absence_requests (id TEXT PRIMARY KEY, record TEXT NOT NULL)",
		);
		this.storage.sql.exec(
			"INSERT INTO absence_requests (id, record) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET record = excluded.record",
			request.id,
			JSON.stringify(request),
		);
	}
}
