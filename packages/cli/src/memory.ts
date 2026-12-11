import {
	DomainSchema,
	MemoryHealthFindingsSchema,
	type MemoryHealthFinding,
	type MemoryHealthFindings,
} from "@tedix/api-contract/schemas/memory-graph";
import * as z from "zod";
import { parseServerResponse } from "./server-response";
import { stripControlChars } from "./terminal";
import type { NativeToolContext } from "./work";
import { callConfiguredNativeTool } from "./work-native";

const DomainsSchema = z.object({ domains: z.array(DomainSchema) });

export function memoryUsage(): string {
	return `tedix memory domains [--json]
tedix memory health [--json]

domains lists the organization's memory domains.
health shows the findings from Brain, including counts and sample facts.`;
}

function oneLine(text: string): string {
	return stripControlChars(text).replace(/\s+/g, " ").trim();
}

function formatHealth(report: MemoryHealthFindings): string {
	const labels: Record<MemoryHealthFinding["kind"], string> = {
		unused: `Facts unused in the last ${report.unusedDays} days`,
		stale_in_use: `Facts still in use and not re-checked in ${report.staleDays} days`,
		duplicate: "Topics with multiple current facts",
		contradiction: "Facts that contradict another current fact",
		orphan: `Unlinked facts among the ${report.orphanWindow} most recently updated`,
	};
	return [
		`Memory health (checked ${oneLine(report.checkedAt)})`,
		...report.findings.flatMap((finding) => [
			`${finding.count}${finding.capped ? "+" : ""}  ${labels[finding.kind]}`,
			...finding.samples.flatMap((sample) => [
				`  - ${oneLine(sample.text)}`,
				`    ${oneLine(sample.detail)}`,
			]),
		]),
		`Memory map ${report.graphLayer.configured ? "connected" : "paused"}`,
		oneLine(report.note),
	].join("\n");
}

export async function readMemory(
	ctx: NativeToolContext & { json: boolean; positionals: string[] },
): Promise<string> {
	const [verb] = ctx.positionals;
	if (ctx.positionals.length !== 1 || (verb !== "domains" && verb !== "health"))
		throw new Error(memoryUsage());

	if (verb === "domains") {
		const raw = await callConfiguredNativeTool(ctx, "memory.list_domains", {});
		const result = parseServerResponse(
			DomainsSchema,
			raw,
			"The memory domains response",
		);
		if (ctx.json) return JSON.stringify(result, null, 2);
		return (
			result.domains
				.map((domain) =>
					[oneLine(domain.name), oneLine(domain.description ?? "")]
						.filter(Boolean)
						.join("  "),
				)
				.join("\n") || "No memory domains."
		);
	}

	const raw = await callConfiguredNativeTool(ctx, "memory.health_findings", {});
	const result = parseServerResponse(
		MemoryHealthFindingsSchema,
		raw,
		"The memory health response",
	);
	return ctx.json ? JSON.stringify(result, null, 2) : formatHealth(result);
}
