const displayAmount = new Intl.NumberFormat('zh-CN',{maximumFractionDigits:2});
const smallAmount = new Intl.NumberFormat('zh-CN',{maximumFractionDigits:3});
export function shortAmount(value) {
	if (!Number.isFinite(value)) return '—';
	const size = Math.abs(value);
	if (size && size < 0.001) return value < 0 ? '>-0.001' : '<0.001';
	return (size < 1 ? smallAmount : displayAmount).format(value);
}
export function spendText(costs, unpriced, subscriptions, compact = false) {
	if (!costs.length) return subscriptions && !unpriced ? '仅有订阅等价' : '暂无计价';
	const estimated = costs.some(c => c.hasEstimate);
	const label = (unpriced ? '部分' : '') + (estimated ? (compact ? '估算' : '费用（含估算）') : '费用');
	const values = costs.map(({currency,spent}) => `${currency} ${shortAmount(spent)}`);
	return `${label} ${values.join(' · ')}`;
}

const budgetRate = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 2 });
const compactRate = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1, useGrouping: false });
export function budgetPercent({ spent, limit, remaining }, compact = false) {
	if (remaining == null) return '';
	const ratio = spent / limit;
	if (!Number.isFinite(ratio)) return '>100%';
	if (compact && ratio >= 10000) return '>999999%';
	const text = (compact ? compactRate : budgetRate).format(ratio);
	if (text === '0%' && spent > 0) return compact ? '<0.1%' : '<0.01%';
	if (text === '100%' && remaining !== 0) return remaining < 0 ? '>100%' : '<100%';
	return text;
}

// Keep decimal digits at the finest scale seen, including scientific notation.
export class Amount {
	units = 0n;
	scale = 0;
	#last;
	#increment;

	add(value) {
		if (value === 0) return;
		if (value === this.#last) {
			this.units += this.#increment;
			return;
		}
		const text = String(value);
		const e = text.indexOf('e');
		const digits = e < 0 ? text : text.slice(0, e);
		const point = digits.indexOf('.');
		const places = point < 0 ? 0 : digits.length - point - 1;
		const scale = places - (e < 0 ? 0 : Number(text.slice(e + 1)));
		this.#increment = this.combine(BigInt(digits.replace('.', '')), scale);
		this.#last = value;
	}

	combine(units, scale) {
		if (scale > this.scale) {
			this.units *= 10n ** BigInt(scale - this.scale);
			this.scale = scale;
			this.#last = undefined;
		} else if (scale < this.scale) units *= 10n ** BigInt(this.scale - scale);
		this.units += units;
		return units;
	}

	number() {
		return this.scale ? Number(`${this.units}e-${this.scale}`) : Number(this.units);
	}
}
