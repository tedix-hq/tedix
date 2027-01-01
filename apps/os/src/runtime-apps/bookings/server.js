// The app's methods run one at a time and none of them awaits, so a clash check
// and its write cannot be split by another booking.
const day = /^\d{4}-\d\d-\d\d$/;
const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
const dayMs = 86_400_000;
const maxThings = 100;
const maxBookings = 5000;
const maxWeeks = 26;
const fail = (error, more) => ({ error, ...more });

const text = (value, max) =>
	typeof value === "string" && value.isWellFormed()
		? value.trim().length <= max && value.trim()
		: "";

function dayTime(value) {
	if (typeof value !== "string" || !day.test(value)) return NaN;
	const time = Date.parse(value);
	return Number.isFinite(time) && new Date(time).toISOString().startsWith(value)
		? time
		: NaN;
}

const isoDay = (time) => new Date(time).toISOString().slice(0, 10);

export class App {
	constructor(ctx, env) {
		this.storage = ctx.storage;
		this.caller = env.CALLER;
	}

	/** Who is calling. A booking always belongs to a signed-in person. */
	#access() {
		const { principal, actorUserId, role, preview, workspaceAdmin } =
			this.caller;
		if (preview || !["owner", "build", "use"].includes(role)) return null;
		if (!["user", "tedi", "external_agent"].includes(principal.kind))
			return null;
		return {
			userId: actorUserId ?? null,
			// The workspace's admins manage Bookings; being able to build isn't enough.
			manager: Boolean(actorUserId && workspaceAdmin),
			// What can be booked is set up by a person acting as themself.
			person: principal.kind === "user" && principal.id === actorUserId,
		};
	}

	#maySetUp() {
		const actor = this.#access();
		return Boolean(actor?.manager && actor.person);
	}

	#rows(sql, ...params) {
		return this.storage.sql.exec(sql, ...params).toArray();
	}

	#init() {
		this.#rows(`CREATE TABLE IF NOT EXISTS things (
			id TEXT PRIMARY KEY, name TEXT NOT NULL, people TEXT NOT NULL
		)`);
		this.#rows(`CREATE TABLE IF NOT EXISTS bookings (
			id TEXT PRIMARY KEY, thing TEXT NOT NULL, day TEXT NOT NULL,
			start TEXT NOT NULL, finish TEXT NOT NULL, person TEXT NOT NULL,
			note TEXT NOT NULL, series TEXT
		)`);
		this.#rows(
			"CREATE INDEX IF NOT EXISTS bookings_day ON bookings (thing, day)",
		);
	}

	#things() {
		return this.#rows(
			"SELECT id, name, people FROM things ORDER BY name COLLATE NOCASE, id",
		).map((thing) => ({ ...thing, people: JSON.parse(thing.people) }));
	}

	/** An empty list means everyone who can open the app. */
	#mayBook(thing, actor) {
		return Boolean(
			actor.userId &&
			(actor.manager ||
				!thing.people.length ||
				thing.people.some((person) => person.id === actor.userId)),
		);
	}

	#view(row, actor, things) {
		const name = things
			.flatMap((thing) => thing.people)
			.find((person) => person.id === row.person)?.name;
		return {
			id: row.id,
			thingId: row.thing,
			day: row.day,
			start: row.start,
			end: row.finish,
			personId: row.person,
			...(name && { personName: name }),
			note: row.note,
			repeats: Boolean(row.series),
			mine: row.person === actor.userId,
			canCancel:
				Boolean(actor.userId) && (actor.manager || row.person === actor.userId),
		};
	}

	list({ from = isoDay(Date.now()), days = 7 } = {}) {
		const actor = this.#access();
		if (!actor) return fail("denied");
		const first = dayTime(from);
		if (!Number.isFinite(first) || !Number.isInteger(days) || days < 1)
			return fail("day");
		const last = isoDay(first + (Math.min(days, 31) - 1) * dayMs);
		this.#init();
		const things = this.#things();
		return {
			manager: actor.manager,
			person: Boolean(actor.userId),
			things: things.map((thing) => ({
				id: thing.id,
				name: thing.name,
				canBook: this.#mayBook(thing, actor),
				...(actor.manager && { people: thing.people }),
			})),
			bookings: this.#rows(
				"SELECT * FROM bookings WHERE day >= ? AND day <= ? ORDER BY day, start, thing",
				from,
				last,
			).map((row) => this.#view(row, actor, things)),
		};
	}

	saveThing({ id, name, people = [] } = {}) {
		if (!this.#maySetUp()) return fail("notManager");
		const title = text(name, 80);
		if (!title) return fail("name");
		const allowed = Array.isArray(people)
			? people.map((person) => ({
					id: text(person?.id, 200),
					name: text(person?.name, 200),
				}))
			: null;
		if (
			!allowed ||
			allowed.length > 200 ||
			allowed.some((person) => !person.id || !person.name)
		)
			return fail("people");
		this.#init();
		const things = this.#things();
		if (id !== undefined && !things.some((thing) => thing.id === id))
			return fail("missing");
		if (id === undefined && things.length >= maxThings) return fail("limit");
		if (
			things.some(
				(thing) =>
					thing.id !== id && thing.name.toLowerCase() === title.toLowerCase(),
			)
		)
			return fail("duplicate");
		const saved = id ?? crypto.randomUUID();
		this.#rows(
			"INSERT OR REPLACE INTO things (id, name, people) VALUES (?, ?, ?)",
			saved,
			title,
			JSON.stringify(allowed),
		);
		return { id: saved };
	}

	/** Takes the thing off the list together with its bookings. */
	removeThing({ id } = {}) {
		if (!this.#maySetUp()) return fail("notManager");
		this.#init();
		this.storage.transactionSync(() => {
			this.#rows("DELETE FROM bookings WHERE thing = ?", id);
			this.#rows("DELETE FROM things WHERE id = ?", id);
		});
		return {};
	}

	/** Books every week asked for, or none and names the ones already taken. */
	book({ thingId, day: date, start, end, weeks = 1, note = "" } = {}) {
		const actor = this.#access();
		if (!actor?.userId) return fail("denied");
		const first = dayTime(date);
		// A day of slack: the person's date can be behind the server's.
		if (!Number.isFinite(first) || first < Date.now() - 2 * dayMs)
			return fail("day");
		if (!clock.test(start) || !clock.test(end) || end <= start)
			return fail("time");
		if (!Number.isInteger(weeks) || weeks < 1 || weeks > maxWeeks)
			return fail("weeks");
		if (typeof note !== "string" || note.trim().length > 120)
			return fail("note");
		this.#init();
		return this.storage.transactionSync(() => {
			const things = this.#things();
			const thing = things.find((item) => item.id === thingId);
			if (!thing) return fail("missing");
			if (!this.#mayBook(thing, actor)) return fail("notAllowed");
			const dates = Array.from({ length: weeks }, (_, week) =>
				isoDay(first + week * 7 * dayMs),
			);
			const taken = dates.flatMap((each) =>
				this.#rows(
					"SELECT * FROM bookings WHERE thing = ? AND day = ? AND start < ? AND finish > ? ORDER BY start",
					thing.id,
					each,
					end,
					start,
				).map((row) => this.#view(row, actor, things)),
			);
			if (taken.length) return fail("taken", { taken });
			this.#rows(
				"DELETE FROM bookings WHERE day < ?",
				isoDay(Date.now() - 366 * dayMs),
			);
			if (
				this.#rows("SELECT count(*) AS total FROM bookings")[0].total + weeks >
				maxBookings
			)
				return fail("limit");
			const series = weeks > 1 ? crypto.randomUUID() : null;
			const ids = dates.map((each) => {
				const id = crypto.randomUUID();
				this.#rows(
					"INSERT INTO bookings (id, thing, day, start, finish, person, note, series) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
					id,
					thing.id,
					each,
					start,
					end,
					actor.userId,
					note.trim(),
					series,
				);
				return id;
			});
			return { ids, days: dates };
		});
	}

	/** One booking, or with `following` it and the later weeks of its series. */
	cancel({ id, following = false } = {}) {
		const actor = this.#access();
		if (!actor?.userId) return fail("denied");
		this.#init();
		return this.storage.transactionSync(() => {
			const [row] = this.#rows("SELECT * FROM bookings WHERE id = ?", id);
			if (!row) return fail("missing");
			if (!actor.manager && row.person !== actor.userId)
				return fail("notYours");
			if (following === true && row.series)
				this.#rows(
					"DELETE FROM bookings WHERE series = ? AND day >= ?",
					row.series,
					row.day,
				);
			else this.#rows("DELETE FROM bookings WHERE id = ?", id);
			return {};
		});
	}
}
