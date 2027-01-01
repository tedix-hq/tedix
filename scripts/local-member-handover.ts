import assert from "node:assert/strict";
import { withBearerToken } from "@tedix/api-client/adapters";
import {
	createLink,
	createORPCClient,
	getApiClient,
} from "@tedix/api-client/client";
import type { ApiContract } from "@tedix/api-contract/contracts/api";
import type { RouterContractClient } from "@tedix/api-contract/types";
import { runLocalPostgresSql } from "@tedix/db/test/local-postgres";
import { LOCAL_DEMO_TEAMMATES } from "../packages/auth/src/local-demo";
import { localCoreDatabaseUrl } from "./lib/local-core-postgres";
import { LOCAL_API_URL, LOCAL_OS_URL } from "./lib/local-ports";
import { memberHandover, ORG } from "./local-demo-pack-ids";

const [alex, maya] = LOCAL_DEMO_TEAMMATES;
const { workspaceId, taskId, scheduleId, connectionId, documents } =
	memberHandover;

function teammate(subject: string): RouterContractClient<ApiContract> {
	return createORPCClient(
		createLink({
			url: `${LOCAL_API_URL}/rpc`,
			getHeaders: withBearerToken(() => subject),
		}),
	);
}

/** Run against a disposable demo. The optional callback drives the same action in the browser. */
export async function verifyLocalMemberHandover(
	removeInBrowser?: () => Promise<void>,
) {
	const dbUrl = localCoreDatabaseUrl();
	assert(dbUrl, "The demo handover check needs the local Postgres URL");
	const admin = getApiClient<ApiContract>(`${LOCAL_OS_URL}/api`).members;
	const oldSession = teammate(alex.subject);
	const recipient = teammate(maya.subject);
	const target = { organizationId: ORG, memberId: alex.id };
	const openWorkspace = (client: RouterContractClient<ApiContract>) =>
		client.osWorkspaces.workspaces.get({ workspaceId });
	const preview = await admin.removalPreview(target);
	assert.deepEqual(preview.counts, {
		openTasks: 2,
		privateWorkspaces: 1,
		privateFiles: 2,
		tedis: 0,
		connections: 1,
		shareLinks: 2,
		repeatingTasks: 1,
	});
	assert.equal((await openWorkspace(oldSession)).workspace.name, "Stockroom");
	await assert.rejects(openWorkspace(recipient), { code: "NOT_FOUND" });
	const firstDocument = { outputId: documents[0]!.id };
	assert.equal(
		(await oldSession.osWorkspaces.outputs.get(firstDocument)).output.id,
		firstDocument.outputId,
	);
	await assert.rejects(recipient.osWorkspaces.outputs.get(firstDocument), {
		code: "NOT_FOUND",
	});

	if (removeInBrowser) {
		await removeInBrowser();
	} else {
		const removed = await admin.removeMember({
			...target,
			newOwnerMemberId: maya.id,
			reviewedInventory: preview.reviewedInventory,
		});
		assert.equal(removed.success, true);
		assert.equal(removed.providerSyncPending, false);
	}

	await assert.rejects(openWorkspace(oldSession), {
		code: "FORBIDDEN",
		message: "Organization membership is not active",
	});
	assert.equal((await openWorkspace(recipient)).workspace.name, "Stockroom");
	for (const { id, title, text } of documents) {
		const { output, currentRevision } =
			await recipient.osWorkspaces.outputs.get({ outputId: id });
		assert.equal(output.title, title);
		assert(JSON.stringify(currentRevision.content).includes(text));
	}
	for (const id of [taskId, scheduleId]) {
		const { workItem } = await recipient.workItems.getById({ id });
		assert.equal(workItem.accountableOwnerId, maya.id);
		assert.equal(workItem.executorId, maya.id);
		if (id === scheduleId) {
			assert(workItem.startAt, "The recurring task lost its next start");
			assert(workItem.metadata, "The recurring task lost its schedule");
			assert.deepEqual(workItem.metadata.repeats, {
				cron: "0 9 * * 1",
				timeZone: "UTC",
			});
			assert.equal(workItem.metadata.repeatsSetBy, maya.id);
		}
	}
	const [stored] = await runLocalPostgresSql(
		dbUrl,
		`SELECT
			(SELECT status FROM organization_members WHERE id = $1) AS status,
			(SELECT owner_user_id FROM os_workspaces WHERE id = $2) AS workspace_owner,
			(SELECT owner_user_id FROM connection_instances WHERE id = $3) AS connection_owner,
			(SELECT array_agg(created_by_id ORDER BY id) FROM os_share_links
			 WHERE id IN ($4, $5) AND revoked_at IS NULL) AS link_owners`,
		[
			alex.id,
			workspaceId,
			connectionId,
			...documents.map(({ linkId }) => linkId),
		],
	);
	assert.deepEqual(
		{ ...stored },
		{
			status: "left",
			workspace_owner: maya.subject,
			connection_owner: maya.id,
			link_owners: [maya.id, maya.id],
		},
	);
	console.log(
		"Member handover verified: Maya opened the private workspace, both documents and both tasks, including the schedule. Postgres confirms ownership of the workspace, links and connection. Alex's original session was refused.",
	);
}
