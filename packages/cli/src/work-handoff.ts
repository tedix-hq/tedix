import { isRecord } from "@tedix/api-contract/utils/is-record";
import { isWorkHandoffHost, workHandoffHosts } from "./local-session-traits";
import type { WorkContext } from "./work";
import {
	assertHandoffPolicy,
	buildHandoffBundle,
	renderHandoffPrompt,
} from "./work-handoff-context";
import { handoffToChat, handoffToHost } from "./work-handoff-host";
import { UUID_RE } from "./work-identity";
import { resolveWorkItemId } from "./work-item-id";
import { getWorkItem } from "./work-item-read";
import { fail } from "./work-output";

/** One accepted item and an explicit host destination; never transfer a fence. */
export async function workHandoff(
	ctx: WorkContext,
	id: string,
	text: string,
): Promise<number> {
	if (!id || text)
		throw new Error("work handoff requires exactly one Work Item id");
	if (ctx.work.as)
		throw new Error(
			"work handoff uses the credential-scoped item; --as is not supported",
		);
	const host = ctx.work.host;
	if (!isWorkHandoffHost(host))
		throw new Error("work handoff requires --host codex|claude");
	const handoff = workHandoffHosts[host];
	const target = ctx.work.to?.trim().toLowerCase();
	const targetPrefix = `${handoff.executor}:`;
	const targetChat =
		handoff.exactChat && target?.startsWith(targetPrefix)
			? target.slice(targetPrefix.length)
			: undefined;
	if (ctx.work.to !== undefined && (!targetChat || !UUID_RE.test(targetChat)))
		throw new Error(
			"handoff --to requires --host codex and an exact codex:<chat UUID>",
		);
	if (!/^[a-zA-Z0-9_-]+$/.test(ctx.workspace))
		throw new Error("work handoff requires a named CLI workspace");
	id = await resolveWorkItemId(ctx, id);
	const call = await getWorkItem(ctx, id);
	if (call.error)
		return fail(ctx, call.error, `Could not read ${id}: ${call.error.message}`);
	const raw = isRecord(call.value) ? call.value : {};
	const item = isRecord(raw.workItem) ? raw.workItem : raw;
	if (!isRecord(item) || item.id !== id || item.disposition !== "accepted")
		throw new Error(
			`work handoff requires an accepted Work Item; inspect ${id} with work context`,
		);
	const bundle = await buildHandoffBundle(ctx, id, item, raw);
	assertHandoffPolicy(id, bundle);
	let prompt = renderHandoffPrompt(ctx.workspace, id, bundle);
	const { prefixLaneBrief } = await import("./lane");
	const recalled = await prefixLaneBrief(
		`${String(item.title ?? "")}\n${String(item.description ?? "")}`,
		[
			"-w",
			ctx.workspace,
			...(process.env.TEDIX_ORGANIZATION
				? ["--organization", process.env.TEDIX_ORGANIZATION]
				: []),
		],
		handoff.executor,
		ctx.organizationId,
	);
	if (recalled.recall) prompt = `${recalled.recall}\n\n${prompt}`;
	if (targetChat)
		return handoffToChat(ctx, id, item, targetChat, handoff.executor, bundle);
	return handoffToHost(ctx, id, host, prompt, bundle);
}
