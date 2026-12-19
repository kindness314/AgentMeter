import { openPaged } from '../src/monitor/history-store';

const db = openPaged(process.argv[2]);
try {
	const row = db.query<{ n: number; total: number }, []>("SELECT count(*) n, sum(total) total FROM events").get();
	if (row?.n !== 2 || row.total !== Number(process.argv[3])) throw Error("Unexpected history after installation");
} finally {
	db.close();
}
