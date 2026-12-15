import { equal, normalize, reconcileFields } from "./board-fields";
import { array, checked, externalId, pageText } from "./board-reads";
import { managedBlock } from "./managed-content";

export async function importTasks({
	config,
	notion,
	work,
	snapshot,
	remote,
	project,
	id,
	items,
	journal,
	conflict,
	resolveConflict,
}) {
	const { checkpoint, effect, save } = journal;
	for (const task of snapshot.tasks.filter(
		(t) =>
			array(t[config.taskFields.project]).some(
				(url) => externalId(url) === id,
			) ||
			array(remote[config.projectFields.tasks]).some(
				(url) => externalId(url) === externalId(t.url),
			),
	)) {
		const taskId = externalId(task.url),
			title = task[config.taskFields.name];
		if (!title) {
			journal.report.decisions.push({ page: task.url, reason: "Unnamed task" });
			continue;
		}
		try {
			await checkpoint(`task-${taskId}`, async () => {
				const links = snapshot.links.filter(
					(s) => s.workItemId && s.externalId.replaceAll("-", "") === taskId,
				);
				const identities = items.filter(
					(w) =>
						links.some((s) => s.workItemId === w.id) ||
						w.sourceIntentId === `${config.boardKey}:task:${taskId}`,
				);
				const matches =
					links.length || identities.length
						? identities
						: items.filter((w) => normalize(w.title) === normalize(title));
				if (matches.length > 1)
					throw new Error(`Ambiguous task ${task.url}; no duplicate created`);
				let item = matches[0];
				if (!item && links.length)
					throw new Error(
						"Task is already linked in another project; reconcile its parent before creating work",
					);
				if (!item) {
					const made = await effect(
						`task-create:${taskId}`,
						() =>
							work.create_org_work_item({
								title,
								projectId: project.id,
								sourceIntentId: `${config.boardKey}:task:${taskId}`,
								workKind: "other",
								...(task[config.taskFields.due]
									? { dueDate: task[config.taskFields.due] }
									: {}),
								description: `Planning source: ${task.url}\nHuman planning status: ${task[config.taskFields.status] || "Unspecified"}. Execution requires normal Work admission.`,
								metadata: { planningBoard: config.boardKey },
							}),
						async (r) => (r.workItem || r).id,
					);
					item = made.workItem || made;
					journal.report.created.push({
						kind: "task",
						id: item.id,
						page: task.url,
					});
				}
				const remoteFields = {
					title,
					dueDate: task[config.taskFields.due] || null,
				};
				const plan = reconcileFields(
					journal.state[`base:${taskId}`],
					remoteFields,
					{ title: item.title, dueDate: item.dueDate || null },
				);
				if (plan.conflicts.length) {
					await conflict(taskId, project.id, task.url, plan.conflicts);
					return;
				}
				if (Object.keys(plan.patch).length)
					await effect(
						`task-update:${taskId}`,
						() =>
							work.update_work_item({
								id: item.id,
								expectedWorkItemVersion: item.version,
								...plan.patch,
							}),
						async () => {
							const r = checked(
								await work.get_work_items_by_id({ id: item.id }),
							);
							return Object.entries(remoteFields).every(([key, value]) =>
								equal((r.workItem || r)[key] ?? null, value),
							)
								? item.id
								: null;
						},
					);
				await effect(
					`task-link:${taskId}`,
					() =>
						work.attach_work_item_source({
							projectId: project.id,
							workItemId: item.id,
							provider: config.provider,
							externalId: taskId,
							externalUrl: task.url,
							title,
							kind: "page",
							metadata: {
								boardKey: config.boardKey,
								role: "task",
								humanFields: Object.fromEntries(
									Object.values(config.taskFields).map((k) => [
										k,
										task[k] ?? null,
									]),
								),
							},
						}),
					async (r) => r.source?.id,
				);
				await resolveConflict(taskId);
				journal.state[`base:${taskId}`] = {
					remote: remoteFields,
					local: remoteFields,
				};
				await save();
				const body = pageText(await notion.notion_fetch({ id: task.url }));
				const previous = managedBlock(body, config.boardKey);
				const backlink = `TEDIX SYNC BEGIN ${config.boardKey}\n[Open Work item](${config.osBaseUrl}/work/items/${item.id})\nTEDIX SYNC END ${config.boardKey}`;
				if (previous !== backlink) {
					await effect(
						`task-backlink:${taskId}`,
						() =>
							notion.notion_update_page({
								page_id: taskId,
								command: previous ? "update_content" : "insert_content",
								...(previous
									? {
											content_updates: [
												{ old_str: previous, new_str: backlink },
											],
										}
									: { content: backlink, position: { type: "end" } }),
								allow_async: false,
								confirmDestructive: true,
								reason:
									"Add the linked Work item in the managed block; preserve human task notes.",
							}),
						async () =>
							managedBlock(
								pageText(await notion.notion_fetch({ id: task.url })),
								config.boardKey,
							)?.includes(`/work/items/${item.id}`)
								? task.url
								: null,
					);
					journal.report.changed.push(task.url);
				}
				journal.report.linked.push({
					kind: "task",
					id: item.id,
					page: task.url,
				});
			});
		} catch (error) {
			journal.report.decisions.push({
				page: task.url,
				reason: String(error).slice(0, 700),
			});
		}
	}
}
