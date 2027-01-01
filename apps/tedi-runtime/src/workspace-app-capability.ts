import { RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import type { AppRuntimeOperation } from "@tedix/api-contract/schemas/os-app-runtime";
import { appRuntimePermission } from "@tedix/api-contract/utils/app-runtime";
import type { verifyWorkspaceAppSession } from "@tedix/auth/workspace-app-session";
import {
	callRpc,
	RpcCallError,
	serviceBindingFetch,
} from "@tedix/api-client/internal";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type { WorkspaceAppHostEnv } from "./workspace-app-host-env";

type CapabilityProps = Awaited<ReturnType<typeof verifyWorkspaceAppSession>> & {
	token: string;
	callGrant?: string;
};

export const CAPABILITY_METHODS = new Set([
	"outputsRead",
	"outputVersions",
	"skillsRead",
	"workRead",
	"goalsRead",
	"workSetDueDate",
	"outputsPatch",
	"outputsWrite",
	"outputsNotice",
	"outputsSignoff",
	"skillsRun",
	"connectionsCall",
]);

export class AppConsole extends RpcTarget {
	#write: (
		level: string,
		message: string,
		timestamp: number,
		sequence: number,
	) => Promise<void>;
	constructor(
		write: (
			level: string,
			message: string,
			timestamp: number,
			sequence: number,
		) => Promise<void>,
	) {
		super();
		this.#write = write;
	}
	write(level: string, message: string, timestamp: number, sequence: number) {
		return this.#write(level, message, timestamp, sequence);
	}
}

/** Lets a call that fails still say that it changed the app's storage first. */
export class AppCallReport extends RpcTarget {
	storageChanged = false;
	changed() {
		this.storageChanged = true;
	}
}

export class AppReadCapability extends RpcTarget {
	#active = true;
	#endpoint: Service<WorkspaceAppCapability>;
	constructor(endpoint: Service<WorkspaceAppCapability>) {
		super();
		this.#endpoint = endpoint;
	}
	protected assertActive() {
		if (!this.#active) throw new Error("App capability expired");
	}
	close() {
		this.#active = false;
	}
	outputsRead(slot: string, args: unknown) {
		this.assertActive();
		return this.#endpoint.outputsRead(slot, args);
	}
	outputVersions(slot: string, args: unknown) {
		this.assertActive();
		return this.#endpoint.outputVersions(slot, args);
	}
	skillsRead(slot: string, args: unknown) {
		this.assertActive();
		return this.#endpoint.skillsRead(slot, args);
	}
	workRead(slot: string, args: unknown) {
		this.assertActive();
		return this.#endpoint.workRead(slot, args);
	}
	goalsRead(slot: string, args: unknown) {
		this.assertActive();
		return this.#endpoint.goalsRead(slot, args);
	}
}
export class AppBuildCapability extends AppReadCapability {
	#endpoint: Service<WorkspaceAppCapability>;
	constructor(endpoint: Service<WorkspaceAppCapability>) {
		super(endpoint);
		this.#endpoint = endpoint;
	}
	outputsPatch(slot: string, args: unknown) {
		this.assertActive();
		return this.#endpoint.outputsPatch(slot, args);
	}
	outputsWrite(slot: string, args: unknown) {
		this.assertActive();
		return this.#endpoint.outputsWrite(slot, args);
	}
	workSetDueDate(slot: string, args: unknown) {
		this.assertActive();
		return this.#endpoint.workSetDueDate(slot, args);
	}
	outputsNotice(slot: string, args: unknown) {
		this.assertActive();
		return this.#endpoint.outputsNotice(slot, args);
	}
	outputsSignoff(slot: string, args: unknown) {
		this.assertActive();
		return this.#endpoint.outputsSignoff(slot, args);
	}
	skillsRun(slot: string, args: unknown) {
		this.assertActive();
		return this.#endpoint.skillsRun(slot, args);
	}
	connectionsCall(slot: string, args: unknown) {
		this.assertActive();
		return this.#endpoint.connectionsCall(slot, args);
	}
}

export class WorkspaceAppCapability extends WorkerEntrypoint<
	WorkspaceAppHostEnv,
	CapabilityProps
> {
	async outputsRead(slot: string, args: unknown) {
		return this.#invoke("outputs.read", slot, args);
	}
	async outputVersions(slot: string, args: unknown) {
		return this.#invoke("outputs.versions", slot, args);
	}
	async skillsRead(slot: string, args: unknown) {
		return this.#invoke("skills.read", slot, args);
	}
	async workRead(slot: string, args: unknown) {
		return this.#invoke("work.read", slot, args);
	}
	async goalsRead(slot: string, args: unknown) {
		return this.#invoke("goals.read", slot, args);
	}
	async outputsPatch(slot: string, args: unknown) {
		return this.#invoke("outputs.patch", slot, args);
	}
	async outputsWrite(slot: string, args: unknown) {
		return this.#invoke("outputs.write", slot, args);
	}
	async workSetDueDate(slot: string, args: unknown) {
		return this.#invoke("work.setDueDate", slot, args);
	}
	async outputsNotice(slot: string, args: unknown) {
		return this.#invoke("outputs.notice", slot, args);
	}
	async outputsSignoff(slot: string, args: unknown) {
		return this.#invoke("outputs.signoff", slot, args);
	}
	async skillsRun(slot: string, args: unknown) {
		return this.#invoke("skills.run", slot, args);
	}
	async connectionsCall(slot: string, args: unknown) {
		return this.#invoke("connections.call", slot, args);
	}
	async #invoke(operation: AppRuntimeOperation, slot: string, args: unknown) {
		const props = this.ctx.props;
		if (
			Date.now() >= props.expiresAt * 1000 ||
			!appRuntimePermission({ ...props, operation, slot }).allowed
		)
			throw new Error("App capability denied");
		try {
			return await callRpc(
				["osAppRuntime", "capability"],
				{
					session: props.token,
					...(props.callGrant ? { callGrant: props.callGrant } : {}),
					operation,
					slot,
					args,
				},
				{
					apiUrl: "https://api",
					fetch: serviceBindingFetch(this.env.API_SERVICE),
					headers: {
						"X-Service-Binding": "true",
						"X-Tedix-Org-Id": props.organizationId,
					},
				},
			);
		} catch (error) {
			if (error instanceof RpcCallError) {
				const parsed = parseRpcErrorBody(error.detail);
				if (parsed?.code && parsed.message)
					throw new Error(`${parsed.code}: ${parsed.message}`);
			}
			throw error;
		}
	}
}

