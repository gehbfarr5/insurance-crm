import dns from 'node:dns';
import { buildApp } from './app.js';

dns.setDefaultResultOrder('ipv4first');

const port = Number(process.env.PORT ?? 3100);
const host = process.env.HOST ?? '0.0.0.0';

const { app } = await buildApp({ logger: true });

await app.listen({ port, host });
