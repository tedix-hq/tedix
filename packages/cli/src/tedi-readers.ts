import { z } from "zod";
import { TediSetupSchema } from "@tedix/api-contract/contracts/tedis";
import {
	TediModelPolicyResponseSchema,
	TediRuntimeStatusSchema,
	TediScheduleListResponseSchema,
	TediSchema,
} from "@tedix/api-contract/schemas/tedi";
import {
	TediCoreMemorySchema,
	TediMemoryNoteNameSchema,
	TediMemoryNoteSchema,
} from "@tedix/api-contract/schemas/tedi-memory";
import { ListAgentRunsResultSchema } from "@tedix/api-contract/schemas/work-agent-runs";
import {
	innerFailureMessage,
	normalizeCodeResult,
	resolveCodeResult,
	truncationErrorMessage,
} from "./code-result";
import { callGatewayTool } from "./gateway-projection";
import type { TedixHomeClient } from "./home-client";
import { parseServerResponse } from "./server-response";
import { looksLikeUuid } from "./shared";
import { editDistance } from "./unknown-option";
import { timestampCell } from "./work-format";

const TediRosterPageSchema = z.object({
	data: TediSchema.pick({
		slug: true,
		name: true,
		displayName: true,
		status: true,
	}).array(),
	pagination: z.object({ hasMore: z.boolean() }),
});

export async function readTediRoster(client: TedixHomeClient) {
	const roster: Array<{ name: string; title: string; state: string }> = [];
	const limit = 50;
	for (let offset = 0; ; offset += limit) {
		const page = parseServerResponse(
			TediRosterPageSchema,
			await callGatewayTool(client, "tedis.list_tedis", {
				limit,
				offset,
				_fields: [
					"data.slug",
					"data.name",
					"data.displayName",
					"data.status",
					"pagination.hasMore",
				],
			}),
			"The tedi list",
		);
		for (const { slug, name, displayName, status } of page.data) {
			roster.push({
				name: slug,
				title: displayName || name,
				state: status ?? "unknown",
			});
		}
		if (!page.pagination.hasMore) return roster;
	}
}

export async function resolveDelegationTediId(
	target: string,
	client: TedixHomeClient,
): Promise<string> {
	const listHint = "Run tedix tedi list to see available names.";
	const isId = looksLikeUuid(target);
	if (!isId && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(target)) {
		throw new Error(`Invalid tedi name: ${target}. ${listHint}`);
	}
	const result = normalizeCodeResult(
		await client.runCode(
			isId
				? `async () => (await tedis.get_tedi({ tediId: ${JSON.stringify(target)} })).id ?? null`
				: `async () => {
  const target = ${JSON.stringify(target)};
  let offset = 0;
  while (true) {
    const result = await tedis.list_tedis({ search: target, limit: 100, offset, _fields: ["data.slug", "data.id", "pagination.hasMore"] });
    if (!Array.isArray(result.data)) throw new Error("Could not list tedis in the selected organization");
    const match = result.data.find(tedi => tedi.slug === target);
    if (match) return match.id;
    if (!result.pagination?.hasMore) return null;
    offset += 100;
  }
}`,
		),
	);
	if (result.failures) throw new Error(innerFailureMessage(result.failures));
	if (result.truncated) throw new Error(truncationErrorMessage(result));
	if (typeof result.value === "string" && looksLikeUuid(result.value)) {
		return result.value;
	}
	let hint = "";
	if (!isId) {
		const name = target.toLowerCase();
		const closest = (await readTediRoster(client))
			.map((tedi) => ({
				name: tedi.name,
				distance: editDistance(name, tedi.name),
			}))
			.sort((a, b) => a.distance - b.distance)[0];
		if (closest) hint = ` Did you mean ${closest.name}?`;
	}
	throw new Error(
		`Tedi not found in the selected organization: ${target}.${hint} ${listHint}`,
	);
}

