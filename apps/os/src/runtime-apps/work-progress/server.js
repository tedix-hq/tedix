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
				const [summary, data] = await Promise.all([
					settings.areaSummary === true
						? this.env.TEDIX.workRead(slot, {
								view: "areaSummary",
								projectId,
							}).catch(() => undefined)
						: undefined,
					settings.areaSummary === true && settings.areas
						? null
						: this.env.TEDIX.workRead(slot, {
								view: "progress",
								projectId,
								...(settings.epicId && { epicId: settings.epicId }),
							}).catch(() => null),
				]);
				return {
					projectId,
					name:
						name ?? summary?.project.name ?? data?.project.name ?? projectId,
					data,
					...(summary && { summary }),
				};
			}),
		);
	}
}
