import { pricingStatus } from './analytics.js';
import { cacheInput } from './pricing.js';
import { shortPercent as percent, shortTokens } from './token-format.js';

const span = 5 * 60_000;
const identity = (row, session = row.session) => JSON.stringify([row.tool, row.instance, session]);

// Keep the last 48 completed observations per comparison, never the event stream.
function remember(series, value) {
	if (series.length === 48) series.shift();
	series.push(value);
}

function median(sorted) {
	const i = sorted.length >> 1;
	return sorted.length % 2 ? sorted[i] : (sorted[i - 1] + sorted[i]) / 2;
}

function reference(series, value) {
	if (series.length < 5) return;
	const values = series.map(value).sort((a, b) => a - b);
	const mid = median(values);
	for (let i = 0; i < values.length; i++) values[i] = Math.abs(values[i] - mid);
	return { mid, mad: median(values.sort((a, b) => a - b)), n: values.length };
}

// Path compression also marks cycles and broken chains as untraceable.
function rootOf(node, nodes) {
	if (node.root !== undefined) return node.root;
	const path = [];
	while (node && node.root === undefined) {
		const { meta } = node;
		if (!meta.parent) {
			node.root = meta.sessionType === 'child' ? null : node;
			break;
		}
		path.push(node);
		node.root = null;
		node = meta.sessionType === 'main' ? null : nodes.get(identity(meta, meta.parent));
	}
	const root = node?.root ?? null;
	for (const child of path) child.root = root;
	return root;
}

function addFamily(root, node, row, project, families) {
	let family = root.family;
	if (!family) {
		family = root.family = { node: root, from: row.time, project, children: [], own: 0, tokens: 0 };
		families.push(family);
	}
	family.last = row;
	if (!project || project !== family.project || !Number.isFinite(row.total) || row.total < 0) family.incomplete = true;
	if (node === root) {
		if (family.row && (family.row.model !== row.model || family.row.provider !== row.provider)) family.incomplete = true;
		family.row ??= row;
		family.own += row.total;
	} else {
		if (!node.seen) family.children.push(row.session);
		family.tokens += row.total;
	}
}

function addWindow(node, row, project, windows) {
	let w = node.window;
	if (!w || row.time - w.from >= span || w.row.model !== row.model || w.row.provider !== row.provider || w.project !== project) {
		w = node.window = { node, row, project, from: row.time, count: 0, known: 0, tokens: null,
			input: 0, read: 0, amount: 0, output: 0 };
		windows.push(w);
	}
	w.last = row;
	w.count++;
	if (Number.isFinite(row.total) && row.total >= 0) {
		w.known++;
		w.tokens = (w.tokens ?? 0) + row.total;
	}
	const input = cacheInput(row);
	if (input > 0 && row.cacheRead >= 0) {
		w.input += input;
		w.read += row.cacheRead;
	} else w.noCache = true;
	if (row.amountType !== 'subscription' && pricingStatus(row) === 'priced' && row.currency === w.row.currency &&
		row.amountType === w.row.amountType && Number.isFinite(row.amount) && row.amount >= 0 && Number.isFinite(row.output) && row.output >= 0) {
		w.amount += row.amount;
		w.output += row.output;
	} else w.noCost = true;
}

// Observations start in stream order but can overlap. Admit each to history only
// after its actual final row, strictly before the next observation's first row.
function visit(samples, events, current, measure) {
	if (!samples.length) return;
	const pending = new Map();
	let cursor = 0;
	function advance(before) {
		while (cursor < events.length && events[cursor].time < before) {
			const row = events[cursor++];
			const sample = pending.get(row);
			if (!sample) continue;
			pending.delete(row);
			measure(sample, false);
		}
	}
	for (const sample of samples) {
		if (current) {
			advance(sample.from);
			measure(sample, true);
		}
		pending.set(sample.last, sample);
	}
	if (!current) advance(Infinity);
}

function flag(sample, key, score, n, reason, source) {
	const best = sample.node.best ??= {};
	if (best[key]?.score >= score) return;
	const { row, from, last, count, tokens, children } = sample;
	const evidence = { row, from, time: last.time, count: count ?? children.length, tokens,
		confidence: n >= 12 ? 'high' : 'medium', reason, source };
	if (children) evidence.children = children;
	best[key] = { score, evidence };
}

