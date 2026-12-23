const units = ['', 'K', 'M', 'B', 'T'];
const exact = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 12 });

export function formatTokens(value) {
	return scaledTokens(value, false);
}

export function shortTokens(value) {
	if (value && Math.abs(value) < 0.1) return value < 0 ? '>-0.1' : '<0.1';
	return scaledTokens(value, true);
}

export function shortPercent(ratio) {
	if (ratio == null) return '—';
	const value = ratio * 100;
	if (value < 0 && value > -0.1) return '>-0.1%';
	if (value > 100 && value < 100.5) return '>100%';
	if (value > 0 && value < 0.1) return '<0.1%';
	if (value >= 99.5 && value < 100) return '>99%';
	return `${value < 10 ? Math.round(value * 10) / 10 : Math.round(value)}%`;
}

function scaledTokens(value, brief) {
	if (value == null) return '—';
	let magnitude = Math.abs(value), unit = 0;
	while (magnitude >= 1000 && unit < units.length - 1) {
		magnitude /= 1000;
		unit++;
	}
	const scale = brief ? (magnitude < 10 ? 10 : 1) : 100;
	let rounded = Math.round(magnitude * scale) / scale;
	if (rounded === 1000 && unit < units.length - 1) {
		rounded = 1;
		unit++;
	}
	return `${value < 0 && rounded ? '-' : ''}${rounded}${units[unit]}`;
}

export function tokenValue(value) {
	const node = document.createElement('span');
	node.textContent = shortTokens(value);
	if (value != null) {
		node.title = value && Math.abs(value) < 1e-12 ? String(value) : exact.format(value);
		node.setAttribute('aria-label', node.title);
	}
	return node;
}
