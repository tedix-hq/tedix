import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type { CmsSiteDrillIdentity } from "./cms-site-drill-identity";
import type { Env } from "./env";

export interface CmsSiteDrillProof {
	bookmark: string;
	sentinel: "absent" | "after";
	post: { id: string; slug: string; status: string };
	postDigest: string;
	mediaKeys: string[];
	databaseDigest: string;
	schedulerHeartbeatValue: string | null;
	schedulerHeartbeatRevision: string | null;
}

interface CmsSiteDrillStub {
	readSiteDrillProof(): Promise<CmsSiteDrillProof>;
	prepareSiteDrillMutation(): Promise<void>;
	scheduleSiteDrillRestore(): Promise<void>;
	restartSiteDrill(): Promise<void>;
	scheduleSiteDrillUndo(): Promise<void>;
	scheduleSiteDrillFinalRestore(): Promise<void>;
}

export function insertSiteDrillSentinel(storage: DurableObjectStorage): void {
	storage.transactionSync(() => {
		storage.sql.exec(
			"CREATE TABLE _tedix_cms_restore_drill (id INTEGER PRIMARY KEY, state TEXT NOT NULL)",
		);
		storage.sql.exec(
			"INSERT INTO _tedix_cms_restore_drill (id, state) VALUES (1, 'after')",
		);
	});
}

export function cmsSiteDrillStub(
	env: Pick<Env, "DB_DO">,
	drill: Pick<CmsSiteDrillIdentity, "slug">,
): CmsSiteDrillStub {
	return durableObjectStubByName(
		env.DB_DO,
		env,
		drill.slug,
	) as unknown as CmsSiteDrillStub;
}
