import { parentPort, workerData } from 'node:worker_threads';
import { SmsLabDatabase } from './database.js';
import { execute, type Command } from './storage.js';

const db = new SmsLabDatabase(workerData.path, workerData.reader ? 'reader' : 'writer');
parentPort!.on('message', ({ id, command, close }: { id: number; command: Command; close?: boolean }) => {
  if (close) {
    db.close();
    parentPort!.close();
    return;
  }
  const start = performance.now();
  try {
    const result = execute(db, command);
    parentPort!.postMessage({ id, result, ms: performance.now() - start });
  } catch (e) {
    parentPort!.postMessage({ id, error: (e as Error).message, ms: performance.now() - start });
  }
});
