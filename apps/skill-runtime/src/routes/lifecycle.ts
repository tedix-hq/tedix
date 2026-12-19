import type { Hono } from "hono";
import type { AppEnv } from "../control-requests";
import { restartRun } from "./lifecycle-restart";
import { cancelRun, pauseRun, resumeRun } from "./lifecycle-run";

export function registerLifecycleRoutes(app: Hono<AppEnv>) {
	app.post("/pause", pauseRun);
	app.post("/resume", resumeRun);
	app.on("POST", ["/restart", "/retire-unstarted-restart"], restartRun);
	app.post("/cancel", cancelRun);
}
