import { clockMinutes as clock } from "./duration.js";

const DAY = 86_400_000;
const MINUTES = 1440;
const WORKDAYS = 5;

type Person = { id: string; name: string };
type Team = { lead: string; people: Person[]; projects: string[] };
type Entry = {
	id: string;
	date: string;
} & (
	| { project: null; start: null; end: null }
	| { project: string; start: string; end: string }
);
type Approval = { revision: number; by: string; at: string };
type Reminder = { dates: string[]; at: string };
type Week = {
	version: number;
	revision: number;
	entries: Entry[];
	corrections: (Approval & { before: Entry; after: Entry; reason: string })[];
	approvals: Approval[];
	reminder: Reminder | null;
};
type WeekRow = Person &
	Pick<Week, "revision" | "reminder"> & {
		own: boolean;
		missing: string[];
	} & Partial<Week>;
type ReadWeek =
	| { setup: boolean; ownerId: string }
	| { lead: boolean; projects: string[]; rows: WeekRow[] };
type Caller = {
	actorUserId?: string;
	role: string;
	principal: { kind: string; id: string };
	guest?: unknown;
	preview?: boolean;
};
type Storage = {
	get(key: string): unknown;
	put(key: string, value: Team | Week): unknown;
};
type EntryInput = {
	week: string;
	version: number;
	entryId?: string;
	date?: string;
	project?: string | null;
	start?: string;
	end?: string;
	reason?: string;
	remove?: boolean;
};

function fail(code: string): never {
	throw new Error(code);
}

function text(value: unknown, limit: number) {
	if (typeof value !== "string" || !value.trim() || value.length > limit)
		fail("invalid");
	return value.trim();
}

function day(value: unknown) {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
		fail("invalid");
	const ms = Date.parse(`${value}T00:00:00Z`);
	if (!Number.isFinite(ms) || iso(ms) !== value) fail("invalid");
	return ms;
}

const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const monday = (ms: number) => ms - ((new Date(ms).getUTCDay() + 6) % 7) * DAY;

function weekStart(value: string) {
	const ms = day(value);
	if (monday(ms) !== ms) fail("invalid");
	return ms;
}

function missing(week: string, entries: Entry[]) {
	const recorded = new Set(entries.map(({ date }) => date));
	const start = weekStart(week);
	return Array.from({ length: WORKDAYS }, (_, index) =>
		iso(start + index * DAY),
	).filter((date) => !recorded.has(date));
}

function minutesByDay(entry: Entry): [string, number][] {
	if (entry.project === null) return [];
	const start = clock(entry.start);
	const end = clock(entry.end);
	return end > start
		? [[entry.date, end - start]]
		: [
				[entry.date, MINUTES - start],
				[iso(day(entry.date) + DAY), end],
			];
}

function validateEntries(entries: Entry[]) {
	const off = new Set();
	const worked = new Set();
	for (const { date, project } of entries) {
		if (project === null) {
			if (off.has(date) || worked.has(date)) fail("dayConflict");
			off.add(date);
		} else {
			if (off.has(date)) fail("dayConflict");
			worked.add(date);
		}
	}
}

const emptyWeek = (): Week => ({
	version: 0,
	revision: 0,
	entries: [],
	corrections: [],
	approvals: [],
	reminder: null,
});

const weekKey = (week: string, person: string) => `week:${week}:${person}`;

function readWeek(kv: Storage, week: string, person: string) {
	return (kv.get(weekKey(week, person)) as Week | undefined) ?? emptyWeek();
}

function approved(record: Week) {
	return record.approvals.at(-1)?.revision === record.revision;
}

function totals(kv: Storage, people: Person[], month: string) {
	const start = day(`${month}-01`);
	const end = new Date(start);
	end.setUTCMonth(end.getUTCMonth() + 1);
	const rows = [];
	for (const person of people) {
		const byProject = new Map<string, number>();
		// The previous day can contribute hours after midnight on the first.
		for (
			let week = monday(start - DAY);
			week < end.getTime();
			week += 7 * DAY
		) {
			const record = readWeek(kv, iso(week), person.id);
			if (!approved(record)) continue;
			for (const entry of record.entries) {
				if (entry.project === null) continue;
				for (const [date, minutes] of minutesByDay(entry)) {
					if (!minutes || !date.startsWith(`${month}-`)) continue;
					byProject.set(
						entry.project,
						(byProject.get(entry.project) ?? 0) + minutes,
					);
				}
			}
		}
		for (const [project, minutes] of byProject)
			rows.push({ person: person.name, project, minutes });
	}
	return rows;
}

export class App {
	readonly #kv: Storage;
	readonly #caller: Caller;

	constructor(ctx: { storage: { kv: Storage } }, env: { CALLER: Caller }) {
		this.#kv = ctx.storage.kv;
		this.#caller = env.CALLER;
	}

