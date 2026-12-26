export const READ = {
	retries: { limit: 2, delay: "5 seconds" },
	timeout: "3 minutes",
};

export function externalId(url) {
	const match = String(url).match(
		/([a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?:[/?#]|$)/i,
	);
	if (!match) throw new Error("Invalid external page identity");
	return match[1].replaceAll("-", "").toLowerCase();
}
export const array = (value) =>
	typeof value === "string" ? JSON.parse(value || "[]") : value || [];

export function checked(value) {
	if (
		!value ||
		value.isError ||
		value.defined ||
		value.error ||
		value.completionEvidence?.status === "failed" ||
		JSON.stringify(value).includes('"--- TRUNCATED ---"')
	)
		throw new Error(`Tool failed: ${JSON.stringify(value).slice(0, 600)}`);
	return value;
}
export function pageText(page) {
	checked(page);
	if (
		page.truncated ||
		page.unknown_block_count > 0 ||
		page.metadata?.truncated
	)
		throw new Error("Page content is incomplete; no content write is safe");
	if (typeof page.text !== "string") throw new Error("Missing page text");
	return page.text;
}

export async function paged(config, fn, args, label) {
	const rows = [];
	for (let offset = 0; offset < config.maxRows; offset += 2) {
		const r = checked(await fn({ ...args, limit: 2, offset }));
		rows.push(...r.data);
		if (!r.pagination?.hasMore) return rows;
	}
	throw new Error(
		`${label} pagination ceiling reached; no partial snapshot may reconcile`,
	);
}

export async function readBoard({ config, notion, work, step }) {
	const query = async (source, columns) => {
		await notion.notion_fetch({ id: source });
		const rows = [];
		for (let offset = 0; offset < config.maxRows; offset += 10) {
			const r = checked(
				await notion.notion_query_data_sources({
					data: {
						data_source_urls: [source],
						query: `SELECT ${columns} FROM [${source}] ORDER BY url LIMIT 10 OFFSET ${offset}`,
					},
				}),
			);
			if (!Array.isArray(r.results))
				throw new Error("Missing Notion query rows");
			rows.push(...r.results);
			if (r.results.length < 10 && !r.has_more) return rows;
		}
		throw new Error("Notion pagination ceiling reached");
	};
	const [projects, links, remote, tasks, meetings] = await Promise.all([
		step.do("snapshot-projects", { ...READ, timeout: "15 minutes" }, () =>
			paged(
				config,
				(args) =>
					work.list_projects({ ...args, _fields: ["data", "pagination"] }),
				{},
				"projects",
			),
		),
		step.do("snapshot-links", READ, () =>
			paged(
				config,
				(args) => work.list_work_item_sources(args),
				{ provider: config.provider },
				"sources",
			),
		),
		step.do("snapshot-board", READ, () => query(config.projectsSource, "*")),
		step.do("snapshot-tasks", READ, () => query(config.tasksSource, "*")),
		step.do("snapshot-meetings", READ, () => query(config.meetingsSource, "*")),
	]);
	await step.sleep("snapshot-yield", "2 minutes");
	await step.do("markdown-spec", READ, () =>
		notion.notion_fetch({ id: "notion://docs/enhanced-markdown-spec" }),
	);
	return { projects, links, remote, tasks, meetings };
}

export async function readSignals({ config, env, os, step, slot, report }) {
	return step.do("signals", READ, async () => {
		const found = [];
		for (const workspaceId of config.signalWorkspaceIds) {
			try {
				const list = checked(
					await os.list_os_outputs({
						workspaceId,
						status: "active",
						limit: 200,
					}),
				);
				if (list.items.length === 200)
					report.gaps.push(
						`Signal workspace ${workspaceId} reached its output limit`,
					);
				const recent = list.items
					.filter(
						(o) =>
							Date.parse(o.updatedAt || o.createdAt) >=
							Date.parse(slot.at) - config.signalDays * 86400_000,
					)
					.sort((a, b) =>
						String(b.updatedAt || b.createdAt).localeCompare(
							String(a.updatedAt || a.createdAt),
						),
					)
					.slice(0, config.maxSignalOutputs);
				for (const output of recent) {
					const full = checked(await os.get_os_output({ outputId: output.id }));
					found.push({
						url: `${config.osBaseUrl}/outputs/${output.id}`,
						at: output.updatedAt || output.createdAt,
						title: output.title,
						content: full.currentRevision.content,
					});
				}
			} catch (error) {
				report.gaps.push(
					`Signal workspace ${workspaceId}: ${String(error).slice(0, 400)}`,
				);
			}
		}
		for (const reader of config.signalReaders) {
			try {
				const data = checked(
					await env.MCP[reader.namespace][reader.method]({
						...reader.args,
						[reader.sinceArgument]: new Date(
							Date.parse(slot.at) - config.signalDays * 86400_000,
						).toISOString(),
					}),
				);
				if (data.status !== "ready")
					throw new Error(
						"Open the Workspace schedule and allow this tedi to read session activity (read-only)",
					);
				found.push({
					source: reader.label,
					url: `${config.osBaseUrl}/work?tab=planned&plan=goals`,
					at: slot.at,
					data,
				});
				if (data.data?.length === reader.args.limit)
					report.gaps.push(
						`${reader.label}: activity read reached its bounded limit`,
					);
			} catch (error) {
				report.gaps.push(`${reader.label}: ${String(error).slice(0, 400)}`);
			}
		}
		return { found, gaps: report.gaps };
	});
}

export async function readMeetings({
	config,
	notion,
	step,
	snapshot,
	remote,
	id,
}) {
	const meetings = snapshot.meetings.filter(
		(m) =>
			array(m[config.meetingFields.project]).some(
				(url) => externalId(url) === id,
			) ||
			array(remote[config.projectFields.meetings]).some(
				(url) => externalId(url) === externalId(m.url),
			),
	);
	return step.do(`meetings-${id}`, READ, async () => {
		const found = [];
		for (const m of meetings) {
			const page = await notion.notion_fetch({
				id: m.url,
				include_transcript: true,
			});
			found.push({
				url: m.url,
				title: m[config.meetingFields.name],
				date: m[config.meetingFields.date],
				text: pageText(page),
			});
		}
		return found;
	});
}
