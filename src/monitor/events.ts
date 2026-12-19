export interface StreamKey {
	tool: string;
	instance: string;
	stream: string;
	generation: number;
}

export const historyVersion = 6;
export const dimensions = ["project", "parent", "request", "model", "provider", "access", "protocol",
	"origin", "entry", "errorClass", "metering", "amountType", "currency"] as const;
// cacheWriteLong is part of cacheWrite. Missing duration evidence stays unknown, even on replay.
export const measures = ["attempt", "input", "output", "cacheRead", "cacheWrite", "cacheWriteLong", "total", "durationMs", "amount", "stateOrder"] as const;

export type UsageEvent = {
	session: string;
	id: string;
	time: number;
	kind: string;
	// Reconciliation metadata stays out of the events table and renderer payloads.
	ompStream?: string;
	replaces?: string[];
	codexDuplicateOf?: string;
	codexLegacy?: Partial<Record<'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'total', number>>;
	revision?: number;
} & Partial<Record<typeof dimensions[number], string | null> & Record<typeof measures[number], number | null>>;

export type PendingUsage = Pick<UsageEvent, 'time' | 'request' | 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'cacheWriteLong' | 'amount'>;

// Both streamed fragments and archived copies may fill a missing component of the same measurement.
export function fillsClaudeCache(old: PendingUsage, row: UsageEvent) {
	return row.cacheWrite != null && (old.cacheWrite == null ||
		(old.cacheWrite === row.cacheWrite && old.cacheWriteLong == null && row.cacheWriteLong != null)) &&
		old.time === row.time && (old.input ?? null) === (row.input ?? null) && (old.output ?? null) === (row.output ?? null) &&
		(old.cacheRead ?? null) === (row.cacheRead ?? null);
}

export function revisedUsage(event: UsageEvent, previous?: UsageEvent) {
	if (previous && previous.id !== event.id) {
		event.replaces = previous.replaces ?? [];
		event.replaces.push(previous.id);
	}
	return event;
}

export interface QuotaWindow {
	usedPercent: number;
	windowMinutes: number;
	resetAt: number;
}

export interface QuotaReading {
	limitId: string;
	time: number;
	primary?: QuotaWindow;
	secondary?: QuotaWindow;
}

export interface Batch {
	from: number;
	to: number;
	events: UsageEvent[];
	parentReplay?: UsageEvent[];
	quotas?: QuotaReading[];
}
