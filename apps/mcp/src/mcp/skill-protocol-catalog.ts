import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import {
	GetSkillParamsSchema,
	GetSkillResultSchema,
	ListSkillsParamsSchema,
	ListSkillsResultSchema,
	type McpSkillEntry,
} from "@tedix/mcp-shared/skills";
import { paginateSortedList } from "./list-pagination";
import type { ServerContext } from "./server-context";
import { mapWithConcurrency } from "./skill-cache";
import {
	renderSkillIndexEntry,
	SkillResourceLimitError,
	type SkillDocumentEntry,
} from "./skill-document";
import { skillSnapshotFingerprint } from "./skill-registration-snapshot";
import {
	readRenderedSkills,
	releaseRenderedSkillsRevalidate,
	renderedSkillsCacheKey,
	reserveRenderedSkillsRevalidate,
	writeRenderedSkills,
} from "./skill-snapshot-cache";

const SKILLS_LIST_PAGE_SIZE = 100;

/**
 * In-flight cap for the per-skill digest render (`renderSkillIndexEntry` runs a
 * SHA-256 over each skill body + every attached file). A serial loop over ~160
 * skills cost multiple seconds on every cache-MISS build — the residual behind
 * the slow `resources/list` that timed out delegated Code-Mode connects. Bounded
 * concurrency overlaps the Web Crypto work without the unbounded `Promise.all`
 * fan-out that "starves the isolate" (the reason the loop was serial).
 */
const SKILL_DIGEST_RENDER_CONCURRENCY = 8;

/** Register the Skills extension methods and return the paths they advertise. */
export async function registerSkillProtocolCatalog(
	agent: ServerContext,
	skillIndex: ReadonlyMap<string, SkillDocumentEntry>,
	uuidToToolId: Map<string, string>,
): Promise<ReadonlySet<string>> {
	// Render the snapshot into McpSkillEntry[] (SHA-256 over each skill body +
	// file), fronted by the rendered-skills cache so a warm build skips the whole
	// digest render. The render is a pure function of the snapshot + appSlug +
	// uuid→toolId map + render code, all captured in the key below, so a hit only
	// serves digests consistent with this request's resource-reads.
	const renderProtocolSkills = async (): Promise<McpSkillEntry[]> => {
		const rendered = await mapWithConcurrency(
			[...skillIndex.values()],
			SKILL_DIGEST_RENDER_CONCURRENCY,
			async (skill) => {
				try {
					return await renderSkillIndexEntry(
						skill,
						agent.appSlug ?? null,
						uuidToToolId,
					);
				} catch (error) {
					if (!(error instanceof SkillResourceLimitError)) throw error;
					console.warn(
						`[MCP] Omitting non-conforming skill ${skill.slug ?? skill.id}: ${error instanceof Error ? error.message : String(error)}`,
					);
					return null;
				}
			},
		);
		return rendered.filter((entry): entry is McpSkillEntry => entry !== null);
	};
	const renderKey = renderedSkillsCacheKey({
		// Bump when the manifest wire shape or emitted SKILL.md bytes change.
		fingerprint: `skills-manifest-v3:${skillSnapshotFingerprint(agent.env)}`,
		appSlug: agent.appSlug ?? "",
		skillRevisions: [...skillIndex.values()].map(
			(skill) => [skill.id, skill.revision ?? null] as const,
		),
		toolIdMap: [...uuidToToolId.entries()],
	});
	let protocolSkillEntries: McpSkillEntry[];
	let renderedHit: Awaited<ReturnType<typeof readRenderedSkills>> = null;
	try {
		renderedHit = await readRenderedSkills(renderKey);
	} catch {
		renderedHit = null;
	}
	if (renderedHit) {
		protocolSkillEntries = renderedHit.entries;
		// SWR: serve the cached render now, refresh once in the background.
		if (renderedHit.stale && reserveRenderedSkillsRevalidate(renderKey)) {
			agent.ctx.waitUntil(
				(async () => {
					try {
						await writeRenderedSkills(renderKey, await renderProtocolSkills());
					} catch (error) {
						console.warn(
							`[MCP] rendered-skills revalidate failed: ${error instanceof Error ? error.message : String(error)}`,
						);
					} finally {
						releaseRenderedSkillsRevalidate(renderKey);
					}
				})(),
			);
		}
	} else {
		protocolSkillEntries = await renderProtocolSkills();
		await writeRenderedSkills(renderKey, protocolSkillEntries);
	}
	const protocolSkillsByUri = new Map(
		protocolSkillEntries.map((entry) => [entry.uri, entry as McpSkillEntry]),
	);
	const protocolSkillPaths = new Set(
		protocolSkillEntries.map((entry) =>
			entry.uri.slice("skill://".length, -"/SKILL.md".length),
		),
	);
	// D1 read order can differ between isolates. Sort once for stable cursors.
	const sortedProtocolSkills = [...protocolSkillsByUri.values()].sort((a, b) =>
		a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0,
	);
	agent.server.server.setRequestHandler(
		"skills/list",
		{ params: ListSkillsParamsSchema, result: ListSkillsResultSchema },
		async ({ cursor }) => {
			const page = paginateSortedList(
				sortedProtocolSkills,
				cursor,
				"skills-after:",
				SKILLS_LIST_PAGE_SIZE,
				(skill) => skill.uri,
			);
			if (!page) {
				throw new ProtocolError(
					ProtocolErrorCode.InvalidParams,
					"Invalid params: unrecognized skills/list cursor",
				);
			}
			return {
				skills: page.items,
				...(page.nextCursor !== undefined
					? { nextCursor: page.nextCursor }
					: {}),
			};
		},
	);
	agent.server.server.setRequestHandler(
		"skills/get",
		{ params: GetSkillParamsSchema, result: GetSkillResultSchema },
		async ({ uri }) => {
			const skill = protocolSkillsByUri.get(uri);
			if (!skill) {
				throw new ProtocolError(
					ProtocolErrorCode.InvalidParams,
					`Unknown skill URI: ${uri}`,
				);
			}
			return { skill };
		},
	);
	return protocolSkillPaths;
}
