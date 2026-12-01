import { createSmsLabApp, installGracefulShutdown } from '../backend/dist/index.js';

const port = Number(process.env.E2E_PORT || 3310);
const basePortOffset = Number(process.env.E2E_PORT_OFFSET || 19000);
const sgipCallbackPort = Number(process.env.E2E_SGIP_CALLBACK_PORT || 27802);

const app = await createSmsLabApp({
  port,
  dbPath: ':memory:',
  basePortOffset,
  sgipCallbackPort,
});

for (const ch of app.db.listChannels()) {
  if (ch.isBuiltinMock) {
    app.db.upsertChannel({
      ...ch,
      port: ch.port + basePortOffset,
      sgipCallbackPort,
    });
  }
}

installGracefulShutdown(app.shutdown);
console.log(`[E2E] SMS-Lab ready on http://127.0.0.1:${app.port} (mockOffset=${basePortOffset}, sgipCb=${sgipCallbackPort})`);