	// App sessions and their roles are checked by Tedix. Only the authenticated
	// person can submit or approve; a chat or tedi can read with its existing access.
	#identity(write = false) {
		const { actorUserId, role, principal, guest, preview } = this.#caller;
		if (
			!actorUserId ||
			guest ||
			role === "viewer" ||
			(write &&
				(preview || principal.kind !== "user" || principal.id !== actorUserId))
		)
			fail("denied");
		return actorUserId;
	}

	#team(access: "read" | "lead" | "member") {
		const id = this.#identity(access !== "read");
		const team = this.#kv.get("team") as Team | undefined;
		if (!team) fail("notConfigured");
		const lead = id === team.lead;
		const person = team.people.find((member) => member.id === id);
		if (
			(access === "lead" && !lead) ||
			(access === "member" && !person) ||
			(!lead && !person)
		)
			fail("denied");
		return { team, id, lead };
	}

	#put(week: string, id: string, record: Week) {
		if (new TextEncoder().encode(JSON.stringify(record)).length > 65_536)
			fail("limit");
		this.#kv.put(weekKey(week, id), record);
	}

	setup({ people, projects }: { people: Person[]; projects: string[] }) {
		const lead = this.#identity(true);
		if (this.#caller.role !== "owner") fail("denied");
		if (this.#kv.get("team")) fail("stale");
		if (
			!Array.isArray(people) ||
			people.length !== 5 ||
			!Array.isArray(projects) ||
			!projects.length ||
			projects.length > 20
		)
			fail("invalid");
		const roster = people.map(({ id, name }) => ({
			id: text(id, 160),
			name: text(name, 160),
		}));
		const names = projects.map((name) => text(name, 80));
		if (
			roster.some(({ id }) => id === lead) ||
			new Set(roster.map(({ id }) => id)).size !== 5 ||
			new Set(names).size !== names.length
		)
			fail("invalid");
		this.#kv.put("team", { lead, people: roster, projects: names });
	}

	readWeek({ week }: { week: string }): ReadWeek {
		weekStart(week);
		const ownerId = this.#identity();
		if (!this.#kv.get("team"))
			return { setup: this.#caller.role === "owner", ownerId };
		const { team, id, lead } = this.#team("read");
		const people = lead
			? team.people
			: team.people.filter((person) => person.id === id);
		return {
			lead,
			projects: team.projects,
			rows: people.map((person) => {
				const record = readWeek(this.#kv, week, person.id);
				const own = person.id === id;
				return {
					...person,
					own,
					missing: missing(week, record.entries),
					...(own || record.revision
						? record
						: { revision: 0, reminder: record.reminder }),
				};
			}),
		};
	}

	readMonth({ month }: { month: string }) {
		const { team, id, lead } = this.#team("read");
		return totals(
			this.#kv,
			lead ? team.people : team.people.filter((person) => person.id === id),
			month,
		);
	}

	saveEntry({
		week,
		version,
		entryId,
		date,
		project,
		start,
		end,
		reason,
		remove,
	}: EntryInput) {
		const { team, id } = this.#team("member");
		const first = weekStart(week);
		const record = readWeek(this.#kv, week, id);
		if (record.version !== version) fail("stale");
		const previous = record.entries.find((entry) => entry.id === entryId);
		if ((entryId !== undefined && !previous) || (record.revision && !previous))
			fail("invalid");
		let entry: Entry | undefined;
		if (remove === true) {
			if (!previous || record.revision) fail("invalid");
		} else {
			if (typeof date !== "string") fail("invalid");
			const dateMs = day(date);
			if (dateMs < first || dateMs >= first + 7 * DAY) fail("invalid");
			const identity = { id: previous?.id ?? crypto.randomUUID(), date };
			if (project === null)
				entry = { ...identity, project, start: null, end: null };
			else {
				if (
					typeof project !== "string" ||
					!team.projects.includes(project) ||
					typeof start !== "string" ||
					typeof end !== "string" ||
					clock(start) === clock(end)
				)
					fail("invalid");
				entry = { ...identity, project, start, end };
			}
		}
		const entries = record.entries.filter((item) => item !== previous);
		if (entry) entries.push(entry);
		if (entries.length > 70) fail("limit");
		validateEntries(entries);
		if (record.revision) {
			if (!previous || !entry) fail("invalid");
			if (record.corrections.length >= 30) fail("limit");
			if (missing(week, entries).length) fail("missingDays");
			if (JSON.stringify(previous) === JSON.stringify(entry)) fail("unchanged");
			const revision = record.revision + 1;
			record.corrections.push({
				revision,
				before: previous,
				after: entry,
				reason: text(reason, 300),
				by: id,
				at: new Date().toISOString(),
			});
			record.revision = revision;
		}
		record.entries = entries;
		record.version += 1;
		this.#put(week, id, record);
	}

	handIn({ week, version }: { week: string; version: number }) {
		const { id } = this.#team("member");
		weekStart(week);
		const record = readWeek(this.#kv, week, id);
		if (record.version !== version || record.revision) fail("stale");
		if (missing(week, record.entries).length) fail("missingDays");
		this.#put(week, id, { ...record, version: version + 1, revision: 1 });
	}

	approve({
		week,
		personId,
		revision,
	}: {
		week: string;
		personId: string;
		revision: number;
	}) {
		const { team, id } = this.#team("lead");
		weekStart(week);
		if (
			personId === id ||
			!team.people.some((person) => person.id === personId)
		)
			fail("denied");
		const record = readWeek(this.#kv, week, personId);
		if (!revision || revision !== record.revision) fail("stale");
		if (approved(record)) return;
		record.approvals.push({ revision, by: id, at: new Date().toISOString() });
		this.#put(week, personId, record);
	}

	remind({
		week,
		personId,
		dates,
	}: {
		week: string;
		personId: string;
		dates: string[];
	}) {
		const { team } = this.#team("lead");
		weekStart(week);
		if (!team.people.some((person) => person.id === personId)) fail("denied");
		const record = readWeek(this.#kv, week, personId);
		const stillMissing = missing(week, record.entries);
		if (
			!stillMissing.length ||
			JSON.stringify(stillMissing) !== JSON.stringify(dates)
		)
			fail("stale");
		if (JSON.stringify(record.reminder?.dates) === JSON.stringify(stillMissing))
			return;
		record.reminder = { dates: stillMissing, at: new Date().toISOString() };
		this.#put(week, personId, record);
	}
}
