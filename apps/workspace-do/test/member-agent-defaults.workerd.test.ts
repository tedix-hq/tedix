import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { DEFAULT_OS_USER_PREFERENCES } from "@tedix/api-contract/schemas/user-settings";
import { toolResults } from "./workspace-do-suite";
import { expect, test } from "vite-plus/test";
import {
	collectFrames,
	fixtureSql,
	ofType,
	openWorkspaceSocket,
	privateTo,
	seedCore,
	seedWorkspaceRows,
	workspace,
	coreSql,
} from "./storage-fence-setup";

test("only the opted-in member and organization can use personal chat, background and private learning defaults", async () => {
	await seedCore();
	const orgs = [crypto.randomUUID(), crypto.randomUUID()];
	const people = ["pine", "birch"];
	const pairs = orgs.flatMap((organizationId) =>
		people.map((actorId) => ({
			actorId,
			scope: { organizationId, workspaceId: crypto.randomUUID() },
		})),
	);
	await seedWorkspaceRows(pairs.map((pair) => pair.scope));
	const first = pairs[0]!;
	for (const organizationId of orgs)
		await fixtureSql(
			"INSERT INTO organizations (id, name, slug, type, metadata) VALUES (?, 'Test organization', ?, 'organization', '{}')",
			organizationId,
			organizationId,
		).run();
	await fixtureSql(
		"INSERT INTO user_configs (id, user_id, namespace, key, value, revision) VALUES ('prefs','canonical-pine','os.preferences',?,?,1)",
		first.scope.organizationId,
		JSON.stringify({
			...DEFAULT_OS_USER_PREFERENCES,
			autonomy: {
				routineChat: true,
				backgroundWork: true,
				privateLearning: true,
			},
		}),
	).run();
	for (const pair of pairs) {
		const { actorId, scope } = pair;
		await coreSql.batch([
			fixtureSql(
				"INSERT INTO organization_members (id, organization_id, user_id, email, role, status, kind) VALUES (?, ?, ?, ?, 'owner', 'active', 'human')",
				crypto.randomUUID(),
				scope.organizationId,
				`canonical-${actorId}`,
				`${actorId}@example.test`,
			),
			fixtureSql(signInIdentities({ [`canonical-${actorId}`]: actorId })),
			fixtureSql(
				"UPDATE os_workspaces SET highest_approval_mode='auto', created_by_kind='user', created_by_id=? WHERE id=?",
				actorId,
				scope.workspaceId,
			),
		]);
	}
	async function exercise(
		pair: typeof first,
		enabled: boolean,
		lesson: string,
	) {
		const { scope, actorId } = pair;
		const ws = workspace(scope);
		await fixtureSql(
			"UPDATE os_workspaces SET visibility='org', owner_user_id=NULL WHERE id=?",
			scope.workspaceId,
		).run();
		const socket = await openWorkspaceSocket(ws, scope, actorId);
		try {
			const client = collectFrames(socket, 10_000);
			const turnId = crypto.randomUUID();
			const beforeReads = await ws.webFetchCount(scope);
			const schedule = `env.chat.scheduleTask({text:"Summarize changes.", delayMinutes:60, repeatMinutes:60})`;
			await ws.scriptModel(scope, [
				{
					code: `export default async env => Promise.allSettled([env.web.fetch("https://example.com/prices"), ${schedule}])`,
				},
				{ text: "Done." },
			]);
			client.send({
				type: "send_turn",
				clientTurnId: turnId,
				text: "Schedule a summary.",
			});
			await client.got({ type: "turn.accepted", turnId });
			const receipt = client.frames.find(
				(frame) => frame.type === "turn.accepted" && frame.turnId === turnId,
			)!;
			const conversationId = String(receipt.conversationId);
			expect(await ws.awaitTurn(scope, turnId, 20_000)).toMatchObject(
				enabled ? { status: "finished" } : { waitingForApproval: true },
			);
			const events = await ws.readEvents(scope, { conversationId });
			expect(ofType(events, "turn.started")[0]).toMatchObject({
				memberChat: true,
			});
			const schedules = await ws.listPersonSchedules(scope, actorId);
			expect(await ws.webFetchCount(scope)).toBe(beforeReads + Number(enabled));
			if (enabled) {
				expect(schedules).toHaveLength(1);
				await ws.cancelPersonSchedule(scope, actorId, schedules[0]!.id);
			} else {
				expect(schedules).toHaveLength(0);
				expect(
					ofType(events, "approval.requested").map(
						(event) => event.reviewExplanation,
					),
				).toContainEqual(
					expect.stringMatching(
						/^Every hour, first time on .+: “Summarize changes\.” Ask every time: this background task requires review\.$/,
					),
				);
			}
			client.send({ type: "subscribe", conversationId, cursor: 0 });
			await client.got({
				type: "hello",
				approvalMode: {
					conversationId,
					highest: "auto",
					mode: enabled ? "ask_for_changes" : "ask_every_time",
					...(enabled ? { backgroundMode: "auto" } : {}),
				},
			});
			await privateTo(scope, actorId);
			const memoryTurn = crypto.randomUUID();
			client.send({
				type: "send_turn",
				clientTurnId: memoryTurn,
				text: `Remember for this workspace: ${lesson}`,
			});
			await client.got({ type: "turn.accepted", turnId: memoryTurn });
			const result = await ws.awaitTurn(scope, memoryTurn, 20_000);
			expect(result.text).toContain(
				enabled ? "Saved to workspace memory" : "waiting for your review",
			);
			expect((await ws.readBrief(scope, actorId)).memoryMode).toBe(
				enabled ? "automatic" : "manual",
			);
			if (enabled) {
				async function action(code: string) {
					await ws.scriptModel(scope, [{ code }, { text: "Done." }]);
					const id = crypto.randomUUID();
					client.send({
						type: "send_turn",
						clientTurnId: id,
						conversationId,
						text: "Check the task.",
					});
					await client.got({ type: "turn.accepted", turnId: id });
					// A held script waits for its person; stop it for the next step.
					if ((await ws.awaitTurn(scope, id, 20_000)).waitingForApproval)
						await ws.cancelTurn(scope, id);
					return (await ws.readEvents(scope, { conversationId })).filter(
						(event) => "turnId" in event && event.turnId === id,
					);
				}
				await action(
					"export default async env => ({capture: await env.memory.mode()})",
				);
				expect(await toolResults(ws, scope, conversationId)).toContain(
					"automatic",
				);
				await ws.scriptAccountReads(scope, [
					{ status: "approval_required", approvalId: crypto.randomUUID() },
				]);
				const held = await action(`export default async env => {
					return Promise.allSettled([
						env.accounts.write("source-1","write_folder",{folderKey:"folder-1"}),
						env.memory.review({revisionId:"test", decision:"approve"}),
					]);
				}`);
				expect(ofType(held, "approval.requested")).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							reason: expect.stringContaining("personal account"),
						}),
						expect.objectContaining({
							reviewExplanation: expect.stringContaining("every approval mode"),
						}),
					]),
				);
				await ws.setApprovalMode(scope, {
					userId: actorId,
					conversationId,
					mode: "ask_every_time",
				});
				const picked = await action(`export default env => ${schedule}`);
				expect(
					ofType(picked, "approval.requested")[0]?.reviewExplanation,
				).toEqual(
					expect.stringMatching(
						/^Every hour, first time on .+: “Summarize changes\.” Ask every time: this background task requires review\.$/,
					),
				);
				await fixtureSql(
					"UPDATE organizations SET metadata=? WHERE id=?",
					JSON.stringify({ workDelegation: { approvalMode: "read_only" } }),
					scope.organizationId,
				).run();
				const refused = await action(`export default env => ${schedule}`);
				expect(JSON.stringify(refused)).toContain("Read only is on");
				expect(await ws.listPersonSchedules(scope, actorId)).toEqual([]);
				await fixtureSql(
					"UPDATE organizations SET metadata='{}' WHERE id=?",
					scope.organizationId,
				).run();
				const denied = await ws.fetch(
					new Request("https://workspace.test/subscribe", {
						headers: {
							Upgrade: "websocket",
							"X-Workspace-Org": scope.organizationId,
							"X-Workspace-Id": scope.workspaceId,
							"X-Workspace-Actor-Id": "birch",
						},
					}),
				);
				expect(denied.status).toBe(403);
			}
		} finally {
			socket.close();
		}
	}
	for (const pair of pairs)
		await exercise(
			pair,
			pair === first,
			"release notes: Use bullet lists for release notes.",
		);
	await fixtureSql(
		"UPDATE user_configs SET value=?, revision=2 WHERE id='prefs'",
		JSON.stringify(DEFAULT_OS_USER_PREFERENCES),
	).run();
	// The first workspace already remembers the release notes lesson.
	await exercise(first, false, "meeting notes: Group action items by owner.");
}, 90_000);
