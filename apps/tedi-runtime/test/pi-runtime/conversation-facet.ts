import { PiConversationFixture } from "./conversation-fixture";
import { PiAdmissionParentFixture } from "./admission-parent-fixture";
import {
	readPrivateInferenceOrigin,
	requestInferenceOriginGuard,
	type RuntimeInferenceOrigin,
} from "../../src/runtime-inference-origin";
import { assertProviderDispatchReady } from "@tedix/workers-ai/gateway-transport";
import { Agent } from "agents";
import {
	LifecycleCapability,
	type LifecycleJobContext,
} from "agents/lifecycle";
import { RuntimeAdmissionDO } from "../../src/runtime-admission-do";
import type { FacetAdmissionResponse } from "../../src/pi-facet-admission";
class FacetWakeProbe extends LifecycleCapability {
	constructor(private readonly facet: ConversationFacet) {
		super("test-facet-wake");
	}
	get jobs() {
		return this.lifecycle.jobs;
	}
	async onJob({ job }: LifecycleJobContext) {
		if (job.fn === "wake-probe") {
			await this.facet.pendingToolApprovals();
		}
		if (job.fn === "wake-turn") {
			const { runId } = job.payload as { runId: string };
			const { result } = await this.facet.turn(runId);
			await this.jobs.push({
				id: "wake-followup",
				fn: "wake-witness",
				time: Date.now() + 60000,
				payload: { runId, text: result.assistantText },
			});
		}
	}
}

