export class App {
	constructor(_ctx, env) {
		this.env = env;
	}

	async progress() {
		const settings = this.env.CONFIG.settings;
		const areas = settings.areas ?? [settings];
		if (!areas.length || areas.length > 25)
			throw new Error("Invalid area selection");

		return Promise.all(
			areas.map(async ({ slot, projectId, name }) => {
				try {
					if (settings.areaSummary === true) {
						const summary = await this.env.TEDIX.workRead(slot, {
							view: "areaSummary",
							projectId,
						});
						return {
							projectId,
							name: name ?? summary.project.name,
							data: null,
							summary,
						};
					}
					const data = await this.env.TEDIX.workRead(slot, {
						view: "progress",
						projectId,
						...(settings.epicId && { epicId: settings.epicId }),
					});
					return { projectId, name: name ?? data.project.name, data };
				} catch {
					return { projectId, name: name ?? projectId, data: null };
				}
			}),
		);
	}
}
