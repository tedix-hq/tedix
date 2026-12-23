import { dim, green, red } from "./format-colors";
import { readGatewayProjection, rowsFrom } from "./gateway-projection";
import type { SkillContext } from "./skill-context";
import {
	runSkillProjection,
	skillReadStatements,
	skillSelector,
} from "./skill-gateway";
import { stripControlChars } from "./terminal";

const SCHEDULE_ROW_FIELDS = [
	"id",
	"cron",
	"enabled",
	"nextFireAt",
	"lastFireAt",
	"lastRunId",
	"lastError",
] as const;

export async function showSchedule(
	ctx: SkillContext,
	id: string,
): Promise<number> {
	const value = await readGatewayProjection(
		ctx.client,
		"skills.list_skill_workflow_schedules",
		{ ...skillSelector(id, "schedule"), limit: 20 },
		SCHEDULE_ROW_FIELDS,
		"schedules",
	);
	if (ctx.json) {
		console.log(JSON.stringify(value));
		return 0;
	}
	const rows = rowsFrom(value, "schedules");
	if (rows.length === 0) {
		console.log(dim("no schedule for this skill", ctx.color));
		return 0;
	}
	for (const row of rows) {
		const state = row.enabled
			? green("enabled".padEnd(10), ctx.color)
			: dim("paused".padEnd(10), ctx.color);
		const cron = stripControlChars(String(row.cron ?? "?"));
		const next = stripControlChars(String(row.nextFireAt ?? "—"));
		const last = stripControlChars(String(row.lastFireAt ?? "—"));
		const lastError = row.lastError
			? red(
					`  last error: ${stripControlChars(String(row.lastError)).slice(0, 200)}`,
					ctx.color,
				)
			: "";
		console.log(`${state} ${cron}  next ${next}  last ${last}${lastError}`);
	}
	return 0;
}

/** Pause or resume one skill's schedule; both are idempotent on the server. */
export async function controlSchedule(
	ctx: SkillContext,
	id: string,
	verb: "pause" | "resume",
): Promise<number> {
	const read = skillReadStatements(id, verb);
	const tool =
		verb === "pause" ? "pause_skill_schedule" : "resume_skill_schedule";
	const result = await runSkillProjection(
		ctx,
		`async () => { ${read} const r = await skills.${tool}({ id: e.id }); return { skillId: r.skillId, slug: r.slug, action: r.action, changed: r.changed, scheduleEnabled: r.scheduleEnabled, nextFireAt: r.nextFireAt ?? null }; }`,
	);
	if (result.missing) throw new Error(`no skill ${id} in this organization`);
	if (ctx.json) {
		console.log(JSON.stringify(result));
		return 0;
	}
	const state = result.scheduleEnabled ? "enabled" : "paused";
	const note = result.changed ? "" : `already ${state}, nothing changed; `;
	const slug = stripControlChars(String(result.slug ?? id));
	const next = stripControlChars(String(result.nextFireAt ?? "—"));
	console.log(
		`${note}${slug} schedule ${state}${result.scheduleEnabled ? `, next fire ${next}` : ""}`,
	);
	return 0;
}
