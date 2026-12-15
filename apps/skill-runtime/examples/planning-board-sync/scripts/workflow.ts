import { equal, normalize, reconcileFields } from "./board-fields";
import {
	array,
	checked,
	externalId,
	paged,
	READ,
	readBoard,
	readMeetings,
	readSignals,
} from "./board-reads";
import { enrichProject } from "./enrich-project";
import { exportBoard } from "./export-board";
import { importTasks } from "./import-tasks";
import { writeReport } from "./report";

// Installation pins this configuration into the reviewed skill revision.
const CONFIG = /* PLANNING_SYNC_CONFIG */ {};
// A lost provider response must never replay a create or overwrite human edits.
const WRITE = {
	retries: { limit: 1, delay: "1 second" },
	timeout: "3 minutes",
};

export function slotAt(date, config) {
	const parts = new Intl.DateTimeFormat("en-GB", {
		timeZone: config.timeZone,
		weekday: "short",
		hour: "2-digit",
		hourCycle: "h23",
	}).formatToParts(date);
	const get = (type) => parts.find((p) => p.type === type)?.value;
	const hour = Number(get("hour"));
	return hour === config.nightlyHour
		? "full"
		: config.workingDays.includes(get("weekday")) &&
			  config.workingHours.includes(hour)
			? "incremental"
			: null;
}

