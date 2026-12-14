import type { UsageEvent } from './events';

// These sources attach counters directly to an error. An empty error placeholder
// is not a measured response. dsh already records its failed usage separately.
const sources = ['omp','pi','claude','opencode'];
const counters = ['total','input','output','cacheRead','cacheWrite','amount'] as const;
export const measuredFailure = `(kind='error' AND tool IN ('${sources.join("','")}') AND (${counters.map(k=>`${k}>0`).join(' OR ')}))`;
export const metered = `(kind='usage' OR ${measuredFailure})`;

type Attempt = Pick<UsageEvent, 'kind' | typeof counters[number]> & {tool:string};
export function hasUsage(tool:string, row:Omit<Attempt,'tool'>) {
	return row.kind === 'usage' || (row.kind === 'error' && sources.includes(tool) && counters.some(k=>(row[k] ?? 0)>0));
}

// Preserve the source identity and error evidence. Only the usage projection
// carries the numbers and duration. failedUsage prevents counting a second call.
export function* attempts<T extends Attempt>(rows:Iterable<T>) {
	for (const row of rows) {
		if (row.kind !== 'error' || !hasUsage(row.tool,row)) { yield row; continue; }
		yield {...row,total:null,input:null,output:null,cacheRead:null,cacheWrite:null,cacheWriteLong:null,durationMs:null,
			amount:null,amountType:null,currency:null};
		yield {...row,kind:'usage',failedUsage:1,errorClass:null};
	}
}

// dsh can emit both a billable usage and a failure for one attempt. A later
// settlement may change the usage sequence. Without attempt IDs only pair the
// matching source sequence, never nearby timestamps or another session.
export const failedUsage = `CASE WHEN events.tool='dsh' AND events.kind='usage' THEN
	CASE WHEN events.request IS NOT NULL AND events.attempt IS NOT NULL THEN EXISTS (
		SELECT 1 FROM events f WHERE f.tool='dsh' AND f.kind='error' AND f.instance=events.instance
		AND f.session=events.session AND f.request=events.request AND f.attempt=events.attempt)
	ELSE events.id GLOB 'usage:[0-9]*' AND EXISTS (
		SELECT 1 FROM events f WHERE f.tool='dsh' AND f.kind='error' AND f.instance=events.instance
		AND f.session=events.session AND f.id='error:' || substr(events.id,7)) END
	ELSE 0 END`;