export async function showTediNotes(
	target: string,
	name: string,
	client: TedixHomeClient,
	json: boolean,
): Promise<number> {
	if (name && !TediMemoryNoteNameSchema.safeParse(name).success) {
		throw new Error(
			"Use one note name of 1–48 lowercase letters, digits or hyphens, starting with a letter or digit.",
		);
	}
	const tediId = await resolveDelegationTediId(target, client);
	const call = name
		? `tedis.read_note(${JSON.stringify({ tediId, name })})`
		: `tedis.read_core(${JSON.stringify({ tediId, _fields: ["notes"] })})`;
	const runCode = (source: string) => client.runCode(source);
	const result = await resolveCodeResult(
		runCode,
		await runCode(`async () => await ${call}`),
	);
	if (result.failures) throw new Error(innerFailureMessage(result.failures));
	if (result.truncated) throw new Error(truncationErrorMessage(result));
	if (name) {
		const note = TediMemoryNoteSchema.safeParse(result.value);
		if (!note.success) throw new Error("Could not read tedi note");
		console.log(json ? JSON.stringify(note.data) : note.data.content);
	} else {
		const memory = TediCoreMemorySchema.pick({ notes: true })
			.required()
			.safeParse(result.value);
		if (!memory.success) throw new Error("Could not list tedi notes");
		const { notes } = memory.data;
		if (json) {
			console.log(JSON.stringify(notes));
		} else if (notes.length === 0) {
			console.log("No notes.");
		} else {
			for (const { name, description } of notes) {
				console.log(`${name}\t${description}`);
			}
		}
	}
	return 0;
}

const TediStatusSetupSchema = TediSetupSchema.pick({ items: true }).extend({
	total: z.number(),
});

function sectionError(reason: unknown): string {
	const message = reason instanceof Error ? reason.message : String(reason);
	return message || "unavailable";
}

export async function showTediStatus(
	target: string,
	client: TedixHomeClient,
	json: boolean,
): Promise<number> {
	const tediId = await resolveDelegationTediId(target, client);
	const id = JSON.stringify({ tediId });
	const runCode = (source: string) => client.runCode(source);
	const result = await resolveCodeResult(
		runCode,
		await runCode(`async () => {
  const read = async (call) => {
    try { return { ok: true, value: await call() }; }
    catch (error) { return { ok: false, error: error?.message ?? String(error) }; }
  };
  // Setup holds every tool the tedi can use, often over a thousand. Send back
  // only what is not ready.
  const [status, model, setup, runs] = await Promise.all([
    read(async () => {
      try { return await tedis.get_tedi_runtime_status(${id}); }
      catch (error) {
        if (!/not found/i.test(error?.message ?? "")) throw error;
        return await tedis.get_tedis_status(${id});
      }
    }),
    read(() => tedis.get_model_policy(${id})),
    read(async () => {
      const { items } = await tedis.get_setup(${id});
      return { total: items.length, items: items.filter((item) => item.state !== "ready") };
    }),
    read(() => work.list_agent_runs(${JSON.stringify({ tediId, state: "live" })})),
  ]);
  return { status, model, setup, runs };
}`),
	);
	if (result.failures) throw new Error(innerFailureMessage(result.failures));
	if (result.truncated) throw new Error(truncationErrorMessage(result));
	const raw = result.value as Record<
		string,
		{ ok: boolean; value?: unknown; error?: string }
	>;
	const section = <T>(
		name: string,
		parse: (value: unknown) => T,
	): { value: T | null; error: string | null } => {
		const entry = raw?.[name];
		if (!entry?.ok) {
			return {
				value: null,
				error: sectionError(entry?.error ?? "unavailable"),
			};
		}
		try {
			return { value: parse(entry.value), error: null };
		} catch (error) {
			return {
				value: null,
				error: `unexpected response (${sectionError(error)})`,
			};
		}
	};
	const status = section("status", (v) => TediRuntimeStatusSchema.parse(v));
	const model = section("model", (v) => TediModelPolicyResponseSchema.parse(v));
	const setup = section("setup", (v) => TediStatusSetupSchema.parse(v));
	const runs = section("runs", (v) => ListAgentRunsResultSchema.parse(v));
	if (json) {
		console.log(
			JSON.stringify(
				{
					tedi: target,
					tediId,
					state: status.value?.runtimeStatus ?? null,
					status: status.value,
					model: model.value?.chatModelRef ?? null,
					modelPolicy: model.value,
					setupTotal: setup.value?.total ?? null,
					setupNotReady: setup.value?.items ?? null,
					liveRuns: runs.value?.runs ?? null,
					errors: Object.fromEntries(
						Object.entries({ status, model, setup, runs })
							.filter(([, v]) => v.error)
							.map(([k, v]) => [k, v.error]),
					),
				},
				null,
				2,
			),
		);
		return 0;
	}
	console.log(`Tedi ${target} (${tediId})`);
	console.log(
		status.value
			? `State: ${status.value.runtimeStatus}${
					status.value.lastSeenAt
						? ` (last seen ${timestampCell(status.value.lastSeenAt)} UTC)`
						: ""
				}`
			: `State: unavailable (${status.error})`,
	);
	console.log(
		model.value
			? `Model: ${model.value.chatModelRef ?? "default"}`
			: `Model: unavailable (${model.error})`,
	);
	if (!setup.value) {
		console.log(`Setup: unavailable (${setup.error})`);
	} else {
		const { items, total } = setup.value;
		console.log(
			`Setup: ${
				total === 0
					? "no items"
					: items.length === 0
						? `all ${total} ready`
						: `${total - items.length} of ${total} ready. To do:`
			}`,
		);
		// Many items share one instruction; print it once.
		const byDetail = new Map<string, string[]>();
		for (const { detail, label } of items)
			byDetail.set(detail, [...(byDetail.get(detail) ?? []), label]);
		for (const [detail, labels] of byDetail)
			console.log(`  ${labels.join(", ")}\n    ${detail}`);
	}
	if (!runs.value) {
		console.log(`Live runs: unavailable (${runs.error})`);
	} else if (runs.value.runs.length === 0) {
		console.log("Live runs: none");
	} else {
		console.log(`Live runs: ${runs.value.runs.length}`);
		for (const run of runs.value.runs) {
			console.log(`  ${run.workItemId}  ${run.state}  ${run.title}`);
			if (run.lastStep) console.log(`    Newest step: ${run.lastStep.text}`);
		}
	}
	return 0;
}