export function createPlanningSync(config) {
	return {
		async run(event, step, env) {
			if (!config.boardKey || !config.stateOutputId || !config.reportOutputId)
				throw new Error("Install a reviewed board configuration first");
			const runId = env.__RUN_CONTEXT__?.runId;
			if (!runId) throw new Error("Native workflow run identity is required");
			const projectPageIds = event.payload?.projectPageIds;
			if (
				projectPageIds !== undefined &&
				(event.payload?.manual !== true ||
					!Array.isArray(projectPageIds) ||
					projectPageIds.length < 1 ||
					projectPageIds.length > 100 ||
					projectPageIds.some(
						(id) => typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id),
					))
			)
				throw new Error(
					"Project selection requires a manual run and 1-100 normalized page IDs",
				);
			const slot = await step.do("slot", READ, async () => ({
				at: new Date().toISOString(),
				mode: slotAt(new Date(), config),
			}));
			if (!event.payload?.manual && !slot.mode) return { status: "off_slot" };
			const os = env.MCP.tedix,
				work = env.MCP.tedi,
				notion = env.MCP[config.notionNamespace || "notion"];
			let report = {
				runId,
				at: slot.at,
				linked: [],
				created: [],
				changed: [],
				rejectedActions: [],
				decisions: [],
				gaps: [],
				receipts: [],
			};
			let state, revision;
			const save = async () => {
				const rows = Object.entries(state).map(([key, value]) => [
					key,
					JSON.stringify(value),
				]);
				if (rows.length > 1000 || rows.some((row) => row[1].length > 4000))
					throw new Error(
						"Sync state capacity exceeded; split this board before continuing",
					);
				const result = checked(
					await os.revise_os_output({
						outputId: config.stateOutputId,
						expectedRevision: revision,
						content: { kind: "sheet", columns: ["Key", "State"], rows },
						note: `Planning sync ${runId}`,
					}),
				);
				const read = checked(
					await os.get_os_output({ outputId: config.stateOutputId }),
				);
				if (!equal(read.currentRevision.content.rows, rows))
					throw new Error("Sync state readback mismatch");
				revision = read.currentRevision.revision;
				return result;
			};
			await step
				.do("claim", WRITE, async () => {
					const output = checked(
						await os.get_os_output({ outputId: config.stateOutputId }),
					);
					revision = output.currentRevision.revision;
					state = Object.fromEntries(
						output.currentRevision.content.rows.map((row) => [
							row[0],
							JSON.parse(row[1]),
						]),
					);
					if (
						state.lock &&
						state.lock.runId !== runId &&
						Date.parse(state.lock.until) > Date.now()
					)
						throw new Error("Another board sync holds the lease");
					state.lock = {
						runId,
						until: new Date(Date.now() + 30 * 60_000).toISOString(),
					};
					await save();
					return { revision, state };
				})
				.then((saved) => {
					revision = saved.revision;
					state = saved.state;
				});

			// Checkpoints restore closure state too: durable replay skips callback bodies.
			let checkpointCount = 0;
			const checkpoint = async (name, action) => {
				const saved = await step.do(name, WRITE, async () => {
					const current = checked(
						await os.get_os_output({ outputId: config.stateOutputId }),
					);
					state = Object.fromEntries(
						current.currentRevision.content.rows.map((row) => [
							row[0],
							JSON.parse(row[1]),
						]),
					);
					revision = current.currentRevision.revision;
					if (
						state.lock?.runId !== runId ||
						Date.parse(state.lock.until) <= Date.now()
					)
						throw new Error("Board sync lease lost");
					try {
						return { value: await action(), state, revision, report };
					} catch (error) {
						return { error: String(error), state, revision, report };
					}
				});
				state = saved.state;
				revision = saved.revision;
				report = saved.report;
				if (saved.error) throw new Error(saved.error);
				if (++checkpointCount % 4 === 0)
					await step.sleep(`batch-${name}`, "2 minutes");
				return saved.value;
			};

			// Persist intent before an effect. Unknown effects remain blocked across new runs.
			const effect = async (key, invoke, verify) => {
				const previous = state[`effect:${key}`];
				if (previous?.phase === "intent")
					throw new Error(
						`Uncertain prior write ${key}; inspect the target before retrying`,
					);
				state[`effect:${key}`] = { phase: "intent", runId, at: slot.at };
				state.lock.until = new Date(Date.now() + 30 * 60_000).toISOString();
				await save();
				const result = checked(await invoke());
				if (result.warnings?.length)
					throw new Error(
						`Write warnings require inspection: ${JSON.stringify(result.warnings)}`,
					);
				const target = await verify(result);
				if (!target) throw new Error(`Write readback failed: ${key}`);
				const receipt = { key, runId, at: slot.at, target, phase: "confirmed" };
				state[`effect:${key}`] = receipt;
				await save();
				report.receipts.push(receipt);
				return result;
			};

			// A durable checkpoint can replace either value during replay.
			const journal = {
				get state() {
					return state;
				},
				get report() {
					return report;
				},
				checkpoint,
				effect,
				save,
			};
			const snapshot = await readBoard({ config, notion, work, step });
			const signals = await readSignals({
				config,
				env,
				os,
				step,
				slot,
				report,
			});
			report.gaps = signals.gaps;
			if (!projectPageIds)
				for (const task of snapshot.tasks) {
					const parents = array(task[config.taskFields.project]).map(
						externalId,
					);
					const hasProject = snapshot.remote.some(
						(remote) =>
							remote[config.projectFields.name] &&
							(parents.includes(externalId(remote.url)) ||
								array(remote[config.projectFields.tasks]).some(
									(url) => externalId(url) === externalId(task.url),
								)),
					);
					if (!hasProject)
						report.decisions.push({
							page: task.url,
							reason:
								"Task has no available named board project; left unchanged",
						});
				}
			const linked = new Map();
			if (projectPageIds)
				for (const id of projectPageIds) {
					if (!snapshot.remote.some((remote) => externalId(remote.url) === id))
						report.decisions.push({
							page: id,
							reason: "Selected project was not found; left unchanged",
						});
				}
			for (const remote of snapshot.remote) {
				const id = externalId(remote.url),
					name = remote[config.projectFields.name];
				if (projectPageIds && !projectPageIds.includes(id)) continue;
				if (!name) {
					report.decisions.push({
						page: remote.url,
						reason: "Unnamed project; left unchanged",
					});
					continue;
				}
				try {
					const result = await checkpoint(`project-${id}`, async () => {
						const sourceLinks = snapshot.links.filter(
							(s) =>
								s.externalId.replaceAll("-", "") === id &&
								s.projectId &&
								!s.workItemId,
						);
						const candidates = sourceLinks.length
							? snapshot.projects.filter((p) =>
									sourceLinks.some((s) => s.projectId === p.id),
								)
							: config.projectLinks[id]
								? snapshot.projects.filter(
										(p) => p.id === config.projectLinks[id],
									)
								: snapshot.projects.filter(
										(p) =>
											normalize(p.name) === normalize(name) ||
											normalize(p.metadata?.portfolioTitle) === normalize(name),
									);
						if (candidates.length > 1)
							throw new Error(
								`Ambiguous project match: ${candidates.map((p) => p.id).join(", ")}`,
							);
						let project = candidates[0];
						if (!project) {
							const key = `SYNC-${id}`;
							project = snapshot.projects.find((p) => p.key === key);
							if (!project) {
								const made = await effect(
									`project-create:${id}`,
									() =>
										work.create_project({
											key,
											name,
											leadTediId: config.ownerTediId,
											objectiveId: config.objectiveId,
											metadata: { planningBoards: [config.boardKey] },
										}),
									async (r) => {
										const p = r.project || r;
										const read = checked(await work.get_project({ id: p.id }));
										return (read.project || read).key === key ? p.id : null;
									},
								);
								project = made.project || made;
								report.created.push({
									kind: "project",
									id: project.id,
									page: remote.url,
									name,
								});
							}
						}
						const fresh = checked(await work.get_project({ id: project.id }));
						project = fresh.project || fresh;
						const remoteFields = {
							name,
							status:
								config.projectStatuses[remote[config.projectFields.status]],
							targetDate: remote[config.projectFields.due] || null,
						};
						if (!remoteFields.status)
							throw new Error(
								`Unmapped project status: ${remote[config.projectFields.status]}`,
							);
						const local = {
							name: project.name,
							status: project.status,
							targetDate: project.targetDate || null,
						};
						const base = state[`base:${id}`];
						const plan = reconcileFields(base, remoteFields, local);
						const humanKeys = [
							config.projectFields.type,
							config.projectFields.next,
							config.projectFields.start,
						];
						const remoteHuman = Object.fromEntries(
							humanKeys.map((key) => [key, remote[key] ?? null]),
						);
						const localHuman = Object.fromEntries(
							humanKeys.map((key) => [
								key,
								project.metadata?.planningFields?.[key] ?? null,
							]),
						);
						const humanPlan = reconcileFields(
							state[`human:${id}`],
							remoteHuman,
							localHuman,
						);
						plan.conflicts.push(...humanPlan.conflicts);
						if (plan.conflicts.length) {
							await conflict(id, project.id, remote.url, plan.conflicts);
							return { project, conflict: true };
						}
						const human = Object.fromEntries(
							Object.values(config.projectFields).map((key) => [
								key,
								remote[key] ?? null,
							]),
						);
						if (
							Object.keys(plan.patch).length ||
							!equal(project.metadata?.planningFields, human)
						) {
							await effect(
								`project-update:${id}`,
								() =>
									work.update_project({
										id: project.id,
										...plan.patch,
										metadata: {
											...project.metadata,
											planningBoards: [
												...new Set([
													...(project.metadata?.planningBoards || []),
													config.boardKey,
												]),
											],
											planningFields: human,
										},
									}),
								async () => {
									const r = checked(await work.get_project({ id: project.id }));
									const p = r.project || r;
									return Object.entries(remoteFields).every(([k, v]) =>
										equal(p[k] ?? null, v),
									)
										? p.id
										: null;
								},
							);
						}
						await effect(
							`project-link:${id}`,
							() =>
								work.attach_work_item_source({
									projectId: project.id,
									provider: config.provider,
									externalId: id,
									externalUrl: remote.url,
									title: name,
									kind: "page",
									metadata: { boardKey: config.boardKey, role: "project" },
								}),
							async (r) => r.source?.id,
						);
						await resolveConflict(id);
						state[`base:${id}`] = { remote: remoteFields, local: remoteFields };
						state[`human:${id}`] = { remote: remoteHuman, local: remoteHuman };
						await save();
						return { project, conflict: false };
					});
					linked.set(id, result.project);
					report.linked.push({
						kind: "project",
						name,
						id: result.project.id,
						page: remote.url,
					});
					if (result.conflict) continue;
					await syncProject(remote, result.project, id);
				} catch (error) {
					report.decisions.push({
						page: remote.url,
						reason: String(error).slice(0, 700),
					});
				}
			}

			async function conflict(id, projectId, page, values) {
				if (!state[`conflict:${id}`]) {
					const receipt = state[`effect:conflict:${id}`];
					const made =
						receipt?.phase === "confirmed"
							? { id: receipt.target }
							: await effect(
									`conflict:${id}`,
									() =>
										os.create_work_interaction({
											projectId,
											kind: "question",
											subject: "Planning board conflict",
											reason:
												"Both copies changed; choosing a value would discard a human decision.",
											prompt: `Choose which value to keep for each field. Reply here with your choice, or make the linked copies agree directly. Notion: ${page}. The next pass resumes after agreement. Notion and OS values: ${JSON.stringify(values)}`,
											requestedFrom: {
												type: "user",
												id: config.decisionUserId,
											},
											metadata: { boardKey: config.boardKey, externalId: id },
										}),
									async (r) => r.interaction?.id || r.id,
								);
					state[`conflict:${id}`] = {
						requestId: (made.interaction || made).id,
						values,
					};
					await save();
				}
				report.decisions.push({ page, reason: "Both sides changed", values });
			}

			async function resolveConflict(id) {
				const receipt = state[`effect:conflict:${id}`];
				const requestId =
					state[`conflict:${id}`]?.requestId ||
					(receipt?.phase === "confirmed" ? receipt.target : null);
				if (!requestId) return;
				const detail = checked(
					await os.get_work_interaction({ requestId, responseLimit: 1 }),
				);
				const request = detail.request;
				if (detail.effectiveState === "open")
					await effect(
						`resolve-conflict:${id}:${requestId}`,
						() =>
							os.cancel_work_interaction({
								requestId,
								expectedRequestVersion: request.version,
								confirmDestructive: true,
								reason:
									"Both planning copies now agree; withdraw this factory's resolved conflict question.",
							}),
						async (result) =>
							(result.request || result).state === "cancelled"
								? requestId
								: null,
					);
				state[`effect:conflict:${id}`] = {
					...receipt,
					phase: "resolved",
					resolvedAt: slot.at,
				};
				delete state[`conflict:${id}`];
				await save();
			}

			async function syncProject(remote, project, id) {
				const items = await step.do(`items-${id}`, READ, () =>
					paged(
						config,
						(args) => work.list_work_items(args),
						{ projectId: project.id },
						"work items",
					),
				);

				const evidence = await readMeetings({
					config,
					notion,
					step,
					snapshot,
					remote,
					id,
				});
				for (const meeting of evidence)
					await checkpoint(
						`meeting-link-${id}-${externalId(meeting.url)}`,
						() =>
							effect(
								`meeting-link:${id}:${externalId(meeting.url)}`,
								() =>
									work.attach_work_item_source({
										projectId: project.id,
										provider: config.provider,
										externalId: externalId(meeting.url),
										externalUrl: meeting.url,
										title: meeting.title || "Meeting",
										kind: "document",
										metadata: { boardKey: config.boardKey, role: "meeting" },
									}),
								async (r) => r.source?.id,
							),
					);

				await importTasks({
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
				});
				await enrichProject({
					config,
					env,
					notion,
					work,
					step,
					remote,
					project,
					id,
					items,
					evidence,
					signals,
					journal,
				});
			}

			await exportBoard({
				config,
				notion,
				work,
				step,
				snapshot,
				linked,
				projectPageIds,
				journal,
			});
			await writeReport({
				config,
				os,
				runId,
				slot,
				snapshot,
				projectPageIds,
				journal,
			});
			await checkpoint("release", async () => {
				delete state.lock;
				await save();
				return { released: true };
			});
			return {
				status:
					report.decisions.length || report.gaps.length ? "partial" : "synced",
				runId,
				projects: linked.size,
				changed: report.changed,
				scope: projectPageIds ?? null,
				rejectedActions: report.rejectedActions,
				decisions: report.decisions.length,
				gaps: report.gaps,
				reportOutputId: config.reportOutputId,
				summary: `${linked.size} projects linked; ${report.changed.length} pages enriched; ${report.decisions.length} decisions.`,
			};
		},
	};
}
export default {
	async run(event, step, env) {
		return createPlanningSync(CONFIG).run(event, step, env);
	},
};
