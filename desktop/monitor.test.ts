import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { bindLifetime } from "./monitor-lifetime.cjs";

test("closing hides, second launch restores and repeated quit drains exactly once", async () => {
	let visible = true, stops = 0, quits = 0, prevented = 0;
	const app = Object.assign(new EventEmitter(), { quit() { quits++; } });
	const win = Object.assign(new EventEmitter(), {
		hide() { visible = false; }, show() { visible = true; }, focus() {}, isMinimized() { return false; },
	});
	const event = { preventDefault() { prevented++; } };
	const lifetime = bindLifetime(app, win, async () => { stops++; });
	win.emit("close", event);
	expect(visible).toBe(false);
	expect(stops).toBe(0);
	app.emit("second-instance");
	expect(visible).toBe(true);
	app.emit("before-quit", event);
	app.emit("before-quit", event);
	await lifetime.stop();
	app.emit("before-quit", event);
	win.emit("close", event);
	expect({ quits, stops, prevented }).toEqual({ quits: 1, stops: 1, prevented: 3 });
});
