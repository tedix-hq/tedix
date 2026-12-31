import assert from "node:assert/strict";
import { withBearerToken } from "@tedix/api-client/adapters";
import { createLink, createORPCClient } from "@tedix/api-client/client";
import type { ApiContract } from "@tedix/api-contract/contracts/api";
import type { RouterContractClient } from "@tedix/api-contract/types";
import {
	LOCAL_DEMO_TEAMMATES,
	LOCAL_DEMO_TOKEN,
} from "../packages/auth/src/local-demo";
import { uid } from "../apps/os/dev/demo-pack";
import { LOCAL_API_URL, LOCAL_OS_URL } from "./lib/local-ports";
import { ORG } from "./local-demo-pack-ids";

function client(token: string): RouterContractClient<ApiContract> {
	return createORPCClient(
		createLink({
			url: `${LOCAL_API_URL}/rpc`,
			getHeaders: withBearerToken(() => token),
		}),
	);
}

export async function tryTeamQuestion() {
	const owner = client(LOCAL_DEMO_TOKEN);
	const members = await owner.members.listMembers({
		organizationId: ORG,
		limit: 100,
		offset: 0,
	});
	const [alex, maya] = LOCAL_DEMO_TEAMMATES;
	for (const person of LOCAL_DEMO_TEAMMATES)
		assert(
			members.data.some(
				(member) => member.userId === person.id && member.status === "active",
			),
			`Start bun run-local --demo to include ${person.name}.`,
		);
	const groupId = crypto.randomUUID();
	await owner.workInteractions.create({
		workItemId: uid(172, 7),
		kind: "question",
		subject: "Which document should we check first?",
		reason:
			"We need to reconcile the missing units before requesting a credit.",
		prompt: "Which document would you compare with the invoice and why?",
		requestedFrom: { type: "user", id: alex.id },
		questionGroup: { id: groupId, additionalUserIds: [maya.id] },
	});

	for (const [person, body] of [
		[alex, "The packing list shows what the supplier shipped."],
		[maya, "The signed receipt shows what arrived."],
	] as const) {
		const recipient = client(person.subject).workInteractions;
		const inbox = await recipient.listInbox({ states: ["open"] });
		const questions = inbox.data.filter(
			({ request }) => request.metadata.questionGroupId === groupId,
		);
		assert.equal(
			questions.length,
			1,
			`${person.name} should have one open question`,
		);
		const { request } = questions[0]!;
		assert.equal(request.requestedFromId, person.id);
		await recipient.respond({
			requestId: request.id,
			expectedRequestVersion: request.version,
			responseKind: "answer",
			body,
			resolvesRequest: true,
		});
		const record = await owner.workInteractions.get({ requestId: request.id });
		assert.equal(record.resolvingResponse?.respondedById, person.id);
		assert.equal(record.resolvingResponse.body, body);
		console.log(`${person.name}: ${body}`);
	}
	const { questionGroup } = await owner.workInteractions.get({
		requestId: groupId,
	});
	assert.equal(
		questionGroup?.recipients.filter((row) => row.hasReplied).length,
		2,
	);
	console.log(
		`Open the replies as Local Owner: ${LOCAL_OS_URL}/work/interactions/${groupId}`,
	);
}

if (import.meta.main) await tryTeamQuestion();
