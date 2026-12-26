import { spawnSync } from "node:child_process";
import {
	SELFHOST_WORKERD_REPORTED,
	SELFHOST_WORKERD_VERSION,
} from "./selfhost-core-defaults";

/** Refuse any workerd but the release the self-host profile is written for. */
export function assertPinnedWorkerd(runtime: string) {
	const version = spawnSync(runtime, ["--version"], { encoding: "utf8" });
	const reported = version.stdout?.split("\n")[0]?.trim();
	if (reported !== SELFHOST_WORKERD_REPORTED)
		throw new Error(
			`expected ${SELFHOST_WORKERD_REPORTED} (release ${SELFHOST_WORKERD_VERSION}), found ${reported || version.error?.message}`,
		);
}
