import { expect, test } from 'bun:test';
import { analyze } from './analytics.js';
import { personalBaseline } from './personal-baseline.js';

const step = 360_000;
const period = (time: number, fields = {}) => Array.from({ length: 3 }, (_, i) => ({
	tool: 'codex', instance: 'desktop', model: 'private-model', provider: 'host', project: 'private-project',
	session: 'focus', kind: 'usage', id: String(time + i), time: time + i, input: 10000, cacheRead: 9000,
	output: 500, total: 10500, amount: 0.1, amountType: 'actual', currency: 'USD', ...fields,
}));
const history = (fields = {}) => Array.from({ length: 8 }, (_, i) => period(i * step, fields)).flat();
const now = 10 * step;
type Row = { time: number, tool: string, instance: string, session: string, kind: string, id: string };
type Finding = { key: string, row: Row, count: number, from: number, time: number, tokens: number | null, reason: string };
function check(rows: Row[], earlier: Row[] = []) {
	const { events, sessions } = analyze(rows);
	const baseline = analyze(earlier);
	const findings: Finding[] = [];
	const coverage = personalBaseline({ events, sessions, baseline, emit: (key: string, evidence: Omit<Finding, 'key'>) => {
		findings.push({ key, ...evidence });
	} });
	return { coverage, findings, keys: findings.map(f => f.key).sort() };
}

test('coverage counts current sessions once, even with multiple comparisons and hits', () => {
	const rows = [...period(now, { cacheRead: 3000, amount: 0.4 }), ...period(now + step, { cacheRead: 0, amount: 0.9 }),
		...period(now, { instance: 'second', amount: 1 })];
	const result = check(rows, history());
	expect(result.coverage).toEqual({ samples: 2, comparable: 1, eligible: { cache: 1, cost: 1, burst: 1, children: 0 } });
	expect(result.keys).toEqual(['cache', 'cost']);
	for (const f of result.findings) {
		expect(f).toMatchObject({ from: now + step, time: now + step + 2, count: 3, tokens: 31500 });
		expect(rows).toContain(f.row);
		expect(f.reason).not.toContain('private-');
	}
});

test('no external history needed, no learning from future, overlapping or tied observations', () => {
	const bad = period(now, { cacheRead: 0, amount: 1 });
	expect(check([...history(), ...bad]).keys).toEqual(['cache', 'cost']);
	const concurrent = Array.from({ length: 8 }, (_, i) => period(now - 2, { session: `tie${i}` })).flat();
	const later = Array.from({ length: 8 }, (_, i) => period(now + (i + 1) * step)).flat();
	expect(check([...bad, ...concurrent, ...later]).keys).toEqual([]);
	const eligible = { cache: 0, cost: 0, burst: 0, children: 0 };
	expect(check(bad, history().slice(0, 6)).coverage).toEqual({ samples: 1, comparable: 0, eligible });
	expect(check([], [...history(), ...bad]).coverage).toEqual({ samples: 0, comparable: 0, eligible });
});

test('provider, model, tool, instance and project each isolate all usage comparisons', () => {
	const bad = period(now, { cacheRead: 0, amount: 1, total: 100000 });
	for (const field of ['tool', 'instance', 'model', 'provider', 'project']) {
		const result = check(bad, history({ [field]: 'other' }));
		expect(result.coverage.comparable).toBe(0);
		expect(result.keys).toEqual([]);
	}
});

test('cache uses inclusive and separate counters, known totals only and comparable input loads', () => {
	const prior = history({ tool: 'omp', input: 1000, cacheWrite: 0 });
	const drop = { tool: 'omp', input: 9000, cacheRead: 0, cacheWrite: 1000, total: null };
	const result = check(period(now, drop), prior);
	expect(result.keys).toEqual(['cache']);
	expect(result.findings[0].reason).toContain('90%');
	expect(result.findings[0].tokens).toBeNull();
	expect(check(period(now, { ...drop, input: 90000 }), prior).keys).toEqual([]);
	expect(check(period(now, { ...drop, cacheWrite: null }), prior).keys).toEqual([]);
	expect(check(period(now, { cacheRead: null }), history()).keys).toEqual([]);
});

