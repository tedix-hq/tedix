import { ConversationFacet } from "./conversation-facet";
import { Agent } from "agents";
import { RuntimeAdmissionDO } from "../../src/runtime-admission-do";
import type { FacetAdmissionResponse } from "../../src/pi-facet-admission";
export class PiAdmissionParentFixture extends Agent {
	protected override async onBeforeFacetLifecycleAlarm() {
		if (this.ctx.storage.kv.get("fixture:unselected")) return;
		if (this.admission().read()?.state !== "active")
			throw new Error("fixture root alarm admission denied");
	}
	private existingChild() {
		const row = this.ctx.storage.sql
			.exec<{ identity_name: string }>(
				"SELECT identity_name FROM cf_agents_sub_agents WHERE class='ConversationFacet' AND name='admitted'",
			)
			.toArray()[0];
		if (!row) throw new Error("missing existing child");
		const exports = this.ctx.exports as unknown as {
			ConversationFacet: DurableObjectClass;
			PiAdmissionParentFixture: DurableObjectNamespace;
		};
		return this.ctx.facets.get<ConversationFacet>(
			"ConversationFacet\0admitted",
			() => ({
				class: exports.ConversationFacet,
				id: exports.PiAdmissionParentFixture.idFromName(row.identity_name),
			}),
		);
	}
	async beginNativeApproval(runId: string) {
		await this.admission().beginAcceptedTurn({
			runId,
			sessionKey: "fixture-session",
			principalId: "fixture-principal",
			input: { text: `input ${runId}` },
			expectedGeneration: this.admission().read()!.generation,
		});
		const child = this.existingChild();
		await child.setup("tool");
		this.ctx.waitUntil(
			child
				.turn(runId, { approval: true })
				.then(async () => {
					await this.ctx.storage.put("native-approval-finished", true);
				})
				.catch(async (error: unknown) => {
					await this.ctx.storage.put(
						"native-approval-interrupted",
						String(error),
					);
				}),
		);
	}
	async nativeApprovals() {
		return this.existingChild().pendingToolApprovals();
	}
	async nativeFollowup() {
		return this.existingChild().nativeFollowup();
	}
	async approveNative(approvalId: string) {
		return this.existingChild().resolveToolApproval({
			approvalId,
			approved: true,
			userId: "fixture-user",
		});
	}
	async scheduleNativeProbe(time: number) {
		await this.existingChild().scheduleNativeProbe(time);
		return this.alarmAddress();
	}
	async makeNativeAlarmDue() {
		await this.existingChild().makeNativeAlarmDue();
	}
	async scheduleNativeTurn(runId: string, time: number) {
		await this.admission().beginAcceptedTurn({
			runId,
			sessionKey: "fixture-session",
			principalId: "fixture-principal",
			input: { text: `input ${runId}` },
			expectedGeneration: this.admission().read()!.generation,
		});
		await this.existingChild().scheduleNativeTurn(runId, time);
		return this.alarmAddress();
	}
	async alarmAddress() {
		const row = this.ctx.storage.sql
			.exec<{ identity_name: string }>(
				"SELECT identity_name FROM cf_agents_sub_agents WHERE class='ConversationFacet' AND name='admitted'",
			)
			.toArray()[0];
		if (!row) throw new Error("missing existing child");
		return {
			ownerPath: [
				...this.selfPath,
				{ className: "ConversationFacet", name: "admitted" },
			],
			identityName: row.identity_name,
		};
	}
	private admission() {
		return new RuntimeAdmissionDO(this.ctx.storage, {
			tediId: "fixture-tedi",
			orgId: "fixture-org",
			objectId: this.ctx.id.toString(),
		});
	}
	async admittedTurn(runId: string) {
		const adapter = this.admission();
		if (!adapter.read()) {
			this.setState({ tediId: "fixture-tedi", orgId: "fixture-org" });
			adapter.gate.initialize({
				operationId: "fixture-bootstrap",
				state: "active",
				evidence: await adapter.prepareEvidence("initialize"),
			});
		}
		await adapter.beginAcceptedTurn({
			runId,
			sessionKey: "fixture-session",
			principalId: "fixture-principal",
			input: { text: `input ${runId}` },
			expectedGeneration: adapter.read()!.generation,
		});
		return (await this.dynamicAgents.get(ConversationFacet, "admitted")).turn(
			runId,
		);
	}
	async unselectedTurn(runId: string) {
		this.ctx.storage.kv.put("fixture:unselected", true);
		return (await this.dynamicAgents.get(ConversationFacet, "admitted")).turn(
			runId,
		);
	}
	async captureRecoveredOrigin() {
		return (
			await this.dynamicAgents.get(ConversationFacet, "admitted")
		).captureRecoveredOrigin();
	}
	async setOriginMutation(mutation: string) {
		await (
			await this.dynamicAgents.get(ConversationFacet, "admitted")
		).setOriginMutation(mutation);
	}
	async privateOriginProbe() {
		return this.existingChild().privateOriginProbe();
	}
	async admittedInspect() {
		return this.existingChild().inspectFixture();
	}
	async quarantineChild() {
		return (
			await this.dynamicAgents.get(ConversationFacet, "admitted")
		).quarantineAdmission();
	}
	async quarantineParent() {
		const a = this.admission();
		a.gate.quarantine({
			operationId: crypto.randomUUID(),
			expectedGeneration: a.read()!.generation,
			reason: "fixture parent fence",
		});
	}
	async getFacetAdmissionCustody(input: {
		className: string;
		name: string;
		objectId: string;
		runId: string;
		sessionKey: string;
	}): Promise<FacetAdmissionResponse> {
		const adapter = this.admission();
		const accepted = this.ctx.storage.kv.get("fixture:unselected")
			? undefined
			: await adapter.assertAcceptedTurn({
					runId: input.runId,
					sessionKey: input.sessionKey,
					principalId: "fixture-principal",
				});
		const row = this.ctx.storage.sql
			.exec<{ identity_name: string }>(
				"SELECT identity_name FROM cf_agents_sub_agents WHERE class=? AND name=?",
				input.className,
				input.name,
			)
			.toArray()[0];
		const ns = (
			this.ctx.exports as unknown as {
				PiAdmissionParentFixture: DurableObjectNamespace;
			}
		).PiAdmissionParentFixture;
		if (
			input.className !== "ConversationFacet" ||
			!row ||
			ns.idFromName(row.identity_name).toString() !== input.objectId
		)
			throw new Error("unregistered child custody");
		if (!accepted)
			return {
				enabled: false,
				root: {
					owner: adapter.owner,
					objectName: this.name,
					className: "AgentTediDO",
					path: [],
					generation: 0,
				},
				custody: {
					parentPath: [...this.selfPath],
					facetName: input.name,
					identityName: row.identity_name,
					objectId: input.objectId,
				},
			};
		return {
			root: {
				owner: adapter.owner,
				objectName: this.name,
				className: "AgentTediDO",
				path: [],
				generation: accepted.generation,
				accepted,
			},
			enabled: true,
			owner: {
				tediId: "fixture-tedi",
				orgId: "fixture-org",
				objectId: input.objectId,
			},
			parentGeneration: adapter.read()!.generation,
			principalId: "fixture-principal",
			custody: {
				parentPath: [...this.selfPath],
				facetName: input.name,
				identityName: row.identity_name,
				objectId: input.objectId,
			},
		};
	}
}
