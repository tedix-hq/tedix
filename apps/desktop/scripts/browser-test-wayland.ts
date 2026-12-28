import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { nativeImage } from "electron";
import { ROW_HEIGHT, TOOLBAR_HEIGHT } from "../src/browser-chrome";

export const dockColors = {
	slot: "#3ce694",
	surround: "#244098",
	guest: "#e83cbf",
};

const shoot = promisify(execFile);
const pixel = (color: string) =>
	0xff000000 + Number.parseInt(color.slice(1), 16);

async function captureColor(color: string) {
	const dir = mkdtempSync(join(homedir(), "frame."));
	try {
		for (let i = 0; i < 20; i++) {
			// Capture Weston's complete output, including any misplaced window.
			await shoot("weston-screenshooter", [], { cwd: dir, timeout: 5000 });
			const name = readdirSync(dir).find((file) => file.endsWith(".png"));
			assert(name, "Weston did not save a compositor screenshot");
			const path = join(dir, name);
			const image = nativeImage.createFromPath(path);
			rmSync(path);
			assert(!image.isEmpty(), "Weston's screenshot could not be decoded");
			const { width, height } = image.getSize();
			const bitmap = image.toBitmap();
			const target = pixel(color);
			let left = width,
				top = height,
				right = -1,
				bottom = -1;
			for (let y = 0; y < height; y++) {
				for (let x = 0; x < width; x++) {
					if (bitmap.readUInt32LE((y * width + x) * 4) !== target) continue;
					left = Math.min(left, x);
					top = Math.min(top, y);
					right = Math.max(right, x);
					bottom = y;
				}
			}
			if (right >= 0) {
				const bounds = {
					x: left,
					y: top,
					width: right - left + 1,
					height: bottom - top + 1,
				};
				return { bitmap, width, height, bounds };
			}
			await delay(25);
		}
		assert.fail(`Weston never painted fixture color ${color}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

export async function captureDockSlot() {
	const before = await captureColor(dockColors.slot);
	const slot = before.bounds;
	assert.equal(slot.width, 350, "The empty slot spans 350 screen pixels");
	assert.equal(slot.height, 375, "The empty slot spans 375 screen pixels");
	return async function assertGuestPlacement() {
		const after = await captureColor(dockColors.guest);
		const chromeHeight = TOOLBAR_HEIGHT + ROW_HEIGHT;
		assert.deepEqual(
			after.bounds,
			{
				...slot,
				y: slot.y + chromeHeight,
				height: slot.height - chromeHeight,
			},
			"The compositor places the guest below the toolbar, inside the slot",
		);
		assert.equal(after.width, before.width);
		assert.equal(after.height, before.height);
		const surround = pixel(dockColors.surround);
		let surroundPixels = 0;
		let coveredPixels = 0;
		for (let offset = 0; offset < before.bitmap.length; offset += 4) {
			if (before.bitmap.readUInt32LE(offset) !== surround) continue;
			surroundPixels++;
			if (after.bitmap.readUInt32LE(offset) !== surround) coveredPixels++;
		}
		assert(surroundPixels > 0, "The empty slot has a visible surround");
		assert.equal(coveredPixels, 0, "The area outside the slot stays clear");
		console.log(
			"Wayland compositor confirmed guest placement and clear surroundings",
		);
	};
}
