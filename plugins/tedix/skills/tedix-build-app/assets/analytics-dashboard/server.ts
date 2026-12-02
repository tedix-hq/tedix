export class App {
	ctx: unknown;
	env: { CONFIG?: { settings?: Record<string, unknown> } };
	constructor(
		ctx: unknown,
		env: { CONFIG?: { settings?: Record<string, unknown> } },
	) {
		this.ctx = ctx;
		this.env = env;
	}

	ping() {
		return { ok: true };
	}
}
