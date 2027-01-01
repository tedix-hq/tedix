const prefix = "quarter:";
const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

function quarterKey(quarter) {
	if (typeof quarter !== "string" || !/^[1-9]\d{3}-Q[1-4]$/.test(quarter))
		throw new Error("Invalid calendar quarter");
	return `${prefix}${quarter}`;
}

export class App {
	constructor(ctx, env) {
		this.kv = ctx.storage.kv;
		this.env = env;
	}

	#authorize(write = false) {
		const { role, preview } = this.env.CALLER;
		if (
			preview ||
			!(write ? ["owner", "build"] : ["owner", "build", "use"]).includes(role)
		)
			throw new Error("Quarter close is unavailable for this caller");
	}

	#goalRead(args) {
		return this.env.TEDIX.goalsRead(this.env.CONFIG.settings.slot, args);
	}

	async recent() {
		this.#authorize();
		await this.#goalRead({ view: "access" });
		// App storage lists [key, value] pairs.
		return Array.from(
			this.kv.list({ prefix, reverse: true, limit: 20 }),
			([, { quarter, name }]) => ({ quarter, name }),
		);
	}

	async read({ quarter } = {}) {
		this.#authorize();
		const key = quarterKey(quarter);
		await this.#goalRead({ view: "access" });
		return this.kv.get(key) ?? null;
	}

	async goals({ quarter, offset = 0 } = {}) {
		this.#authorize();
		quarterKey(quarter);
		return this.#goalRead({ view: "list", quarter, offset });
	}

	async close({ quarter, name, decisions } = {}) {
		this.#authorize(true);
		const key = quarterKey(quarter);
		const now = new Date();
		const currentQuarter = `${now.getUTCFullYear()}-Q${Math.floor(now.getUTCMonth() / 3) + 1}`;
		if (quarter >= currentQuarter) return { error: "stillOpen" };
		const label = typeof name === "string" ? name.trim() : "";
		if (
			!label ||
			label.length > 80 ||
			!Array.isArray(decisions) ||
			decisions.length < 1 ||
			decisions.length > 24 ||
			!decisions.every(
				(row) =>
					row &&
					typeof row.id === "string" &&
					uuid.test(row.id) &&
					typeof row.revision === "string" &&
					uuid.test(row.revision) &&
					typeof row.title === "string" &&
					row.title.length <= 500 &&
					["carryForward", "leaveBehind"].includes(row.decision),
			) ||
			new Set(decisions.map(({ id }) => id)).size !== decisions.length
		)
			return { error: "selectGoals" };

		const { goals } = await this.#goalRead({
			view: "selected",
			quarter,
			ids: decisions.map(({ id }) => id),
		});
		const byId = new Map(goals.map((goal) => [goal.id, goal]));
		const rows = [];
		for (const { id, title, revision, decision } of decisions) {
			const goal = byId.get(id);
			if (goal?.title !== title || goal.revision !== revision)
				return { error: "changed" };
			if (!goal.target || !goal.actual || !goal.result)
				return { error: "selectGoals" };
			rows.push({ ...goal, decision });
		}

		// Do not yield between the existence check and the single durable write.
		if (this.kv.get(key)) return { error: "alreadyClosed" };
		const record = {
			quarter,
			name: label,
			closedAt: now.toISOString(),
			closedBy: this.env.CALLER.principal,
			rows,
		};
		this.kv.put(key, record);
		return { record };
	}
}
