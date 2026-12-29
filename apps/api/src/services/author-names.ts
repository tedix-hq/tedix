import { listExternalAgentPrincipalsByIds } from "@tedix/db/queries/external-agent-identity/principal-reads";
import { getMembersByAnyUserId } from "@tedix/db/queries/member-reads";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import type { BaseContext } from "../rpc/context";

type Author = {
	authorType: "user" | "tedi" | "external_agent" | "system";
	authorId: string;
};

/** Names for the people, tedis and agents behind these ids, by id. */
export async function authorNames(
	context: Pick<BaseContext, "db">,
	organizationId: string,
	rows: readonly Author[],
) {
	const has = (type: Author["authorType"]) =>
		rows.some((row) => row.authorType === type);
	const [members, tedis, agents] = await Promise.all([
		getMembersByAnyUserId(context.db, organizationId, [
			...new Set(
				rows.flatMap(({ authorType, authorId }) =>
					authorType === "user" || authorType === "external_agent"
						? [authorId]
						: [],
				),
			),
		]),
		has("tedi") ? getTedisByOrganization(context.db, organizationId) : [],
		has("external_agent")
			? listExternalAgentPrincipalsByIds(context.db, {
					organizationId,
					principalIds: [
						...new Set(
							rows.flatMap(({ authorType, authorId }) =>
								authorType === "external_agent" ? [authorId] : [],
							),
						),
					],
				})
			: [],
	]);
	return new Map<string, string | null>([
		...[...members].map(
			([id, member]) => [id, member.name || member.email] as const,
		),
		...tedis.map((tedi) => [tedi.id, tedi.displayName || tedi.name] as const),
		...agents.map((agent) => [agent.id, agent.displayName] as const),
	]);
}