test('cost uses amount per output, with sufficient paired output and a single non-subscription currency', () => {
	const high = { amount: 1 };
	for (const fields of [{ amountType: 'subscription' }, { currency: 'CNY' }, { output: 2 }, { output: null }]) {
		expect(check(period(now, { ...high, ...fields }), history()).keys).toEqual([]);
		expect(check(period(now, high), history(fields)).keys).toEqual([]);
	}
	expect(check(period(now, { amount: 1, output: 5000 }), history()).keys).toEqual([]);
	expect(check(period(now, { amount: 0.1, output: 500 }), history({ output: 3000 })).keys).toEqual(['cost']);
});

test('volatile histories and stale observations do not create false cache drops', () => {
	const mixed = Array.from({ length: 8 }, (_, i) => period(i * step, { cacheRead: i % 2 ? 9800 : 1800 })).flat();
	const low = period(now, { cacheRead: 2000 });
	expect(check(low, mixed).keys).toEqual([]);
	const recent = Array.from({ length: 48 }, (_, i) => period((i + 8) * step, { input: 50000, cacheRead: 45000 })).flat();
	const result = check(period(60 * step, { cacheRead: 0 }), [...history(), ...recent]);
	expect(result.coverage.eligible.cache).toBe(0);
	expect(result.keys).toEqual([]);
});

test('incomplete total counters are never treated as a measured zero or a complete burst', () => {
	const rows = [...period(now, { amount: 2, total: null }), ...period(now + 3, { amount: 2, total: 90000 })];
	const result = check(rows, history());
	expect(result.keys).toEqual(['cost']);
	expect(result.findings[0].tokens).toBe(270000);
	expect(result.coverage.eligible).toEqual({ cache: 1, cost: 1, burst: 0, children: 0 });
});

test('a burst requires several close measured requests and resists a historical outlier', () => {
	const prior = [...history(), ...period(9 * step, { total: 2_000_000 })];
	const spike = period(now, { total: 80000 });
	const result = check(spike, prior);
	expect(result.keys).toEqual(['burst']);
	expect(result.findings[0]).toMatchObject({ from: now, time: now + 2, count: 3, tokens: 240000 });
	expect(check(spike.map((row, i) => ({ ...row, time: now + i * step })), prior).keys).toEqual([]);
	expect(check(period(now, { total: null }), prior).keys).toEqual([]);
});

function tree(time: number, children: number, perChild: number, fields = {}) {
	const session = `root${time}`;
	const root = period(time, { session, origin: 'main', total: 10000 })[0];
	return [root, ...Array.from({ length: children }, (_, i) => period(time + i + 1, {
		session: `${session}-${i}`, origin: 'child', parent: i ? `${session}-0` : session, total: perChild, ...fields,
	})[0])];
}
const roots = (count: number, tokens: number) => Array.from({ length: 8 }, (_, i) => tree(i * step, count, tokens)).flat();

test('child counts and token shares rise together, with nested children attributed once to the actual root', () => {
	const rows = tree(now, 6, 5000);
	const result = check(rows, roots(1, 1000));
	expect(result.keys).toEqual(['children']);
	expect(result.coverage).toEqual({ samples: 1, comparable: 1, eligible: { cache: 0, cost: 0, burst: 0, children: 1 } });
	expect(result.findings[0]).toMatchObject({ from: now, time: now + 6, count: 6, tokens: 30000 });
	expect(result.findings[0].row).toBe(rows[0]);
	expect(result.findings[0]).toMatchObject({ children: rows.slice(1).map(row => row.session) });
	expect(result.findings[0].reason).toContain('75%');
	expect(check(rows, roots(1, 30000)).keys).toEqual([]);
	expect(check(rows, roots(6, 100)).keys).toEqual([]);
	expect(check([...roots(1, 1000), ...rows]).keys).toEqual(['children']);
});

test('a root spanning the period boundary cannot supply its own fifth historical comparison', () => {
	const past = roots(1, 1000).slice(0, 8);
	const continuing = period(8 * step, { session: `root${now}`, origin: 'main' });
	const result = check(tree(now, 6, 5000), [...past, ...continuing]);
	expect(result.coverage.eligible.children).toBe(0);
	expect(result.keys).toEqual([]);
});

test('missing parents, foreign children, unknown token shares and cycles cannot provide child evidence', () => {
	for (const fields of [{ instance: 'elsewhere' }, { project: 'other' }, { tool: 'omp' }, { parent: 'absent' },
		{ parent: `root${now}-0` }, { total: null }]) {
		expect(check(tree(now, 6, 5000, fields), roots(1, 1000)).keys).toEqual([]);
	}
});
