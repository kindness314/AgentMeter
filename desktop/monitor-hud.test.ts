import { expect, test } from 'bun:test';
const { place, drop, summarize } = require('./monitor-hud.cjs');
const left = { x: -1280, y: -200, width: 1280, height: 720 };
const primary = { x: 0, y: 40, width: 1920, height: 1040 };
const size = { width: 320, height: 360 };

test('dock follows display edges and restores within a replacement work area', () => {
	const state = drop(left, size, { x: -324, y: 160 });
	expect(state.side).toBe('right');
	expect(place(primary, {width: 48, height: 56}, state)).toEqual({x: 1872, y: 1024, width: 48, height: 56});
	expect(place(primary, size, {...state, side: null})).toEqual({x: 1600, y: 720, ...size});
});

test('negative coordinates and resized modes stay visible', () => {
	const free = drop(left, size, {x: -900, y: -300});
	expect(free.side).toBeNull();
	expect(place(left, size, free)).toEqual({x: -900, y: -200, ...size});
	expect(drop(left, size, {x: -1300, y: 40}).side).toBe('left');
});

test('separates zero, missing, and failed tools without forwarding source paths', () => {
	const data = summarize({status: 'active', sources: [{tool:'pi',status:'failed',root:'private'}, {tool:'omp',status:'empty'}]}, {totals:{total:0},groups:[{key:'codex',total:0}]});
	expect(data.tools.map((row:any) => [row.tool,row.total,row.status])).toEqual([['codex',0,'active'],['pi',null,'failed'],['omp',null,'empty']]);
	expect(JSON.stringify(data)).not.toContain('private');
});
