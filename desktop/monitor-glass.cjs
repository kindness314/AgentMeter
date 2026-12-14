const glassMaterial = require('./glass-material.cjs');

// Only clip the lens. The draggable Electron window can span two displays.
function glassRect(rect, displays) {
	let best = 0, lens;
	for (const { bounds, scale, id } of displays) {
		const x = Math.max(rect.x, bounds.x), y = Math.max(rect.y, bounds.y);
		const width = Math.min(rect.x + rect.width, bounds.x + bounds.width) - x;
		const height = Math.min(rect.y + rect.height, bounds.y + bounds.height) - y;
		if (width <= 0 || height <= 0 || width * height <= best) continue;
		best = width * height;
		lens = { x, y, width, height, dpr: scale, id };
	}
	if (!lens) return null;
	// Rounded physical display bounds can overlap by a pixel at mixed DPI.
	for (const { bounds } of displays) {
		const dx = lens.x + lens.width - bounds.x, dy = lens.y + lens.height - bounds.y;
		if (dx <= 0 || dy <= 0 || bounds.x + bounds.width <= lens.x || bounds.y + bounds.height <= lens.y) continue;
		if (dx < lens.width && dx <= dy) lens.width -= dx;
		else if (dy < lens.height) lens.height -= dy;
	}
	return lens;
}

function attachGlass(win, screen, dragging, suspended) {
	if (process.platform !== 'win32') return;
	const glass = require('@hicccc77/electron-liquid-glass');
	if (!glass.isSupported()) return;
	const capturePolicy = glass.setWindowCapturePolicy(win, 'dda-only') ? 'dda-only' : 'all';
	if (capturePolicy === 'all' && !glass.setWindowCapturePolicy(win, 'all')) return;
	let panel, displays, output, scale, width, height, light = false;
	function release() {
		panel?.destroy();
		panel = null;
	}
	function sync(reset = false) {
		if (reset) displays = null;
		if (!win.isVisible() || suspended()) return release();
		displays ??= screen.getAllDisplays().map(d => ({id:d.id,scale:d.scaleFactor, bounds:screen.dipToScreenRect(null,d.bounds)}));
		// Keep the native layer inside the 1 DIP rim even when Windows rounds
		// the reported content size up at fractional display scales.
		const {x,y,width:w,height:h} = win.getContentBounds();
		const rect = glassRect(screen.dipToScreenRect(win, {x:x+1,y:y+1,width:w-2,height:h-2}), displays);
		if (!rect) return release();
		const {dpr, id, ...bounds} = rect;
		const resized = width !== bounds.width || height !== bounds.height;
		width = bounds.width;
		height = bounds.height;
		const bands = () => [{id:0,x:Math.floor(width/4),y:Math.floor(height/4),width:Math.ceil(width/2),height:Math.ceil(height/2)}];
		if (panel && (dragging() || (scale === dpr && output === id))) {
			panel.setBounds(bounds);
			if (resized) panel.setLumaBands(bands());
			return;
		}
		release();
		scale = dpr;
		output = id;
		panel = glass.createPanel({...bounds, ...glassMaterial(dpr), anchorWindow:win, capturePolicy,
			lumaBands:bands(),
			onLuma(bands) {
				const sample = bands[0];
				if (!sample || !panel) return;
				const luma = (sample.r*3 + sample.g*6 + sample.b)/10;
				const next = luma > (light ? 112 : 148);
				if (next === light) return;
				light = next;
				win.webContents.send('surface:glass', light ? 'bright' : 'dark');
			}});
		panel?.show(0);
	}
	win.on('move', () => sync());
	win.on('resize', () => sync());
	win.on('hide', release);
	win.once('closed', release);
	return {sync, release, state:() => panel ? (light ? 'bright' : 'dark') : null};
}
module.exports = { glassRect, attachGlass };