function measureWindow(w, history, assess) {
	const cache = !w.noCache && w.input >= 4096 * w.count;
	const cost = !w.noCost && w.output >= 1024;
	const burst = w.known === w.count;
	if (w.count < 3 || !(cache || cost || burst)) return;
	const h = history(w);
	if (assess) w.node.sample = true;
	if (cache) {
		const load = w.input / w.count, rate = w.read / w.input;
		if (!assess) remember(h.cache, { load, rate });
		else {
			const ref = reference(h.cache.filter(x => x.load >= load / 2 && x.load <= load * 2), x => x.rate);
			if (ref) {
				(w.node.eligible ??= {}).cache = true;
				const drop = ref.mid - rate;
				if (drop >= Math.max(0.25, 4 * ref.mad)) flag(w, 'cache', drop, ref.n,
					`${w.count} 次请求的缓存读取占比为 ${percent(rate)}，相近输入量的 ${ref.n} 个历史时段中位数为 ${percent(ref.mid)}。`, '上下文管理');
			}
		}
	}
	if (cost) {
		const key = JSON.stringify([w.row.currency, w.row.amountType]);
		let series = h.cost.get(key);
		if (!series) h.cost.set(key, series = []);
		const unit = w.amount / w.output;
		if (!assess) remember(series, unit);
		else {
			const ref = reference(series, x => x);
			if (ref?.mid > 0) {
				(w.node.eligible ??= {}).cost = true;
				if (unit >= 2 * ref.mid && unit - ref.mid >= 4 * ref.mad) flag(w, 'cost', unit / ref.mid, ref.n,
					`${w.count} 次请求输出 ${shortTokens(w.output)} Token，每千输出 Token 的${w.row.amountType === 'actual' ? '费用' : '估算费用'}为同币种 ${ref.n} 个历史时段中位数的 ${Number((unit / ref.mid).toFixed(1))} 倍。`, '模型费用');
			}
		}
	}
	if (burst) {
		if (!assess) remember(h.burst, w.tokens);
		else {
			const ref = reference(h.burst, x => x);
			if (ref?.mid > 0) {
				(w.node.eligible ??= {}).burst = true;
				if (w.tokens >= Math.max(50000, 3 * ref.mid, ref.mid + 4 * ref.mad)) flag(w, 'burst', w.tokens / ref.mid, ref.n,
					`5 分钟内 ${w.count} 次请求共用 ${shortTokens(w.tokens)} Token，历史 ${ref.n} 个活跃时段中位数为 ${shortTokens(ref.mid)}。`, '模型用量');
			}
		}
	}
}

function measureFamily(f, history, assess) {
	if (f.incomplete || !f.row?.model || !f.own || (!f.children.length && f.node.meta.sessionType !== 'main')) return;
	const series = history(f).families;
	const count = f.children.length, share = f.tokens / (f.own + f.tokens);
	if (!assess) return remember(series, { count, share });
	f.node.sample = true;
	const tasks = reference(series, x => x.count);
	if (!tasks) return;
	(f.node.eligible ??= {}).children = true;
	if (count < Math.max(4, 2 * tasks.mid, tasks.mid + Math.max(3, 4 * tasks.mad))) return;
	const shares = reference(series, x => x.share);
	if (share >= 0.5 && share - shares.mid >= Math.max(0.25, 4 * shares.mad)) flag(f, 'children', count, tasks.n,
		`${count} 个子任务占整组用量的 ${percent(share)}，历史 ${tasks.n} 个主会话的中位数为 ${tasks.mid} 个、${percent(shares.mid)}。`, '子任务用量');
}

// Coverage counts distinct current tool/instance/session identities. A session
// is comparable when any eligible observation has sufficient earlier history.
export function personalBaseline({ events, sessions, baseline, emit }) {
	const eligible = { cache: 0, cost: 0, burst: 0, children: 0 };
	const coverage = { samples: 0, comparable: 0, eligible };
	if (!events.length) return coverage;
	const histories = new Map();
	function history(sample) {
		if (sample.history) return sample.history;
		const { tool, instance, model, provider } = sample.row;
		const key = JSON.stringify([tool, instance, provider, model, sample.project]);
		let h = histories.get(key);
		if (!h) histories.set(key, h = { cache: [], cost: new Map(), burst: [], families: [] });
		return sample.history = h;
	}
	function index(metadata, continuing) {
		const nodes = new Map();
		for (const meta of metadata) {
			const key = identity(meta);
			// A root also present in the selection is only a fragment in the earlier period.
			nodes.set(key, { meta, continuing: continuing?.has(key) });
		}
		return nodes;
	}
	function collect(rows, nodes, current) {
		const windows = [], families = [];
		let node;
		for (const row of rows) {
			if (row.kind !== 'usage') continue;
			if (!node || node.meta.session !== row.session || node.meta.tool !== row.tool || node.meta.instance !== row.instance) {
				node = nodes.get(identity(row));
			}
			const project = row.project ?? node.meta.project;
			const root = rootOf(node, nodes);
			if (root && !root.continuing) addFamily(root, node, row, project, families);
			node.seen = true;
			if (project && row.model) addWindow(node, row, project, windows);
			else node.window = null;
		}
		visit(windows, rows, current, (w, assess) => measureWindow(w, history, assess));
		visit(families, rows, current, (f, assess) => measureFamily(f, history, assess));
		if (!current) return;
		for (const node of nodes.values()) {
			if (node.sample) coverage.samples++;
			if (!node.eligible) continue;
			coverage.comparable++;
			for (const key in node.eligible) eligible[key]++;
			if (node.best) for (const [key, { evidence }] of Object.entries(node.best)) emit(key, evidence);
		}
	}
	const current = index(sessions);
	if (baseline?.events.length) collect(baseline.events, index(baseline.sessions, current), false);
	collect(events, current, true);
	return coverage;
}
