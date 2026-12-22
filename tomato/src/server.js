import { createApp } from './app.js';
import { loadConfig } from './config.js';

const app = createApp(loadConfig());
const port = await app.listen();
console.log(`Tomato Live on :${port} (docs at /docs)`);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => app.close().then(() => process.exit(0)));
