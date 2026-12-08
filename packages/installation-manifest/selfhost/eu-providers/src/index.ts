import { WorkerEntrypoint } from "cloudflare:workers";
import { createEuAiBinding } from "@tedix/selfhost-providers/ai";
import {
	type AdapterContext,
	parseEuCatalog,
} from "@tedix/selfhost-providers/catalog";
import {
	createEuEmailBinding,
	type EuEmailMessage,
} from "@tedix/selfhost-providers/email";
import { createEuVectorIndex } from "@tedix/selfhost-providers/vector";

/**
 * Self-host stand-in for the Workers AI, Email and Vectorize bindings. A core
 * Worker's `env.AI.run(...)`, `env.EMAIL.send(...)` call arrives here over a
 * service binding. The EU provider catalog is the `EU_PROVIDER_CATALOG` var
 * (JSON); each entry's `credentialRef` names a secret on this Worker. A call
 * with no matching EU entry fails and sends nothing.
 */
type Env = Record<string, string | undefined> & {
	EU_PROVIDER_CATALOG?: string;
};

function context(env: Env): AdapterContext {
	return { catalog: parseEuCatalog(env.EU_PROVIDER_CATALOG), secrets: env };
}

export class Ai extends WorkerEntrypoint<Env> {
	run(model: string, body: Record<string, unknown>) {
		return createEuAiBinding(context(this.env)).run(model, body);
	}
}

export class Email extends WorkerEntrypoint<Env> {
	send(message: EuEmailMessage) {
		return createEuEmailBinding(context(this.env)).send(message);
	}
}

export class Vectors extends WorkerEntrypoint<Env> {
	upsert(
		vectors: Parameters<ReturnType<typeof createEuVectorIndex>["upsert"]>[0],
	) {
		return createEuVectorIndex(context(this.env)).upsert(vectors);
	}
	query(vector: number[], options?: { topK?: number }) {
		return createEuVectorIndex(context(this.env)).query(vector, options);
	}
}

export default {
	fetch: () => new Response("tedix EU providers", { status: 404 }),
};
