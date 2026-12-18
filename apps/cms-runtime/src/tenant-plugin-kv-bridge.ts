import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { WorkerEntrypoint } from "cloudflare:workers";
import {
	encodeValue,
	validateScope,
	type PluginDatabaseEnv,
	type PluginDbStub,
	type TenantPluginScope,
} from "./tenant-plugin-scope";
import { withSharedCmsRestorePermit } from "./tenant-restore-fence";

export interface PluginInvocationScope extends TenantPluginScope {
	invocationId: string;
}

export interface PluginKvBridgeStub {
	kvBegin(invocationId: string): Promise<void>;
	kvEnd(invocationId: string): Promise<void>;
	kvGet(key: string): Promise<unknown>;
	kvSet(key: string, value: unknown): Promise<void>;
	kvGetVersioned(
		key: string,
	): Promise<{ value: unknown; revision: string } | null>;
	kvCompareAndSet(
		key: string,
		expectedRevision: string | null,
		value: unknown,
	): Promise<{ applied: boolean; revision?: string }>;
	kvCompareAndDelete(
		key: string,
		expectedRevision: string,
	): Promise<{ applied: boolean }>;
	kvDelete(key: string): Promise<boolean>;
	kvList(prefix?: string): Promise<Array<{ key: string; value: unknown }>>;
}

const MAX_KEY_LENGTH = 256;
const MAX_REVISION_LENGTH = 128;
const MAX_LIST_ENTRIES = 100;
const activeInvocations = new Set<string>();

function validateKey(key: string): void {
	if (
		typeof key !== "string" ||
		!key ||
		key.length > MAX_KEY_LENGTH ||
		key.startsWith("settings:")
	) {
		throw new Error("Invalid plugin KV key");
	}
}

function validatePrefix(prefix: string): void {
	if (
		typeof prefix !== "string" ||
		prefix.length > MAX_KEY_LENGTH ||
		prefix.startsWith("settings:")
	) {
		throw new Error("Invalid plugin KV prefix");
	}
}

function validateRevision(revision: string): void {
	if (
		typeof revision !== "string" ||
		!revision ||
		revision.length > MAX_REVISION_LENGTH
	) {
		throw new Error("Invalid plugin KV revision");
	}
}

/**
 * A parent-hosted loopback binding passed only to a parent-created plugin Worker.
 * Its DO name and plugin ID are fixed in ctx.props, so plugin arguments cannot
 * select another tenant's database or another plugin's rows.
 */
export class TenantPluginKvBridge extends WorkerEntrypoint<
	PluginDatabaseEnv,
	PluginInvocationScope
