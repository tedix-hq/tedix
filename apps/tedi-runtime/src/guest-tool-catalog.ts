import {
	GuestToolCatalogInputSchema,
	type GuestToolCatalog,
	type GuestToolRow,
} from "@tedix/api-contract/schemas/tedi-guest-turn";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import { asSchema, type ToolSet } from "ai";
import * as z from "zod";
import {
	discoveryRows,
	resolveCodeModeResultHandle,
} from "./code-mode-preflight-results";
import { guestNativeTools } from "./guest-native-tools";
import type { GuestTurnHost } from "./guest-turn-host";
import {
	guestToolsRefusal,
	NOT_A_PERSON,
	SHARED_WORKSPACE,
} from "./guest-turn-refusals";
import { errorText, guestLine } from "./guest-turn-text";
import { POPPY_AGENT_TOOL_CATALOG } from "./poppy-agent-tools";

const POPPY_NAMESPACE = "poppy";
const MAX_SKILLS = 50;
const MAX_NAMESPACES = 60;
const MAX_SEARCH_TOOLS = 10;

async function nativeToolRows(
	tools: ToolSet,
	input: { query?: string; describe?: string },
): Promise<GuestToolRow[]> {
	if (input.describe) {
		const definition = tools[input.describe];
		if (!definition?.execute) return [];
		return [
			{
				name: input.describe,
				description:
					typeof definition.description === "string"
						? definition.description
						: "",
				inputSchema: await asSchema(definition.inputSchema).jsonSchema,
			},
		];
	}
	const search = input.query?.toLowerCase();
	return Object.entries(tools).flatMap(([name, definition]) => {
		const description =
			typeof definition.description === "string" ? definition.description : "";
		return !search || `${name} ${description}`.toLowerCase().includes(search)
			? [{ name, description: guestLine(description) }]
			: [];
	});
}

function toolRow(row: unknown, withSchema: boolean): GuestToolRow[] {
	if (
		!isRecord(row) ||
		typeof row.callable !== "string" ||
		row.authorized === false ||
		row.kind === "skill"
	)
		return [];
	const annotations = isRecord(row.annotations) ? row.annotations : {};
	return [
		{
			name: row.callable,
			description: guestLine(row.description),
			...(annotations.readOnlyHint === true ? { readOnly: true } : {}),
			...(annotations.destructiveHint === true ? { destructive: true } : {}),
			...(withSchema && row.parameters !== undefined
				? { inputSchema: row.parameters }
				: {}),
		},
	];
}

function poppyToolRows(
	tools: ToolSet,
	input: { query?: string; describe?: string },
	withSchema: boolean,
): GuestToolRow[] {
	const available = new Set(Object.keys(tools));
	const query = input.query?.toLowerCase();
	return POPPY_AGENT_TOOL_CATALOG.filter((entry) =>
		available.has(entry.name),
	).flatMap((entry) => {
		const row: GuestToolRow = {
			name: entry.name,
			description: guestLine(entry.description),
			...(withSchema
				? { inputSchema: z.toJSONSchema(entry.inputSchema, { io: "input" }) }
				: {}),
		};
		if (input.describe) return entry.name === input.describe ? [row] : [];
		if (
			query &&
			!`${entry.name} ${entry.description}`.toLowerCase().includes(query)
		)
			return [];
		return [row];
	});
}

/** `{ namespace: toolCount }`, possibly wrapped or sent as JSON text. */
function namespaceCounts(
	value: unknown,
	depth = 0,
): GuestToolCatalog["namespaces"] {
	if (depth > 3) return [];
	if (typeof value === "string") {
		try {
			return namespaceCounts(JSON.parse(value), depth + 1);
		} catch {
			return [];
		}
	}
	if (!isRecord(value)) return [];
	const counts = Object.entries(value).filter(
		(entry): entry is [string, number] => typeof entry[1] === "number",
	);
	if (counts.length > 0)
		return counts
			.slice(0, MAX_NAMESPACES)
			.map(([name, tools]) => ({ name, tools }));
	for (const key of ["result", "data", "namespaces"]) {
		const found = namespaceCounts(value[key], depth + 1);
		if (found.length > 0) return found;
	}
	return [];
}

