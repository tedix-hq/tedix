export interface D1StorageObject {
	name: string;
	table: string;
	type: "table" | "index";
	bytes: number | null;
	rows: number | null;
	sampledRows: number | null;
	note: string | null;
}

export interface D1StorageReport {
	inventory: Pick<D1StorageObject, "name" | "table" | "type">[];
	method: "dbstat" | "estimate";
	dbstatProbeError: string | null;
	sizeBefore: number | null;
	sizeAfter: number | null;
	objects: D1StorageObject[];
	attributedBytes: number;
	unattributedBytes: number | null;
	gapPercent: number | null;
	complete: boolean;
	notes: string[];
}
