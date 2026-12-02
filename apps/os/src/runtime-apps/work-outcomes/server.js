export class App {
	constructor(_ctx, env) {
		this.env = env;
	}

	async summary() {
		return this.env.TEDIX.workRead(this.env.CONFIG.settings.slot, {
			view: "attemptOutcomes",
		});
	}
}