export class ConversationFacet extends PiConversationFixture {
	private readonly wakeProbe = new FacetWakeProbe(this);
	constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
		super(ctx, env);
		this.lifecycle?.use(this.wakeProbe);
	}
	protected override selectModelForTurn() {
		const selected = super.selectModelForTurn();
		const stream = selected.model.doStream.bind(selected.model);
		return {
			...selected,
			model: {
				...selected.model,
				doStream: async (options: Parameters<typeof stream>[0]) => {
					const guard = this.facetBeforeDispatch();
					const origin = readPrivateInferenceOrigin(guard);
					this.ctx.storage.kv.put("fixture:private-origin", origin);
					const mutation = this.ctx.storage.kv.get<string>(
						"fixture:origin-mutation",
					);
					const originalState = structuredClone(this.state);
					const keys = ["pi-admitted-operation:v1", "cf_agents_facet_name"];
					const originals = keys.map(
						(key) => [key, this.ctx.storage.kv.get(key)] as const,
					);
					const originalAdmission =
						origin?.kind === "accepted_native"
							? this.ctx.storage.sql
									.exec<{ record: string }>(
										"SELECT record FROM runtime_admission WHERE id=1",
									)
									.toArray()[0]?.record
							: undefined;
					const originalInput =
						origin?.kind === "accepted_native"
							? this.ctx.storage.sql
									.exec<{ input: string }>(
										"SELECT input FROM runtime_admission_identities WHERE run_id=?",
										origin.selected.accepted.runId,
									)
									.toArray()[0]?.input
							: undefined;
					if (mutation === "configuration")
						this.setState({ ...this.state, system: "changed after capture" });
					if (mutation === "journal")
						this.ctx.storage.kv.put("pi-admitted-operation:v1", {
							runId: "changed",
							operationId: "changed",
							sessionKey: "changed",
						});
					if (mutation === "input" && origin?.kind === "accepted_native")
						this.ctx.storage.sql.exec(
							"UPDATE runtime_admission_identities SET input=? WHERE run_id=?",
							"{}",
							origin.selected.accepted.runId,
						);
					if (mutation === "path")
						this.ctx.storage.kv.put("cf_agents_facet_name", "changed");
					if (mutation === "owner")
						this.setState({
							...this.state,
							aigMetadata: { orgId: "changed", tediId: "changed" },
						});
					if (mutation === "generation" && originalAdmission)
						this.ctx.storage.sql.exec(
							"UPDATE runtime_admission SET record=? WHERE id=1",
							JSON.stringify({
								...JSON.parse(originalAdmission),
								generation: 99,
							}),
						);
					if (mutation) {
						try {
							assertProviderDispatchReady(guard);
							this.ctx.storage.kv.put("fixture:origin-denial", {
								denied: false,
							});
						} catch (error) {
							const failure = error as {
								name: string;
								phase: string;
								providerRequestSent: boolean;
							};
							this.ctx.storage.kv.put("fixture:origin-denial", {
								denied: true,
								name: failure.name,
								phase: failure.phase,
								providerRequestSent: failure.providerRequestSent,
								scriptedSendsBefore: 0,
							});
						}
						this.setState(originalState);
						if (originalAdmission)
							this.ctx.storage.sql.exec(
								"UPDATE runtime_admission SET record=? WHERE id=1",
								originalAdmission,
							);
						for (const [key, value] of originals) {
							if (value === undefined) this.ctx.storage.kv.delete(key);
							else this.ctx.storage.kv.put(key, value);
						}
						if (
							originalInput !== undefined &&
							origin?.kind === "accepted_native"
						)
							this.ctx.storage.sql.exec(
								"UPDATE runtime_admission_identities SET input=? WHERE run_id=?",
								originalInput,
								origin.selected.accepted.runId,
							);
					}
					assertProviderDispatchReady(guard);
					return stream(options);
				},
			},
		};
	}
	async setOriginMutation(mutation: string) {
		this.ctx.storage.kv.put("fixture:origin-mutation", mutation);
	}
	async captureRecoveredOrigin() {
		await this.assertFacetRuntimeDispatch();
		return readPrivateInferenceOrigin(
			requestInferenceOriginGuard(this.facetBeforeDispatch()),
		);
	}
	async privateOriginProbe() {
		return {
			origin: this.ctx.storage.kv.get<RuntimeInferenceOrigin>(
				"fixture:private-origin",
			),
			denial: this.ctx.storage.kv.get("fixture:origin-denial"),
			stats: JSON.parse(await this.inspectFixture()).stats,
		};
	}

	async scheduleNativeTurn(runId: string, time: number) {
		await this.wakeProbe.jobs.push({
			id: "wake-turn",
			fn: "wake-turn",
			time,
			payload: { runId },
		});
	}
	async nativeFollowup() {
		const followup = this.wakeProbe.jobs.get("wake-followup");
		return JSON.stringify(
			followup ? { time: followup.time, payload: followup.payload } : null,
		);
	}
	async scheduleNativeProbe(time: number) {
		await this.wakeProbe.jobs.push({
			id: "wake-probe",
			fn: "wake-probe",
			time,
			payload: {},
		});
	}
	async makeNativeAlarmDue() {
		this.ctx.storage.sql.exec(
			"UPDATE cf_agents_jobs SET time=0 WHERE capability='test-facet-wake' AND id IN ('wake-turn', 'wake-probe')",
		);
	}
	protected override async facetAdmissionCustody(
		runId: string,
		sessionKey: string,
	): Promise<FacetAdmissionResponse> {
		const parent = (await Agent.prototype.parentAgent.call(
			this,
			PiAdmissionParentFixture,
		)) as unknown as PiAdmissionParentFixture;
		return parent.getFacetAdmissionCustody({
			className: "ConversationFacet",
			name: this.ctx.storage.kv.get<string>("cf_agents_facet_name")!,
			objectId: this.ctx.id.toString(),
			runId,
			sessionKey,
		});
	}
	async quarantineAdmission() {
		const adapter = new RuntimeAdmissionDO(this.ctx.storage, {
			tediId: "fixture-tedi",
			orgId: "fixture-org",
			objectId: this.ctx.id.toString(),
		});
		adapter.gate.quarantine({
			operationId: crypto.randomUUID(),
			expectedGeneration: adapter.read()!.generation,
			reason: "native fixture fence",
		});
	}
}
