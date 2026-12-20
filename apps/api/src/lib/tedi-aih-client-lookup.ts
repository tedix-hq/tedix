import {
	type McpServerClientRecord,
	searchDescopeMcpServerClients,
} from "@tedix/auth/aih-client";
import type { AihEnv } from "@tedix/auth/aih-config";
import { getManagementClient } from "@tedix/auth/client";
import {
	ATTR_ENTITY_TYPE,
	ATTR_TEDI_ID,
	buildTediLoginId,
	ENTITY_TYPE_TEDI,
} from "@tedix/auth/tedi-identity";

export type TediAihClientIdentity = {
	id: string;
	name: string;
	slug: string;
	descopeUserId?: string | null;
	mcpCapabilityProfile?: string | null;
};

type DescopeSubjectRecord = {
	userId?: string;
	loginIds?: string[];
	customAttributes?: Record<string, unknown>;
};

export interface TediDescopeSubjectAttestation {
	source: "descope_management_api";
	subjectId: string;
	subjectIdMatches: boolean;
	expectedLoginId: string;
	loginIdPresent: boolean;
	entityTypeMatches: boolean;
	tediIdMatches: boolean;
	verified: boolean;
	checkedAt: string;
}

export async function attestTediDescopeSubject(
	env: AihEnv,
	tedi: TediAihClientIdentity,
): Promise<TediDescopeSubjectAttestation> {
	const expectedSubjectId = tedi.descopeUserId?.trim() ?? "";
	const expectedLoginId = buildTediLoginId(tedi.slug);
	let subject: DescopeSubjectRecord | null = null;
	if (expectedSubjectId) {
		const response =
			await getManagementClient(env).management.user.loadByUserId(
				expectedSubjectId,
			);
		if (response.ok && response.data) {
			subject = response.data as DescopeSubjectRecord;
		}
	}

	const subjectId = subject?.userId ?? expectedSubjectId;
	const subjectIdMatches =
		Boolean(expectedSubjectId) && subject?.userId === expectedSubjectId;
	const loginIdPresent = subject?.loginIds?.includes(expectedLoginId) ?? false;
	const entityTypeMatches =
		subject?.customAttributes?.[ATTR_ENTITY_TYPE] === ENTITY_TYPE_TEDI;
	const tediIdMatches = subject?.customAttributes?.[ATTR_TEDI_ID] === tedi.id;
	return {
		source: "descope_management_api",
		subjectId,
		subjectIdMatches,
		expectedLoginId,
		loginIdPresent,
		entityTypeMatches,
		tediIdMatches,
		verified:
			subjectIdMatches && loginIdPresent && entityTypeMatches && tediIdMatches,
		checkedAt: new Date().toISOString(),
	};
}

export function getTediClientName(
	tedi: Pick<TediAihClientIdentity, "id" | "slug">,
): string {
	return `tedi:${tedi.slug}:${tedi.id}`;
}

export async function findExistingTediClient(params: {
	env: AihEnv;
	mcpServerId: string;
	tedi: TediAihClientIdentity;
}): Promise<McpServerClientRecord | undefined> {
	const clientName = getTediClientName(params.tedi);
	const clientsByName = await searchDescopeMcpServerClients(params.env, {
		mcpServerId: params.mcpServerId,
		name: clientName,
	});
	return clientsByName.find((client) => client.name === clientName);
}

export function getClientId(client: McpServerClientRecord): string | null {
	return client.clientId ?? client.client_id ?? null;
}
