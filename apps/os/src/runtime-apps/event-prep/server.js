const maxRules = 20;
const dayPattern = /^\d{4}-\d{2}-\d{2}$/;

function calendarDay(value) {
	if (
		typeof value !== "string" ||
		!dayPattern.test(value) ||
		value.startsWith("0000")
	)
		return false;
	const date = new Date(value + "T00:00:00Z");
	return (
		Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
	);
}

function daysBefore(day, offset) {
	const date = new Date(day + "T00:00:00Z");
	date.setUTCDate(date.getUTCDate() - offset);
	const result = date.toISOString().split("T")[0];
	if (!calendarDay(result))
		throw new Error("The offset falls outside the calendar");
	return result;
}

export class App {
	constructor(ctx, env) {
		this.storage = ctx.storage.kv;
		this.env = env;
	}

	#canEdit() {
		const { principal, actorUserId, role, preview } = this.env.CALLER;
		return (
			!preview &&
			principal.kind === "user" &&
			principal.id === actorUserId &&
			["owner", "build"].includes(role)
		);
	}

	#read(args) {
		return this.env.TEDIX.workRead(this.env.CONFIG.settings.projectSlot, {
			view: "prepTasks",
			...args,
		});
	}

	#state(projectId) {
		return (
			this.storage.get("event:" + projectId) ?? {
				revision: 0,
				day: "",
				rules: {},
			}
		);
	}

	async read({ offset = 0 } = {}) {
		const page = await this.#read({ offset });
		const { day, rules } = this.#state(page.project.id);
		return {
			...page,
			day,
			canEdit: this.#canEdit(),
			rows: page.rows.map((task) => ({
				...task,
				daysBefore:
					rules[task.id]?.lastDay === task.dueDate
						? rules[task.id].daysBefore
						: null,
			})),
		};
	}

	async #plan({ day, edits = [] }) {
		if (!calendarDay(day) || !Array.isArray(edits) || edits.length > maxRules)
			throw new Error("Enter a valid event date and up to 20 task rules");
		const byId = new Map();
		for (const { id, daysBefore: offset } of edits) {
			if (
				typeof id !== "string" ||
				byId.has(id) ||
				(offset !== null &&
					(!Number.isInteger(offset) || offset < 0 || offset > 3650))
			)
				throw new Error("Use whole numbers from 0 to 3650 for days before");
			byId.set(id, offset);
		}

		const { project } = await this.#read({ limit: 1 });
		const key = "event:" + project.id;
		const state = this.#state(project.id);
		if (state.busyUntil > Date.now())
			throw new Error("Dates are being saved. Try again shortly.");
		const ids = [...new Set([...Object.keys(state.rules), ...byId.keys()])];
		const tasks = new Map();
		for (let index = 0; index < ids.length; index += maxRules) {
			const page = await this.#read({
				projectId: project.id,
				ids: ids.slice(index, index + maxRules),
			});
			for (const task of page.rows) tasks.set(task.id, task);
		}

		const kept = [];
		const linked = [];
		for (const id of ids) {
			const task = tasks.get(id);
			const oldRule = state.rules[id];
			if (byId.has(id) && byId.get(id) !== null && !task)
				throw new Error(
					"A selected task is unavailable. Reload the task list.",
				);
			if (!task) continue;
			const offset = byId.has(id)
				? byId.get(id)
				: oldRule.lastDay === task.dueDate
					? oldRule.daysBefore
					: null;
			if (offset === null) {
				kept.push({ id, title: task.title, day: task.dueDate });
				continue;
			}
			linked.push({
				...task,
				daysBefore: offset,
				nextDay: daysBefore(day, offset),
			});
		}
		if (linked.length > maxRules)
			throw new Error("An event can have up to 20 linked tasks");

		const changes = [...linked.filter((task) => task.dueDate !== task.nextDay)];
		const reviewToken = JSON.stringify([
			project.id,
			state.revision,
			day,
			linked.map(({ id, version, daysBefore, nextDay }) => [
				id,
				version,
				daysBefore,
				nextDay,
			]),
			kept.map(({ id, day }) => [id, day]),
		]);
		return {
			key,
			projectId: project.id,
			state,
			day,
			changes,
			linked,
			kept,
			reviewToken,
		};
	}

	async previewDates(input) {
		const { state, day, changes, kept, reviewToken } = await this.#plan(input);
		return { fromDay: state.day, day, changes, kept, reviewToken };
	}

	async applyDates(input) {
		if (!this.#canEdit())
			throw new Error("Event prep changes require organizer access");
		const { key, projectId, state, day, changes, linked, reviewToken } =
			await this.#plan(input);
		if (
			reviewToken !== input.reviewToken ||
			(this.storage.get(key)?.revision ?? 0) !== state.revision
		)
			return { status: "changed" };

		if (!changes.length) {
			this.storage.put(key, {
				revision: state.revision + 1,
				day,
				rules: this.#rules(linked),
			});
			return { status: "saved" };
		}
		const rules = { ...state.rules };
		const revision = state.revision + 1;
		const busyUntil = Date.now() + 120_000;
		this.storage.put(key, { ...state, revision, busyUntil });
		let moved = 0;
		try {
			for (const task of changes) {
				if (
					Date.now() >= busyUntil ||
					this.storage.get(key)?.revision !== revision
				)
					return { status: "changed" };
				const result = await this.env.TEDIX.workSetDueDate(
					this.env.CONFIG.settings.projectSlot,
					{
						projectId,
						id: task.id,
						expectedWorkItemVersion: task.version,
						dueDate: task.nextDay,
					},
				);
				if (this.storage.get(key)?.revision !== revision)
					return { status: "changed" };
				if (result.dueDate !== task.nextDay)
					throw new Error("Work returned a different due date");
				rules[task.id] = { daysBefore: task.daysBefore, lastDay: task.nextDay };
				this.storage.put(key, { ...state, revision, busyUntil, rules });
				moved++;
			}
		} catch {
			if (this.storage.get(key)?.revision === revision)
				this.storage.put(key, { ...state, revision, rules });
			return { status: "stopped", moved };
		}
		this.storage.put(key, { revision, day, rules: this.#rules(linked) });
		return { status: "saved" };
	}

	#rules(linked) {
		return Object.fromEntries(
			linked.map(({ id, daysBefore, nextDay }) => [
				id,
				{ daysBefore, lastDay: nextDay },
			]),
		);
	}
}
