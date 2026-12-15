import { normalize } from "./board-fields";
import { array, externalId, paged, pageText, READ } from "./board-reads";

export async function exportBoard({
	config,
	notion,
	work,
	step,
	snapshot,
	linked,
	projectPageIds,
	journal,
}) {
	const { checkpoint, effect, save } = journal;
	// New OS work opts into the board through its parent project, never through a name heuristic.
	for (const project of [
		...new Map(
			[...snapshot.projects, ...linked.values()].map((p) => [p.id, p]),
		).values(),
	].filter(
		(p) =>
			[...linked.values()].some((linkedProject) => linkedProject.id === p.id) ||
			config.exportProjectIds.includes(p.id) ||
			p.metadata?.planningBoards?.includes(config.boardKey),
	)) {
		if (
			projectPageIds &&
			![...linked.values()].some((p) => p.id === project.id)
		)
			continue;
		let entry = [...linked].find(([, p]) => p.id === project.id);
		if (
			!entry &&
			(snapshot.links.some(
				(source) =>
					source.projectId === project.id &&
					source.metadata?.role === "project",
			) ||
				Object.values(config.projectLinks).includes(project.id) ||
				journal.state[`export-project:${project.id}`] ||
				journal.state[`effect:export-project:${project.id}`])
		) {
			journal.report.decisions.push({
				projectId: project.id,
				reason:
					"Known Notion counterpart is unavailable or unnamed; no replacement created.",
			});
			continue;
		}
		if (!entry) {
			try {
				const page = await checkpoint(
					`export-project-${project.id}`,
					async () => {
						const key = `export-project:${project.id}`;
						if (journal.state[key]) return journal.state[key];
						const created = await effect(
							key,
							() =>
								notion.notion_create_pages({
									parent: {
										data_source_id: config.projectsSource.replace(
											"collection://",
											"",
										),
									},
									allow_async: false,
									pages: [
										{
											properties: {
												[config.projectFields.name]: project.name,
												[config.projectFields.status]:
													config.exportProjectStatus,
												...(project.targetDate
													? {
															[config.projectFields.due]: project.targetDate,
														}
													: {}),
											},
											content: `[Open Work project](${config.osBaseUrl}/work/projects/${project.id})\nTedix external reference: ${project.id}`,
										},
									],
								}),
							async (result) => {
								const made = result.pages?.[0];
								if (!made) return null;
								return pageText(
									await notion.notion_fetch({ id: made.url || made.id }),
								).includes(project.id)
									? made.url || made.id
									: null;
							},
						);
						const made = created.pages[0],
							id = externalId(made.url || made.id);
						await effect(
							`export-project-link:${project.id}`,
							() =>
								work.attach_work_item_source({
									projectId: project.id,
									provider: config.provider,
									externalId: id,
									externalUrl: made.url,
									title: project.name,
									kind: "page",
									metadata: { boardKey: config.boardKey, role: "project" },
								}),
							async (r) => r.source?.id,
						);
						journal.state[key] = { id, url: made.url };
						await save();
						journal.report.created.push({
							kind: "notion-project",
							id: project.id,
							page: made.url,
						});
						return journal.state[key];
					},
				);
				entry = [page.id, project];
				linked.set(page.id, project);
				snapshot.remote.push({
					url: page.url,
					[config.projectFields.name]: project.name,
					[config.projectFields.status]: config.exportProjectStatus,
				});
			} catch (error) {
				journal.report.decisions.push({
					projectId: project.id,
					reason: String(error).slice(0, 700),
				});
				continue;
			}
		}
		const items = await step.do(`export-items-${project.id}`, READ, () =>
			paged(
				config,
				(args) => work.list_work_items(args),
				{ projectId: project.id },
				"export items",
			),
		);
		const parent = snapshot.remote.find(
			(remote) => externalId(remote.url) === entry[0],
		);
		const relatedTaskIds = new Set(
			array(parent?.[config.projectFields.tasks]).map(externalId),
		);
		const remoteTitles = new Set(
			snapshot.tasks
				.filter(
					(task) =>
						relatedTaskIds.has(externalId(task.url)) ||
						array(task[config.taskFields.project]).some(
							(url) => externalId(url) === entry[0],
						),
				)
				.map((task) => normalize(task[config.taskFields.name])),
		);
		for (const item of items.filter(
			(w) =>
				w.createdAt >= config.exportSince &&
				!remoteTitles.has(normalize(w.title)) &&
				!String(w.sourceIntentId || "").startsWith(
					`${config.boardKey}:task:`,
				) &&
				!snapshot.links.some(
					(s) =>
						s.workItemId === w.id && s.metadata?.boardKey === config.boardKey,
				),
		)) {
			try {
				await checkpoint(`export-${item.id}`, async () => {
					const stateKey = `export:${item.id}`;
					if (journal.state[stateKey]) return journal.state[stateKey];
					const parent = snapshot.remote.find(
						(r) => externalId(r.url) === entry[0],
					);
					const created = await effect(
						stateKey,
						() =>
							notion.notion_create_pages({
								parent: {
									data_source_id: config.tasksSource.replace(
										"collection://",
										"",
									),
								},
								allow_async: false,
								pages: [
									{
										properties: {
											[config.taskFields.name]: item.title,
											[config.taskFields.status]: config.exportTaskStatus,
											[config.taskFields.project]: [parent.url],
											...(item.dueDate
												? { [config.taskFields.due]: item.dueDate }
												: {}),
										},
										content: `[Open Work item](${config.osBaseUrl}/work/items/${item.id})\nTedix external reference: ${item.id}`,
									},
								],
							}),
						async (r) => {
							const p = r.pages?.[0];
							if (!p?.url && !p?.id) return null;
							const page = await notion.notion_fetch({ id: p.url || p.id });
							return pageText(page).includes(item.id)
								? page.url || p.url
								: null;
						},
					);
					const page = created.pages[0];
					await effect(
						`export-link:${item.id}`,
						() =>
							work.attach_work_item_source({
								projectId: project.id,
								workItemId: item.id,
								provider: config.provider,
								externalId: externalId(page.url || page.id),
								externalUrl: page.url,
								kind: "page",
								metadata: { boardKey: config.boardKey, role: "task" },
							}),
						async (r) => r.source?.id,
					);
					journal.state[stateKey] = { page: page.url };
					await save();
					journal.report.created.push({
						kind: "notion-task",
						id: item.id,
						page: page.url,
					});
					return journal.state[stateKey];
				});
			} catch (error) {
				journal.report.decisions.push({
					workItemId: item.id,
					reason: String(error).slice(0, 700),
				});
			}
		}
	}
}