> {
	kvBegin(invocationId: string): void {
		if (invocationId !== this.ctx.props.invocationId) {
			throw new Error("Invalid plugin KV invocation");
		}
		activeInvocations.add(invocationId);
	}

	kvEnd(invocationId: string): void {
		if (invocationId !== this.ctx.props.invocationId) {
			throw new Error("Invalid plugin KV invocation");
		}
		activeInvocations.delete(invocationId);
	}

	private assertOpen(): void {
		if (!activeInvocations.has(this.ctx.props.invocationId)) {
			throw new Error("Plugin KV request context closed");
		}
	}

	private db(): PluginDbStub {
		this.assertOpen();
		validateScope(this.ctx.props);
		return durableObjectStubByName(
			this.env.DB_DO,
			this.env,
			this.ctx.props.tenantSlug,
		) as unknown as PluginDbStub;
	}

	private requireGrant(grant: TenantPluginScope["grants"][number]): void {
		this.assertOpen();
		if (!this.ctx.props.grants.includes(grant))
			throw new Error(`Missing capability: ${grant}`);
	}

	/** Check the pinned epoch in the object executing SQL, after RPC dispatch. */
	private async write<T>(
		run: (db: Pick<PluginDbStub, "query">) => Promise<T>,
	): Promise<T> {
		const db = this.db();
		const identity = {
			siteId: this.ctx.props.siteId,
			slug: this.ctx.props.tenantSlug,
			restoreEpoch: this.ctx.props.restoreEpoch,
		};
		return withSharedCmsRestorePermit(this.env, identity, () =>
			run({
				query: (sql, params) =>
					db.queryWithRestorePermit(identity, sql, params),
			}),
		);
	}

	async kvGet(key: string): Promise<unknown> {
		this.requireGrant("kv:read");
		validateKey(key);
		const result = await this.db().query(
			"SELECT data FROM _plugin_storage WHERE plugin_id = ? AND collection = '__kv' AND id = ?",
			[this.ctx.props.pluginId, key],
		);
		const data = result.rows[0]?.data;
		if (typeof data !== "string") return null;
		return JSON.parse(data) as unknown;
	}

	async kvSet(key: string, value: unknown): Promise<void> {
		this.requireGrant("kv:write");
		validateKey(key);
		const encoded = encodeValue(value);
		await this.write((db) =>
			db.query(
				"INSERT INTO _plugin_storage (plugin_id, collection, id, data, revision, updated_at) VALUES (?, '__kv', ?, ?, ?, datetime('now')) ON CONFLICT (plugin_id, collection, id) DO UPDATE SET data = excluded.data, revision = excluded.revision, updated_at = excluded.updated_at",
				[this.ctx.props.pluginId, key, encoded, crypto.randomUUID()],
			),
		);
	}

	async kvGetVersioned(
		key: string,
	): Promise<{ value: unknown; revision: string } | null> {
		this.requireGrant("kv:read");
		validateKey(key);
		const result = await this.db().query(
			"SELECT data, revision FROM _plugin_storage WHERE plugin_id = ? AND collection = '__kv' AND id = ?",
			[this.ctx.props.pluginId, key],
		);
		const row = result.rows[0];
		if (!row) return null;
		if (typeof row.data !== "string" || typeof row.revision !== "string") {
			throw new Error("Invalid plugin KV row");
		}
		return { value: JSON.parse(row.data) as unknown, revision: row.revision };
	}

	async kvCompareAndSet(
		key: string,
		expectedRevision: string | null,
		value: unknown,
	): Promise<{ applied: boolean; revision?: string }> {
		this.requireGrant("kv:write");
		validateKey(key);
		if (expectedRevision !== null) validateRevision(expectedRevision);
		const encoded = encodeValue(value);
		const revision = crypto.randomUUID();
		const result = await this.write((db) =>
			expectedRevision === null
				? db.query(
						"INSERT INTO _plugin_storage (plugin_id, collection, id, data, revision, updated_at) VALUES (?, '__kv', ?, ?, ?, datetime('now')) ON CONFLICT (plugin_id, collection, id) DO NOTHING RETURNING revision",
						[this.ctx.props.pluginId, key, encoded, revision],
					)
				: db.query(
						"UPDATE _plugin_storage SET data = ?, revision = ?, updated_at = datetime('now') WHERE plugin_id = ? AND collection = '__kv' AND id = ? AND revision = ? RETURNING revision",
						[encoded, revision, this.ctx.props.pluginId, key, expectedRevision],
					),
		);
		return result.rows.length > 0
			? { applied: true, revision }
			: { applied: false };
	}

	async kvCompareAndDelete(
		key: string,
		expectedRevision: string,
	): Promise<{ applied: boolean }> {
		this.requireGrant("kv:write");
		validateKey(key);
		validateRevision(expectedRevision);
		const result = await this.write((db) =>
			db.query(
				"DELETE FROM _plugin_storage WHERE plugin_id = ? AND collection = '__kv' AND id = ? AND revision = ? RETURNING id",
				[this.ctx.props.pluginId, key, expectedRevision],
			),
		);
		return { applied: result.rows.length > 0 };
	}

	async kvDelete(key: string): Promise<boolean> {
		this.requireGrant("kv:write");
		validateKey(key);
		const result = await this.write((db) =>
			db.query(
				"DELETE FROM _plugin_storage WHERE plugin_id = ? AND collection = '__kv' AND id = ? RETURNING id",
				[this.ctx.props.pluginId, key],
			),
		);
		return result.rows.length > 0;
	}

	async kvList(prefix = ""): Promise<Array<{ key: string; value: unknown }>> {
		this.requireGrant("kv:read");
		validatePrefix(prefix);
		const result = await this.db().query(
			"SELECT id, data FROM _plugin_storage WHERE plugin_id = ? AND collection = '__kv' AND substr(id, 1, length(?)) = ? AND substr(id, 1, 9) <> 'settings:' ORDER BY id LIMIT ?",
			[this.ctx.props.pluginId, prefix, prefix, MAX_LIST_ENTRIES + 1],
		);
		if (result.rows.length > MAX_LIST_ENTRIES) {
			throw new Error("Plugin KV list exceeds limit");
		}
		return result.rows.map((row) => {
			if (typeof row.id !== "string" || typeof row.data !== "string") {
				throw new Error("Invalid plugin KV row");
			}
			return { key: row.id, value: JSON.parse(row.data) as unknown };
		});
	}
}
