import {
	decryptTediSecret,
	encryptTediSecret,
} from "@tedix/db/utils/secrets-encryption";
import type { DoSqlRunner } from "./brain-bridge-do";
import type { SessionObjectiveAccess } from "./session-objective-store-do";

type Owner = Pick<SessionObjectiveAccess, "orgId" | "tediId">;
type Storage = DoSqlRunner & Pick<DurableObjectStorage, "transactionSync">;

/** Recovery data for the trusted owner control path. */
interface TelegramSecretCheckpoint {
	revision: number;
	ciphertext: string;
}

function deny(
	reason:
		| "wrong_owner"
		| "invalid_entitlement"
		| "expired_entitlement"
		| "stale_entitlement"
		| "revision_conflict"
		| "invalid_secret"
		| "encryption_failed"
		| "decryption_failed",
): never {
	throw new Error(`Telegram secret access denied: ${reason}`);
}

/**
 * Owner-local storage for TELEGRAM_BOT_TOKEN only. The runtime supplies the
 * bound owner, verified access and existing Secrets Store key window. This
 * pilot has no public transport or shared projection.
 */
export class DoTelegramSecretStore {
	private readonly owner: Owner;

	constructor(
		private readonly storage: Storage,
		owner: Owner,
		private readonly masterKeys: string,
	) {
		this.owner = { ...owner };
		storage.transactionSync(() => {
			storage.sql`
				CREATE TABLE IF NOT EXISTS agent_telegram_secret (
					id INTEGER PRIMARY KEY CHECK (id = 1),
					org_id TEXT NOT NULL,
					tedi_id TEXT NOT NULL,
					entitlement_epoch INTEGER NOT NULL,
					revision INTEGER NOT NULL DEFAULT 0,
					ciphertext TEXT
				)
			`;
			storage.sql`
				INSERT OR IGNORE INTO agent_telegram_secret
					(id, org_id, tedi_id, entitlement_epoch)
				VALUES (1, ${owner.orgId}, ${owner.tediId}, 0)
			`;
			const [bound] = storage.sql<{ org_id: string; tedi_id: string }>`
				SELECT org_id, tedi_id FROM agent_telegram_secret WHERE id = 1
			`;
			this.assertOwner({ orgId: bound!.org_id, tediId: bound!.tedi_id });
		});
	}

	private assertOwner(owner: Owner): void {
		if (owner.orgId !== this.owner.orgId || owner.tediId !== this.owner.tediId)
			deny("wrong_owner");
	}

	raiseEntitlementFloor(owner: Owner, epoch: number): void {
		this.assertOwner(owner);
		if (!Number.isSafeInteger(epoch) || epoch < 0) deny("invalid_entitlement");
		this.storage.sql`
			UPDATE agent_telegram_secret
			SET entitlement_epoch = MAX(entitlement_epoch, ${epoch}) WHERE id = 1
		`;
	}

	private admit(access: SessionObjectiveAccess): void {
		this.assertOwner(access);
		const { entitlementEpoch, entitlementExpiresAt } = access;
		if (
			!Number.isSafeInteger(entitlementEpoch) ||
			entitlementEpoch < 0 ||
			!Number.isSafeInteger(entitlementExpiresAt)
		)
			deny("invalid_entitlement");
		if (entitlementExpiresAt <= Date.now()) deny("expired_entitlement");
		const [row] = this.storage.sql<{ entitlement_epoch: number }>`
			SELECT entitlement_epoch FROM agent_telegram_secret WHERE id = 1
		`;
		if (entitlementEpoch < row!.entitlement_epoch) deny("stale_entitlement");
		if (entitlementEpoch > row!.entitlement_epoch)
			this.raiseEntitlementFloor(access, entitlementEpoch);
	}

	private scope(revision: number): string {
		return JSON.stringify([
			"owner-local-telegram-bot-token.v1",
			this.owner.orgId,
			this.owner.tediId,
			revision,
		]);
	}

	private async decrypt(ciphertext: string, scope: string): Promise<string> {
		try {
			return await decryptTediSecret(this.masterKeys, scope, ciphertext);
		} catch {
			deny("decryption_failed");
		}
	}

	private current(): { revision: number; ciphertext: string | null } {
		return this.storage.sql<{ revision: number; ciphertext: string | null }>`
			SELECT revision, ciphertext FROM agent_telegram_secret WHERE id = 1
		`[0]!;
	}

	private replace(
		expectedRevision: number,
		next: TelegramSecretCheckpoint,
	): void {
		if (
			this.storage.sql<{ revision: number }>`
				UPDATE agent_telegram_secret
				SET revision = ${next.revision}, ciphertext = ${next.ciphertext}
				WHERE id = 1 AND revision = ${expectedRevision}
				RETURNING revision
			`.length === 0
		)
			deny("revision_conflict");
	}

	async write(
		access: SessionObjectiveAccess,
		value: string,
		expectedRevision: number,
	): Promise<number> {
		this.admit(access);
		const revision = expectedRevision + 1;
		if (
			this.current().revision !== expectedRevision ||
			!Number.isSafeInteger(revision)
		)
			deny("revision_conflict");
		if (!value) deny("invalid_secret");
		let ciphertext: string;
		try {
			ciphertext = await encryptTediSecret(
				this.masterKeys,
				this.scope(revision),
				value,
			);
		} catch {
			deny("encryption_failed");
		}
		this.admit(access);
		this.replace(expectedRevision, { revision, ciphertext });
		return revision;
	}

	/** Seed from the canonical TELEGRAM_BOT_TOKEN row selected by guarded migration. */
	async importShared(
		access: SessionObjectiveAccess,
		ciphertext: string,
	): Promise<number> {
		this.admit(access);
		const value = await this.decrypt(ciphertext, this.owner.tediId);
		return this.write(access, value, 0);
	}

	async read(access: SessionObjectiveAccess): Promise<string | null> {
		this.admit(access);
		const { revision, ciphertext } = this.current();
		if (ciphertext === null) return null;
		const value = await this.decrypt(ciphertext, this.scope(revision));
		this.admit(access);
		if (this.current().revision !== revision) deny("revision_conflict");
		return value;
	}

	/** Drain this row to the first key in the configured rotation window. */
	async rewrap(
		access: SessionObjectiveAccess,
		expectedRevision: number,
	): Promise<number> {
		this.admit(access);
		const current = this.current();
		if (current.revision !== expectedRevision || current.ciphertext === null)
			deny("revision_conflict");
		const value = await this.decrypt(
			current.ciphertext,
			this.scope(current.revision),
		);
		return this.write(access, value, current.revision);
	}

	checkpoint(access: SessionObjectiveAccess): TelegramSecretCheckpoint | null {
		this.admit(access);
		const { revision, ciphertext } = this.current();
		return ciphertext === null ? null : { revision, ciphertext };
	}

	/** Seed a replacement object with the revision from the verified owner checkpoint. */
	async restore(
		access: SessionObjectiveAccess,
		checkpoint: Readonly<TelegramSecretCheckpoint>,
		currentRevision: number,
	): Promise<void> {
		this.admit(access);
		const { revision, ciphertext } = checkpoint;
		if (
			revision !== currentRevision ||
			!Number.isSafeInteger(revision) ||
			revision < 1
		)
			deny("revision_conflict");
		const value = await this.decrypt(ciphertext, this.scope(revision));
		if (!value) deny("invalid_secret");
		this.admit(access);
		const current = this.current();
		if (current.revision === revision && current.ciphertext === ciphertext)
			return;
		this.replace(0, { revision, ciphertext });
	}
}
