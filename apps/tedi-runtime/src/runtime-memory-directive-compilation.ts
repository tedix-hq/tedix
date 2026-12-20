import {
	type CompiledDirective,
	computeProvenanceHash,
	diagnoseDirectiveGap,
} from "@tedix/context-core/compiler";
import { compileDirectives } from "./brain/compiler";
import type { RuntimeMemoryHost } from "./runtime-memory";
import { readDailyLogQueue } from "./runtime-memory-daily-log";
import type { DailyLogEntry } from "./workspace";

/** Explicit repeated user instructions only; assistant claims are not outcome evidence. */
export async function compileDailyLogDirectives(
	entries: DailyLogEntry[],
): Promise<CompiledDirective[]> {
	const groups = new Map<string, { text: string; ids: Set<string> }>();
	for (const entry of entries.slice(-500)) {
		if (entry.role !== "user") continue;
		const text = entry.content.trim();
		// Whole standalone instructions only: quoted text and embedded documents
		// cannot become a durable directive via this fallback.
		if (
			text.length < 20 ||
			text.length > 240 ||
			/[\n\r`<>]/.test(text) ||
			!/^(always|never|prefer)\s/i.test(text)
		)
			continue;
		const key = text.toLowerCase().replace(/\s+/g, " ");
		const group = groups.get(key) ?? { text, ids: new Set<string>() };
		group.ids.add(`daily:${entry.turnId}`);
		groups.set(key, group);
	}
	const result: CompiledDirective[] = [];
	for (const group of groups.values()) {
		if (group.ids.size < 3) continue;
		const ids = [...group.ids].sort();
		result.push({
			strength: "prefer",
			directive: group.text,
			category: "user-instruction",
			evidenceCount: ids.length,
			successRate: 0.5,
			compiledAt: new Date().toISOString(),
			rationaleIds: ids,
			provenanceHash: await computeProvenanceHash(ids),
			lastMatchedAt: null,
		});
	}
	return result.slice(0, 20);
}

/**
 * Compiles the tedi's completed rationales into ALWAYS/NEVER/PREFER directives,
 * saves them to DO SQLite, and refreshes the cache used for prompt addenda.
 *
 * Uses the template compiler and repeated explicit daily-log instructions,
 * with no per-compile inference. Empty input preserves existing directives;
 * compilation failures propagate to the owning maintenance operation.
 */
export async function onCompileDirectives(
	this: RuntimeMemoryHost,
	admittedRunId: string,
): Promise<void> {
	if (typeof admittedRunId !== "string" || !admittedRunId.trim())
		throw new Error("Maintenance compilation requires its original run ID");
	await this.runtimeAdmission()?.assertAcceptedTurn({ runId: admittedRunId });
	await this.ensureIdentity();
	const nativePlatform = await this.getPlatformClient();
	const platform =
		nativePlatform && this.admittedEffectPort(nativePlatform, admittedRunId);
	if (!platform) throw new Error("Maintenance platform is unavailable");
	// Timeout-guard the compile: it makes an HTTP `getRationaleChain` call,
	// and this runs in the DO's alarm context — a hung upstream must not
	// wedge the DO. The 20s ceiling fails the owning maintenance operation.
	let timeout: ReturnType<typeof setTimeout> | undefined;
	const directives = await Promise.race([
		compileDirectives({ platform }),
		new Promise<CompiledDirective[]>((_, reject) => {
			timeout = setTimeout(
				() => reject(new Error("compileDirectives timed out")),
				20_000,
			);
		}),
	]).finally(() => {
		if (timeout) clearTimeout(timeout);
	});
	const daily = [
		...(this.ctx.storage.kv.get<DailyLogEntry[]>("memory:daily:recent") ?? []),
		...readDailyLogQueue(this).map((r) => r.entry),
	];
	const fallback = await compileDailyLogDirectives(daily);
	let merged = [...directives, ...fallback];
	if (!merged.length)
		merged = this.directivesLoaded
			? this.compiledDirectives
			: await this.getDirectiveStore().load();
	await this.runtimeAdmission()?.assertAcceptedTurn({ runId: admittedRunId });
	await this.getDirectiveStore().save(merged);
	this.ctx.storage.kv.put(
		"memory:lastDirectiveCompileAt",
		new Date().toISOString(),
	);
	this.ctx.storage.kv.put(`memory:maintenance:result:${admittedRunId}`, {
		task: "isolate-directive-compile",
		count: merged.length,
	});
	this.compiledDirectives = merged;
	this.directivesLoaded = true;
	if (merged.length > 0) {
		console.log(
			`[isolate.directives] compiled=${merged.length} tedi=${this.state.slug}`,
		);
	} else {
		// No directives — run the gap diagnostic so operators can see WHY.
		// This is a read of the same rationale chain (cheap, no LLM) and
		// emits a structured log instead of silent [].
		try {
			const { data: records } = await platform.getRationaleChain(50);
			const gap = diagnoseDirectiveGap(
				(records || []).map((r) => ({
					id: r.id,
					action: r.action,
					category: r.category,
					outcome: r.outcome ?? undefined,
					outcomeStatus: r.outcomeStatus,
				})),
			);
			console.log(
				`[isolate.directives] zero-directive gap: reason=${gap.reason} ` +
					`total=${gap.totalRecords} completed=${gap.completedRecords} ` +
					`clusters=${gap.clusters} promoted=${gap.promotedClusters} ` +
					`tedi=${this.state.slug}`,
			);
		} catch {
			// Gap diagnostic is best-effort — never break the alarm.
		}
	}
}
