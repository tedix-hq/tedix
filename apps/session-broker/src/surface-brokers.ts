import { WorkerEntrypoint } from "cloudflare:workers";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import {
	assertSessionBrokerIntent,
	buildSessionBrokerAuthorizeUrl,
	type CreateSessionBrokerIntentInput,
	type CreateSessionBrokerIntentResult,
	type ExchangeSessionBrokerCodeInput,
	SESSION_BROKER_CALLBACK_PATHS,
	SESSION_BROKER_INTENT_TTL_SECONDS,
	type SessionBrokerExchangeResult,
	type SessionBrokerSurface,
} from "@tedix/auth/session-broker";
import { brokerOrigins } from "./broker-response";
import { assertFreshCustomHost, customSessionLink } from "./custom-host";
import type { BrokerEnv } from "./env";
import { digestReference, randomReference } from "./references";

async function createIntentForSurface(
	env: BrokerEnv,
	surface: SessionBrokerSurface,
	input: CreateSessionBrokerIntentInput,
): Promise<CreateSessionBrokerIntentResult> {
	const issuedAt = Math.floor(Date.now() / 1000);
	const intentId = randomReference();
	const intent = assertSessionBrokerIntent(
		{
			...input,
			callbackPath: SESSION_BROKER_CALLBACK_PATHS[surface],
			expiresAt: issuedAt + SESSION_BROKER_INTENT_TTL_SECONDS,
			intentId,
			issuedAt,
			surface,
			version: 1,
		},
		issuedAt,
		brokerOrigins(env).osOrigin,
	);
	await assertFreshCustomHost(env.API_SERVICE, intent);
	const created = await durableObjectStubByName(
		env.SESSION_INTENTS,
		env,
		intentId,
	).initialize(intent);
	if (!created) throw new Error("Session broker intent collision");
	return {
		authorizeUrl: buildSessionBrokerAuthorizeUrl(
			intentId,
			brokerOrigins(env).brokerOrigin,
		),
		expiresAt: intent.expiresAt,
		intentId,
	};
}

async function exchangeCodeForSurface(
	env: BrokerEnv,
	surface: SessionBrokerSurface,
	input: ExchangeSessionBrokerCodeInput,
): Promise<SessionBrokerExchangeResult> {
	const codeHash = await digestReference(input.code);
	const result = await durableObjectStubByName(
		env.SESSION_INTENTS,
		env,
		input.intentId,
	).exchange(input, surface, codeHash);
	if (!result) throw new Error("Session broker code rejected");
	return result;
}

abstract class SurfaceSessionBroker extends WorkerEntrypoint<BrokerEnv> {
	protected abstract readonly surface: SessionBrokerSurface;

	createIntent(
		input: CreateSessionBrokerIntentInput,
	): Promise<CreateSessionBrokerIntentResult> {
		return createIntentForSurface(this.env, this.surface, input);
	}

	exchangeCode(
		input: ExchangeSessionBrokerCodeInput,
	): Promise<SessionBrokerExchangeResult> {
		return exchangeCodeForSurface(this.env, this.surface, input);
	}
}

export class OsSessionBroker extends SurfaceSessionBroker {
	protected readonly surface = "os" as const;

	async customSessionActive(origin: string, token: string): Promise<boolean> {
		const link = await customSessionLink(this.env, origin, token);
		const family = await link.customSessionFamily();
		if (!family) return false;
		return durableObjectStubByName(
			this.env.SESSION_ROTATION,
			this.env,
			family,
		).customSessionsActive();
	}
}

export class DocsSessionBroker extends SurfaceSessionBroker {
	protected readonly surface = "docs" as const;
}

export class CliSessionBroker extends SurfaceSessionBroker {
	protected readonly surface = "cli" as const;
}

export class CmsSessionBroker extends SurfaceSessionBroker {
	protected readonly surface = "cms" as const;
}
