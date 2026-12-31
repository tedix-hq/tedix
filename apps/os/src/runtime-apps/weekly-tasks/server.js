export class App {
	constructor(_ctx, env) {
		this.env = env;
	}

	dueTasks({ from, through, offset = 0 }) {
		const { slot, projectId } = this.env.CONFIG.settings;
		return this.env.TEDIX.workRead(slot, {
			view: "dueTasks",
			projectId,
			dueDays: { from, through },
			offset,
		});
	}
}
