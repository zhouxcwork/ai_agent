import { loadBackendConfig } from './config.js';
import { createTraceServer } from './server.js';

const config = loadBackendConfig();
const { server } = createTraceServer(config);

server.listen(config.port, config.host, () => {
  console.log(`[trace-viewer-backend] listening on http://${config.host}:${config.port}`);
  console.log(`[trace-viewer-backend] dbPath=${config.dbPath}`);
});
