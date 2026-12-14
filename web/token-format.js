const units = ['', 'K', 'M', 'B', 'T'];
const exact = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 12 });

export function formatTokens(value) {
	if (value == null) return '—';
	let magnitude = Math.abs(value), unit = 0;
	while (magnitude >= 1000 && unit < units.length - 1) {
		magnitude /= 1000;
		unit++;
	}
	let rounded = Math.round(magnitude * 100) / 100;
	if (rounded === 1000 && unit < units.length - 1) {
		rounded = 1;
		unit++;
	}
	return `${value < 0 && rounded ? '-' : ''}${rounded}${units[unit]}`;
}

export function tokenValue(value) {
	const node = document.createElement('span');
	node.textContent = formatTokens(value);
	if (value != null) {
		node.title = exact.format(value);
		node.setAttribute('aria-label', node.title);
	}
	return node;
}
