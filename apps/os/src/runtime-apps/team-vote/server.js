// Ballots live in SQLite, which the app's Data tab does not list, and no method
// returns who chose what in a vote with hidden names.
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const maxVotes = 200;
const yearMs = 366 * 24 * 60 * 60 * 1000;
const fail = (error) => ({ error });

const text = (value, max) =>
	typeof value === "string" && value.isWellFormed()
		? value.trim().length <= max && value.trim()
		: "";

function questionFields({ question, options, showNames }) {
	const title = text(question, 300);
	const list = Array.isArray(options)
		? options.map((option) => text(option, 120))
		: [];
	if (!title) return fail("question");
	if (
		list.length < 2 ||
		list.length > 6 ||
		list.some((option) => !option) ||
		new Set(list.map((option) => option.toLowerCase())).size !== list.length
	)
		return fail("options");
	if (typeof showNames !== "boolean") return fail("names");
	return { question: title, options: list, showNames };
}

export class App {
	constructor(ctx, env) {
		this.storage = ctx.storage;
		this.caller = env.CALLER;
	}

	/** Who is calling. Only a signed-in person acting as themself has a `userId`. */
	#access() {
		const { principal, actorUserId, role, preview } = this.caller;
		if (preview || !["owner", "build", "use"].includes(role)) return null;
		const person = principal.kind === "user" && principal.id === actorUserId;
		if (!person && !["user", "tedi", "external_agent"].includes(principal.kind))
			return null;
		return {
			userId: person ? actorUserId : null,
			id: principal.id,
			kind: principal.kind,
			admin: Boolean(this.caller.workspaceAdmin),
		};
	}

	#rows(sql, ...params) {
		return this.storage.sql.exec(sql, ...params).toArray();
	}

	#init() {
		this.#rows(`CREATE TABLE IF NOT EXISTS votes (
			id TEXT PRIMARY KEY, status TEXT NOT NULL, closes_at TEXT NOT NULL,
			vote TEXT NOT NULL
		)`);
		// WITHOUT ROWID: rows keep no record of the order people voted in.
		this.#rows(`CREATE TABLE IF NOT EXISTS ballots (
			vote_id TEXT NOT NULL, voter TEXT NOT NULL, choice INTEGER NOT NULL,
			PRIMARY KEY (vote_id, voter)
		) WITHOUT ROWID`);
	}

	#get(id) {
		const [row] = this.#rows(
			"SELECT status, closes_at, vote FROM votes WHERE id = ?",
			id,
		);
		return (
			row && {
				...JSON.parse(row.vote),
				status: row.status,
				closesAt: row.closes_at,
			}
		);
	}

	#put({ status, closesAt, ...vote }) {
		this.#rows(
			"INSERT OR REPLACE INTO votes (id, status, closes_at, vote) VALUES (?, ?, ?, ?)",
			vote.id,
			status,
			closesAt,
			JSON.stringify(vote),
		);
	}

	#ballots(id) {
		return this.#rows(
			"SELECT voter, choice FROM ballots WHERE vote_id = ? ORDER BY voter",
			id,
		);
	}

	#tally(vote, ballots) {
		const counts = vote.options.map(
			(_, index) => ballots.filter(({ choice }) => choice === index).length,
		);
		const names =
			vote.showNames &&
			vote.options.map((_, index) =>
				vote.voters
					.filter(({ id }) =>
						ballots.some((b) => b.voter === id && b.choice === index),
					)
					.map(({ name }) => name),
			);
		return { counts, ...(names && { names }) };
	}

	/** Freezes the numbers. A hidden vote keeps no link from a person to a choice. */
	#close(vote, closedAt) {
		const ballots = this.#ballots(vote.id);
		this.#put({
			...vote,
			status: "closed",
			result: {
				...this.#tally(vote, ballots),
				voted: ballots.length,
				closedAt,
			},
		});
		if (!vote.showNames)
			this.#rows("DELETE FROM ballots WHERE vote_id = ?", vote.id);
	}

	#closeDue() {
		const now = new Date().toISOString();
		for (const { id } of this.#rows(
			"SELECT id FROM votes WHERE status = 'open' AND closes_at <= ?",
			now,
		))
			this.storage.transactionSync(() => {
				const vote = this.#get(id);
				this.#close(vote, vote.closesAt);
			});
	}

	/** Only the person who asked, or a workspace admin, may close a vote early. */
	#mayClose(vote, actor) {
		return (
			Boolean(actor.userId) && (actor.admin || vote.askedBy.id === actor.userId)
		);
	}

	#view(vote, actor) {
		const {
			id,
			question,
			options,
			showNames,
			voters,
			askedBy,
			status,
			closesAt,
			result,
		} = vote;
		const open = status === "open";
		const ballots = open ? this.#ballots(id) : [];
		const own = ballots.find(({ voter }) => voter === actor.userId);
		const eligible = voters.some((voter) => voter.id === actor.userId);
		const voted = open ? ballots.length : result?.voted;
		return {
			id,
			question,
			options,
			showNames,
			voters,
			askedBy: askedBy?.name ?? null,
			status,
			closesAt: closesAt || null,
			...(status !== "draft" && { voted }),
			...(open && {
				canVote: eligible,
				yourChoice: own ? own.choice : null,
				// Closing early with ballots missing could show how one person voted.
				canClose:
					this.#mayClose(vote, actor) && (showNames || voted === voters.length),
				// Running counts of a hidden vote would show each choice as it lands.
				...(showNames && this.#tally(vote, ballots)),
			}),
			...(status === "closed" && result),
		};
	}

	list() {
		const actor = this.#access();
		if (!actor) return fail("denied");
		this.#init();
		this.#closeDue();
		const votes = this.#rows("SELECT id FROM votes ORDER BY rowid DESC").map(
			({ id }) => this.#view(this.#get(id), actor),
		);
		return { person: Boolean(actor.userId), votes };
	}

	/** A draft nobody can vote on until a person picks the voters and starts it. */
	prepare(input = {}) {
		if (!this.#access()) return fail("denied");
		const fields = questionFields(input);
		if (fields.error) return fields;
		this.#init();
		if (this.#rows("SELECT count(*) AS total FROM votes")[0].total >= maxVotes)
			return fail("limit");
		const id = crypto.randomUUID();
		this.#put({ id, ...fields, voters: [], status: "draft", closesAt: "" });
		return { id };
	}

	start(input = {}) {
		const actor = this.#access();
		if (!actor?.userId) return fail("denied");
		const fields = questionFields(input);
		if (fields.error) return fields;
		const { id = crypto.randomUUID(), closesAt, voters } = input;
		if (typeof id !== "string" || !uuid.test(id)) return fail("missing");
		const closes = Date.parse(closesAt);
		if (!(closes > Date.now() && closes < Date.now() + yearMs))
			return fail("closesAt");
		const people = Array.isArray(voters)
			? voters.map((voter) => ({
					id: text(voter?.id, 200),
					name: text(voter?.name, 200),
				}))
			: [];
		if (
			people.length < 1 ||
			people.length > 100 ||
			people.some((person) => !person.id || !person.name) ||
			new Set(people.map((person) => person.id)).size !== people.length
		)
			return fail("voters");
		this.#init();
		return this.storage.transactionSync(() => {
			const existing = this.#get(id);
			if (existing && existing.status !== "draft") return fail("started");
			if (
				!existing &&
				this.#rows("SELECT count(*) AS total FROM votes")[0].total >= maxVotes
			)
				return fail("limit");
			this.#put({
				id,
				...fields,
				voters: people,
				askedBy: {
					id: actor.userId,
					name: people.find((voter) => voter.id === actor.userId)?.name ?? null,
				},
				status: "open",
				closesAt: new Date(closes).toISOString(),
			});
			return { id };
		});
	}

	vote({ id, choice } = {}) {
		const actor = this.#access();
		if (!actor?.userId) return fail("denied");
		this.#init();
		this.#closeDue();
		const vote = this.#get(id);
		if (!vote) return fail("missing");
		if (vote.status !== "open") return fail("closed");
		if (!vote.voters.some((voter) => voter.id === actor.userId))
			return fail("notVoter");
		if (!Number.isInteger(choice) || !vote.options[choice])
			return fail("missing");
		this.#rows(
			"INSERT OR REPLACE INTO ballots (vote_id, voter, choice) VALUES (?, ?, ?)",
			id,
			actor.userId,
			choice,
		);
		return {};
	}

	close({ id } = {}) {
		const actor = this.#access();
		if (!actor) return fail("denied");
		this.#init();
		this.#closeDue();
		return this.storage.transactionSync(() => {
			const vote = this.#get(id);
			if (!vote) return fail("missing");
			if (vote.status !== "open") return fail("closed");
			if (!this.#mayClose(vote, actor)) return fail("closeDenied");
			if (!this.#view(vote, actor).canClose) return fail("denied");
			this.#close(vote, new Date().toISOString());
			return {};
		});
	}

	discard({ id } = {}) {
		if (!this.#access()?.userId) return fail("denied");
		this.#init();
		this.#rows("DELETE FROM votes WHERE id = ? AND status = 'draft'", id);
		return {};
	}
}