export async function showTediSchedules(
	target: string,
	client: TedixHomeClient,
	json: boolean,
): Promise<number> {
	const tediId = await resolveDelegationTediId(target, client);
	const input = JSON.stringify({
		tediId,
		_fields: ["schedules", "skillSchedules", "warning"],
	});
	const runCode = (source: string) => client.runCode(source);
	const result = await resolveCodeResult(
		runCode,
		await runCode(`async () => await tedis.list_schedules(${input})`),
	);
	if (result.failures) throw new Error(innerFailureMessage(result.failures));
	if (result.truncated) throw new Error(truncationErrorMessage(result));
	const listing = TediScheduleListResponseSchema.parse(result.value);
	const schedules = [
		...listing.schedules.map((schedule) => ({
			id: schedule.id,
			name: schedule.name ?? schedule.callback,
			kind: schedule.kind,
			cron: schedule.expr,
			everyMs: schedule.everyMs,
			nextRunAt: schedule.nextRunAt,
			// The runtime list has no pause flag. A missing time is inconclusive.
			paused: schedule.nextRunAt === null ? null : false,
		})),
		...(listing.skillSchedules ?? []).map((schedule) => ({
			id: schedule.id,
			name: schedule.skillId,
			kind: "cron",
			cron: schedule.cron,
			everyMs: null,
			nextRunAt: schedule.enabled ? schedule.nextFireAt : null,
			paused: !schedule.enabled,
		})),
	];
	if (json) {
		console.log(
			JSON.stringify({ schedules, warning: listing.warning }, null, 2),
		);
		return 0;
	}
	if (listing.warning) console.error(`Warning: ${listing.warning}`);
	if (schedules.length === 0) {
		console.log(listing.warning ? "No schedules returned." : "No schedules.");
		return 0;
	}
	console.log("Schedule\tTiming\tNext run (UTC)\tStatus");
	for (const { name, kind, cron, everyMs, nextRunAt, paused } of schedules) {
		const timing =
			cron ?? (everyMs === null ? kind : `Every ${everyMs / 1000}s`);
		const status =
			paused === null ? "unknown" : paused ? "paused" : "scheduled";
		console.log(`${name}\t${timing}\t${nextRunAt ?? "—"}\t${status}`);
	}
	return 0;
}
