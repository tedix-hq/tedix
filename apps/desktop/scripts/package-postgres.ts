import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { downloadArchive } from "./download-archive";

/**
 * EnterpriseDB's Mac build of the major version production runs, repackaged
 * by zonkyio without its GUI tools. Its programs carry EnterpriseDB's
 * Developer ID signature with the hardened runtime and a secure timestamp,
 * need macOS 12, and are universal: both jars hold the same programs.
 * Their licenses are in LICENSES/third-party/postgres-macos.txt.
 */
const POSTGRES_VERSION = "17.12.0";
const JARS = {
	arm64: {
		name: "embedded-postgres-binaries-darwin-arm64v8",
		sha256: "31fcf0b329fa909e050c1bc615bdb0fd6180add1043c2612f5acd5a086449c0b",
		slice: "arm64",
	},
	x64: {
		name: "embedded-postgres-binaries-darwin-amd64",
		sha256: "aa639f96ffc1358a6191364835d93a8739289cee01d95ff1eab54ffe365625a8",
		slice: "x86_64",
	},
} as const;

/** What the local core store runs; the libraries they load come along. */
const PROGRAMS = [
	"bin/initdb",
	"bin/pg_ctl",
	"bin/postgres",
	"lib/postgresql/dict_snowball.dylib",
	"lib/postgresql/pg_trgm.dylib",
	"lib/postgresql/plpgsql.dylib",
];

function linkedLibraries(file: string, slice: string): string[] {
	return execFileSync("/usr/bin/otool", ["-L", "-arch", slice, file], {
		encoding: "utf8",
	})
		.split("\n")
		.slice(1)
		.flatMap((line) => line.trim().split(" (compatibility")[0] || [])
		.filter(
			(name) => !name.startsWith("/usr/lib/") && !name.startsWith("/System/"),
		);
}

/** Writes `<runtime>/postgres` with only this architecture's code. */
export async function packagePostgres(options: {
	arch: keyof typeof JARS;
	work: string;
	target: string;
	cacheDirectory: string;
}): Promise<void> {
	const { arch, work, target } = options;
	const jar = JARS[arch];
	const archive = join(work, "postgres.jar");
	writeFileSync(
		archive,
		await downloadArchive(
			`https://repo1.maven.org/maven2/io/zonky/test/postgres/${jar.name}/${POSTGRES_VERSION}/${jar.name}-${POSTGRES_VERSION}.jar`,
			`sha256:${jar.sha256}`,
			options.cacheDirectory,
		),
	);
	const unpacked = join(work, "postgres-unpacked");
	const source = join(work, "postgres-source");
	mkdirSync(source, { recursive: true });
	execFileSync("/usr/bin/unzip", ["-q", archive, "*.txz", "-d", unpacked]);
	execFileSync("/bin/sh", [
		"-c",
		'/usr/bin/tar -xJf "$1"/*.txz -C "$2"',
		"sh",
		unpacked,
		source,
	]);

	const pending = [...PROGRAMS];
	const done = new Set<string>();
	const byDigest = new Map<string, string>();
	for (let file = pending.pop(); file; file = pending.pop()) {
		if (done.has(file)) continue;
		done.add(file);
		const from = join(source, file);
		if (!existsSync(from)) throw new Error(`Postgres is missing ${file}`);
		for (const name of linkedLibraries(from, jar.slice)) {
			if (!/^@(rpath|loader_path)\//.test(name))
				throw new Error(`${file} needs ${name}, which a Mac may not have`);
			pending.push(`lib/${basename(name)}`);
		}
		const to = join(target, file);
		mkdirSync(dirname(to), { recursive: true });
		// The jar holds a full copy under every versioned name.
		const digest = createHash("sha256")
			.update(readFileSync(from))
			.digest("hex");
		const same = byDigest.get(digest);
		if (same && dirname(same) === dirname(file)) {
			symlinkSync(basename(same), to);
			continue;
		}
		byDigest.set(digest, file);
		// Each slice keeps its own signature.
		execFileSync("/usr/bin/lipo", [from, "-thin", jar.slice, "-output", to]);
		execFileSync("/usr/bin/codesign", ["--verify", "--strict", to]);
	}
	cpSync(join(source, "share"), join(target, "share"), { recursive: true });
}
