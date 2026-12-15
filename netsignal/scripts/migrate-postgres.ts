// Makes the tables `PostgresStore` reads, if they are missing: `DATABASE_URL=… pnpm migrate:postgres`.
// Safe to run again. Use the database a deployment's `DATABASE_URL` points at.
import { migratePostgres, neonHttpCall } from '../src/store.ts';

const url = process.env.DATABASE_URL;
if (!url) {
	console.error('DATABASE_URL is not set');
	process.exit(1);
}
await migratePostgres(neonHttpCall(url));
console.log('netsignal tables ready');
