import { Database } from "bun:sqlite";
import { encryptTediSecret } from "@tedix/db/utils/secrets-encryption";
import { generateMasterKey } from "@tedix/db/utils/secrets-key-derivation";
import assert from "node:assert/strict";
import { DoTelegramSecretStore } from "./telegram-secret-store-do";

function sqliteStorage(db: Database) {
	return {
		sql<T>(
			query: TemplateStringsArray,
			...values: (string | number | boolean | null)[]
		): T[] {
			return db.query(query.join("?")).all(...values) as T[];
		},
		transactionSync<T>(operation: () => T): T {
			return db.transaction(operation)();
		},
	};
}

const owner = { orgId: "test-org", tediId: "test-tedi" };
const access = {
	...owner,
	entitlementEpoch: 5,
	entitlementExpiresAt: Date.now() + 60_000,
};
const wrongTedi = { ...access, tediId: "other-tedi" };
const wrongOrg = { ...access, orgId: "other-org" };
const originalToken = crypto.randomUUID();
const replacementToken = crypto.randomUUID();
const oldKey = generateMasterKey();
const newKey = generateMasterKey();
const rotationWindow = `${newKey},${oldKey}`;

const db = new Database(":memory:");
const recoveryDb = new Database(":memory:");
const otherDb = new Database(":memory:");
const storage = sqliteStorage(db);
const original = new DoTelegramSecretStore(storage, owner, oldKey);
const sharedCiphertext = await encryptTediSecret(
	oldKey,
	owner.tediId,
	originalToken,
);

assert.equal(await original.importShared(access, sharedCiphertext), 1);
assert.ok((await original.read(access)) === originalToken);
await assert.rejects(
	original.importShared(access, sharedCiphertext),
	/revision_conflict/,
);
const oldCheckpoint = original.checkpoint(access)!;
assert.ok(oldCheckpoint.ciphertext !== sharedCiphertext);

const rotating = new DoTelegramSecretStore(storage, owner, rotationWindow);
assert.ok((await rotating.read(access)) === originalToken);
assert.equal(await rotating.rewrap(access, 1), 2);
const active = new DoTelegramSecretStore(storage, owner, newKey);
assert.ok((await active.read(access)) === originalToken);
await assert.rejects(original.read(access), /decryption_failed/);
assert.equal(await active.write(access, replacementToken, 2), 3);
await assert.rejects(
	active.write(access, originalToken, 2),
	/revision_conflict/,
);

const checkpoint = active.checkpoint(access)!;
assert.deepEqual(Object.keys(checkpoint).sort(), ["ciphertext", "revision"]);
assert.deepEqual(db.query("SELECT * FROM agent_telegram_secret").all()[0], {
	id: 1,
	org_id: owner.orgId,
	tedi_id: owner.tediId,
	entitlement_epoch: access.entitlementEpoch,
	...checkpoint,
});
assert.ok(checkpoint.ciphertext !== replacementToken);

await assert.rejects(active.read(wrongOrg), /wrong_owner/);
await assert.rejects(active.read(wrongTedi), /wrong_owner/);
assert.throws(() => active.checkpoint(wrongTedi), /wrong_owner/);
assert.throws(
	() => new DoTelegramSecretStore(storage, wrongTedi, newKey),
	/wrong_owner/,
);
const wrongOwner = new DoTelegramSecretStore(
	sqliteStorage(otherDb),
	wrongOrg,
	newKey,
);
await assert.rejects(
	wrongOwner.restore(wrongOrg, checkpoint, 3),
	/decryption_failed/,
);

const restored = new DoTelegramSecretStore(
	sqliteStorage(recoveryDb),
	owner,
	newKey,
);
await assert.rejects(
	restored.restore(access, oldCheckpoint, 3),
	/revision_conflict/,
);
await assert.rejects(
	restored.restore(access, { ...checkpoint, revision: 4 }, 4),
	/decryption_failed/,
);
assert.equal(await restored.read(access), null);
await restored.restore(access, checkpoint, 3);
await restored.restore(access, checkpoint, 3);
assert.ok((await restored.read(access)) === replacementToken);

const inFlightWrite = restored.write(access, originalToken, 3);
restored.raiseEntitlementFloor(owner, 6);
await assert.rejects(inFlightWrite, /stale_entitlement/);
const reloaded = new DoTelegramSecretStore(
	sqliteStorage(recoveryDb),
	owner,
	newKey,
);
await assert.rejects(reloaded.read(access), /stale_entitlement/);
assert.ok(
	(await reloaded.read({ ...access, entitlementEpoch: 6 })) ===
		replacementToken,
);
