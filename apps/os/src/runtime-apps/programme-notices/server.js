export class App {
	constructor(ctx, env) {
		this.storage = ctx.storage.kv;
		this.env = env;
	}

	#authorize(send = false) {
		const { principal, actorUserId, role, preview } = this.env.CALLER;
		if (
			principal.kind !== "user" ||
			principal.id !== actorUserId ||
			!["owner", "build"].includes(role) ||
			preview
		)
			throw new Error(
				send ? "Only the organizer can send" : "Organizer access required",
			);
	}

	#notice(input) {
		const { programmeSlot, contactsSlot } = this.env.CONFIG.settings;
		return this.env.TEDIX.outputsNotice(programmeSlot, {
			...input,
			contactsSlot,
		});
	}

	#receiptKey({ programmeRevision }, email) {
		return `notice:${programmeRevision}:${email}`;
	}

	async review() {
		this.#authorize();
		const result = await this.#notice({ action: "review" });
		if (result.status !== "review") return result;
		return {
			...result,
			contacts: result.contacts.map((contact) => ({
				...contact,
				delivery:
					this.storage.get(this.#receiptKey(result.review, contact.email)) ??
					null,
			})),
		};
	}

	async send({ review, emails }) {
		this.#authorize(true);
		if (
			!Array.isArray(emails) ||
			emails.length < 1 ||
			emails.length > 50 ||
			new Set(emails).size !== emails.length ||
			emails.some((email) => typeof email !== "string" || email.length > 254)
		)
			throw new Error("Select between 1 and 50 known people");
		const current = await this.review();
		if (
			current.status !== "review" ||
			!Object.keys(current.review).every(
				(key) => review?.[key] === current.review[key],
			)
		)
			return { status: "changed" };
		const contacts = new Map(
			current.contacts.map((contact) => [contact.email, contact]),
		);
		if (emails.some((email) => !contacts.has(email)))
			throw new Error("Select known people from the review");

		// Read and claim without awaiting. A repeated click or another open tab
		// cannot resend a notice whose delivery may already have started.
		const pending = emails.filter(
			(email) => !this.storage.get(this.#receiptKey(review, email)),
		);
		if (!pending.length) return { status: "already_attempted" };
		for (const email of pending)
			this.storage.put(this.#receiptKey(review, email), "unconfirmed");

		const result = await this.#notice({
			action: "send",
			review,
			emails: pending,
		});
		if (result.status === "changed" || result.status === "disabled") {
			for (const email of pending)
				this.storage.delete(this.#receiptKey(review, email));
			return result;
		}
		for (const { email, status } of result.results)
			this.storage.put(this.#receiptKey(review, email), status);
		return result;
	}
}
