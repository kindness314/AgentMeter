function bindLifetime(app, win, cleanup) {
	let stopping, finished = false;
	function show() {
		if (stopping) return;
		if (win.isMinimized()) win.restore();
		win.show();
		win.focus();
	}
	function stop() {
		return stopping ??= cleanup().finally(() => {
			finished = true;
			app.removeListener("second-instance", show);
			app.removeListener("before-quit", quit);
		});
	}
	function quit(event) {
		event.preventDefault();
		if (!stopping) void stop().then(() => app.quit());
	}
	win.on("close", event => {
		if (finished || stopping) return;
		event.preventDefault();
		win.hide();
	});
	app.on("second-instance", show);
	app.on("before-quit", quit);
	return { show, stop };
}
module.exports = { bindLifetime };