function parseRpcErrorBody(
	detail: string,
): { code?: string; message?: string } | null {
	try {
		const parsed = JSON.parse(detail) as Record<string, unknown>;
		const payload =
			parsed && typeof parsed.json === "object" && parsed.json !== null
				? (parsed.json as Record<string, unknown>)
				: parsed;
		return {
			code: typeof payload.code === "string" ? payload.code : undefined,
			message:
				typeof payload.message === "string" ? payload.message : undefined,
		};
	} catch {
		return null;
	}
}

export class WorkspaceAppTail extends WorkerEntrypoint<
	WorkspaceAppHostEnv,
	{
		organizationId: string;
		workspaceId: string;
		gadgetId: string;
		revisionId: string;
	}
> {
	async tail(events: TraceItem[]) {
		const host = durableObjectStubByName(
			this.env.WORKSPACE_APP_HOST,
			this.env,
			`${this.ctx.props.organizationId}:${this.ctx.props.workspaceId}`,
		);
		for (const event of events)
			await host.recordTail({
				...this.ctx.props,
				tailId: crypto.randomUUID(),
				traceTokens: event.logs
					.filter(
						(log) =>
							log.message[0] === "__tedix_app_trace__" &&
							typeof log.message[1] === "string",
					)
					.map((log) => log.message[1] as string),
				events: [
					{
						outcome: event.outcome,
						timestamp: event.eventTimestamp,
						truncated:
							event.truncated ||
							event.logs.length > 201 ||
							event.exceptions.length > 5,
						logs: event.logs
							.filter((log) => log.message[0] !== "__tedix_app_trace__")
							.slice(0, 200)
							.map((log) => ({
								level: log.level,
								timestamp: log.timestamp,
								message: JSON.stringify(log.message).slice(0, 2000),
							})),
						exceptions: event.exceptions.slice(0, 5).map((exception) => ({
							name: exception.name,
							message: exception.message.slice(0, 2000),
						})),
					},
				],
			});
	}
}
