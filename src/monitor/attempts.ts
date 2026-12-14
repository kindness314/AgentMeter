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