export async function guestToolCatalog(
	this: GuestTurnHost,
	raw: unknown,
): Promise<GuestToolCatalog> {
	const empty: GuestToolCatalog = { skills: [], namespaces: [], tools: [] };
	const parsed = GuestToolCatalogInputSchema.safeParse(raw);
	if (!parsed.success) return { ...empty, refusal: NOT_A_PERSON };
	const input = parsed.data;
	const refusal = guestToolsRefusal(input);
	if (refusal) return { ...empty, refusal };
	await this.ensureIdentity({
		tediId: input.tediId,
		orgId: input.organizationId,
	});
	const poppyTools = this.getPoppyAgentTools();
	const nativeTools = guestNativeTools(this, input);
	const readSkills = async (query?: string) => {
		const platform = await this.getPlatformClient();
		const list = await (query
			? platform?.findSkills(query, MAX_SEARCH_TOOLS)
			: platform?.listSkillsForTedi({ limit: MAX_SKILLS }));
		return (list?.entries ?? []).flatMap((entry) =>
			entry.slug
				? [
						{
							slug: entry.slug,
							title: guestLine(entry.title, 120),
							summary: guestLine(entry.summary ?? entry.description),
						},
					]
				: [],
		);
	};
	const search = input.describe ?? input.query;
	if (search) {
		const poppyRows = poppyToolRows(poppyTools, input, Boolean(input.describe));
		const [nativeRows, skills] = await Promise.all([
			nativeToolRows(nativeTools, input),
			input.describe ? [] : readSkills(search).catch(() => []),
		]);
		if (input.describe && nativeRows.length)
			return { ...empty, tools: nativeRows };
		// Connected tools run on the tedi's own accounts: private chats only.
		// The hosted Poppy identity is the tedi's own and stays available.
		if (input.othersCanOpen)
			return {
				...empty,
				skills,
				tools: [...nativeRows, ...poppyRows],
				refusal: SHARED_WORKSPACE,
			};
		const describe = input.describe;
		if (describe && (poppyRows.length || !describe.includes(".")))
			return { ...empty, tools: poppyRows };
		try {
			const mcp = await this.getMcpRuntime();
			if (!mcp) throw new Error("The tedi's tool connection is unavailable.");
			const options = { binding: null, resultAudience: "machine" } as const;
			const execute = (code: string) =>
				mcp.executeTool("tedix_mcp_code", { code }, options);
			// Search stays lightweight. Read only the exact tool's input schema,
			// then page it back if it exceeds the gateway's inline result budget.
			const result = describe
				? await execute(
						`async () => { const row = await discover.describe(${codeModeLiteral(describe)}); return [{ callable: row.callable, authorized: row.authorized, description: row.description, annotations: row.annotations, parameters: row.parameters }]; }`,
					)
				: await mcp.executeTool(
						"tedix_mcp_search_tools",
						{ query: search, limit: MAX_SEARCH_TOOLS },
						options,
					);
			const rows = discoveryRows(
				await resolveCodeModeResultHandle(result, execute),
			);
			if (!rows)
				throw new Error("The tool catalog response could not be read.");
			if (describe) {
				const [row] = rows;
				if (
					rows.length !== 1 ||
					!isRecord(row) ||
					row.callable !== describe ||
					typeof row.authorized !== "boolean"
				)
					throw new Error("The tool definition could not be read.");
				if (!row.authorized) return empty;
				if (!isRecord(row.parameters) && typeof row.parameters !== "boolean")
					throw new Error("The tool definition did not include a schema.");
			}
			const tools = rows.flatMap((row) => toolRow(row, Boolean(describe)));
			return {
				...empty,
				skills,
				tools: [...nativeRows, ...poppyRows, ...tools].slice(
					0,
					MAX_SEARCH_TOOLS,
				),
			};
		} catch (error) {
			return {
				...empty,
				skills,
				tools: [...nativeRows, ...poppyRows],
				refusal: describe
					? "The tedi could not look up the tool details. Check the exact name with env.tedi.list({ query }) or try again."
					: errorText(error),
			};
		}
	}
	const poppyCount = POPPY_AGENT_TOOL_CATALOG.filter(
		(entry) => poppyTools[entry.name],
	).length;
	const [skills, namespaces] = await Promise.all([
		readSkills().catch(() => []),
		input.othersCanOpen
			? []
			: this.getMcpRuntime()
					.then((mcp) =>
						mcp?.executeTool(
							"tedix_mcp_list_namespaces",
							{},
							{ binding: null, resultAudience: "machine" },
						),
					)
					.then((result) => namespaceCounts(result))
					.catch(() => []),
	]);
	return {
		skills,
		namespaces: [
			...Object.keys(nativeTools).map((name) => ({ name, tools: 1 })),
			...(poppyCount ? [{ name: POPPY_NAMESPACE, tools: poppyCount }] : []),
			...namespaces,
		],
		tools: [],
		...(input.othersCanOpen ? { refusal: SHARED_WORKSPACE } : {}),
	};
}
