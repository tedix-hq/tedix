import { z } from "zod";
import { errorText } from "./format-trace-inspect";
import {
	type GatewayProjectionClient,
	readGatewayProjection,
	runGatewayCode,
} from "./gateway-projection";
import { parseServerResponse } from "./server-response";
import { stripControlChars } from "./terminal";

const tediPageSize = 8;
const tediPage = z.object({
	tedis: z.array(
		z.object({
			id: z.string(),
			name: z.string(),
			domains: z.array(
				z.object({
					domainName: z.string(),
					expertiseLevel: z.string(),
					factCount: z.number(),
				}),
			),
		}),
	),
	hasMore: z.boolean(),
});

const workPage = z.object({
	data: z.array(
		z.object({
			id: z.string(),
			orgId: z.string(),
			title: z.string(),
			accountableOwnerId: z.string().nullish(),
			accountableOwnerType: z.string().nullish(),
		}),
	),
});

const memberPage = z.object({
	data: z.array(
		z.object({
			id: z.string(),
			userId: z.string().nullish(),
			descopeUserId: z.string().nullish(),
			name: z.string().nullish(),
		}),
	),
});

type Evidence =
	| { kind: "memory"; domain: string; level: string; factCount: number }
	| { kind: "completed-work"; workItemId: string; title: string };

interface Match {
	kind: "tedi" | "person";
	id: string;
	name: string;
	evidence: Evidence[];
}

async function findTedis(client: GatewayProjectionClient, topic: string) {
	const matches = new Map<string, Match>();
	for (let offset = 0; ; offset += tediPageSize) {
		// Read the profiles without a domain argument. The domain filter on the
		// per-tedi endpoint can create a domain for an unknown name.
		const raw = await runGatewayCode(
			client,
			`async () => {
				const topic = ${JSON.stringify(topic.toLowerCase())};
				const page = await tedis.list_tedis(${JSON.stringify({
					offset,
					limit: tediPageSize,
					_fields: ["data.id", "data.name", "pagination.hasMore"],
				})});
				const profiles = await Promise.all(page.data.map(async ({id, name}) => {
					const { expertise } = await memory.expertise_memory_graph({
						tediId: id,
						_fields: ["expertise.domainName", "expertise.expertiseLevel", "expertise.factCount"],
					});
					const domains = expertise.filter((row) =>
						row.factCount > 0 && row.domainName?.toLowerCase().includes(topic));
					return { id, name, domains };
				}));
				return { tedis: profiles, hasMore: page.pagination.hasMore };
			}`,
		);
		const page = parseServerResponse(tediPage, raw, "The tedi expertise page");
		for (const { id, name, domains } of page.tedis) {
			matches.set(id, {
				kind: "tedi",
				id,
				name,
				evidence: domains.map((row) => ({
					kind: "memory",
					domain: row.domainName,
					level: row.expertiseLevel,
					factCount: row.factCount,
				})),
			});
		}
		if (!page.hasMore) return matches;
	}
}

async function findCompletedWork(
	client: GatewayProjectionClient,
	topic: string,
) {
	const raw = await readGatewayProjection(client, "work.list_work_items", {
		titleContains: topic,
		disposition: "completed",
		sortBy: "completion",
		limit: 25,
		_fields: [
			"data.id",
			"data.orgId",
			"data.title",
			"data.accountableOwnerId",
			"data.accountableOwnerType",
		],
	});
	return parseServerResponse(workPage, raw, "The completed Work page").data;
}

async function readPersonNames(
	client: GatewayProjectionClient,
	organizationId: string,
) {
	// Member names are optional display information. Work retains the contact ID
	// even when the caller's credential cannot read the member directory.
	try {
		const raw = await readGatewayProjection(
			client,
			"organizations.list_members",
			{
				organizationId,
				status: "active",
				limit: 100,
				_fields: ["data.id", "data.userId", "data.descopeUserId", "data.name"],
			},
		);
		const { data } = parseServerResponse(
			memberPage,
			raw,
			"The member directory",
		);
		const names = new Map<string, string>();
		for (const member of data) {
			if (!member.name) continue;
			for (const id of [member.id, member.userId, member.descopeUserId]) {
				if (id) names.set(id, member.name);
			}
		}
		return names;
	} catch {
		return new Map<string, string>();
	}
}

function oneLine(text: string): string {
	return stripControlChars(text).replace(/\s+/g, " ").trim();
}

function renderEvidence(evidence: Evidence): string {
	if (evidence.kind === "completed-work") {
		return `Owned completed Work “${oneLine(evidence.title)}” (/work/items/${oneLine(evidence.workItemId)})`;
	}
	const facts = evidence.factCount === 1 ? "fact" : "facts";
	return `Memory domain “${oneLine(evidence.domain)}”, ${oneLine(evidence.level)} (${evidence.factCount} ${facts})`;
}

export async function runMemoryExpertise(ctx: {
	client: GatewayProjectionClient;
	json: boolean;
	positionals: string[];
}): Promise<number> {
	const [verb, rawTopic, ...extra] = ctx.positionals;
	const topic = rawTopic?.trim();
	if (verb !== "expertise" || !topic || topic.length > 200 || extra.length) {
		console.error('Usage: tedix memory expertise "<topic>" [--json]');
		return 2;
	}

	try {
		const [tedis, work] = await Promise.all([
			findTedis(ctx.client, topic),
			findCompletedWork(ctx.client, topic),
		]);
		const people = new Map<string, Match>();
		const personWork = work.find(
			(item) => item.accountableOwnerType === "user",
		);
		const names =
			personWork && (await readPersonNames(ctx.client, personWork.orgId));
		for (const item of work) {
			const id = item.accountableOwnerId;
			const kind = item.accountableOwnerType;
			if (!id || (kind !== "user" && kind !== "tedi")) continue;
			if (kind === "user" && !people.has(id)) {
				people.set(id, {
					kind: "person",
					id,
					name: names?.get(id) ?? id,
					evidence: [],
				});
			}
			const match = kind === "tedi" ? tedis.get(id) : people.get(id);
			match?.evidence.push({
				kind: "completed-work",
				workItemId: item.id,
				title: item.title,
			});
		}
		const matches = [...tedis.values(), ...people.values()].filter(
			(match) => match.evidence.length > 0,
		);
		if (ctx.json) console.log(JSON.stringify({ topic, matches }, null, 2));
		else if (!matches.length)
			console.log(`No expertise evidence found for “${oneLine(topic)}”.`);
		else {
			for (const match of matches) {
				console.log(`${oneLine(match.name)} (${match.kind})`);
				for (const evidence of match.evidence) {
					console.log(`  - ${renderEvidence(evidence)}`);
				}
			}
		}
		return 0;
	} catch (error) {
		console.error(errorText(error));
		return 1;
	}
}
