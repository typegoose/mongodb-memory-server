import { ChildProcess, fork, spawn } from 'child_process';
import { EventEmitter } from 'events';
import { promises as fs } from 'fs';
import * as path from 'path';
import { PassThrough } from 'stream';
import MongoInstance, { MongoInstanceEvents } from '../MongoInstance';

jest.mock('child_process', () => ({
  ...jest.requireActual<typeof import('child_process')>('child_process'),
  spawn: jest.fn(),
  fork: jest.fn(),
}));

jest.mock('../MongoBinary', () => ({ MongoBinary: { getPath: () => process.execPath } }));
jest.mock('../utils', () => ({
  ...jest.requireActual<typeof import('../utils')>('../utils'),
  isAlive: () => false,
  killProcess: jest.fn(),
}));

async function launch(instance: MongoInstance, message: string) {
  const child = Object.assign(new EventEmitter(), {
    pid: 1234,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    unref: jest.fn(),
  });
  jest.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);
  jest.mocked(fork).mockReturnValueOnce(child as unknown as ChildProcess);
  instance.once(MongoInstanceEvents.instanceLaunched, () => {
    child.stdout.write('Waiting for connections\n');
  });

  await instance.start();
  expect(instance.isInstanceReady).toBe(true);
  child.stdout.end(message);
  await instance.stop();
}

describe('mongod stdout logs', () => {
  const opts = { port: 27017, dbPath: 'unused', args: ['--nounixsocket'] };

  it('does not create a log by default', async () => {
    const instance = new MongoInstance({ instance: opts });
    await launch(instance, 'no log');
    expect(instance.logPath).toBeUndefined();
  });

  it('retains a separate log on each start, including a restart on the same port', async () => {
    const instance = new MongoInstance({ instance: { ...opts, logToFile: true } });
    const paths: string[] = [];

    try {
      for (const message of ['first', 'second']) {
        await launch(instance, message);
        const file = instance.logPath!;
        expect(path.basename(file)).toBe('mongod-27017.log');
        paths.push(file);
      }

      expect(paths[0]).not.toBe(paths[1]);
      expect(await fs.readFile(paths[0], 'utf8')).toBe('Waiting for connections\nfirst');
      expect(await fs.readFile(paths[1], 'utf8')).toBe('Waiting for connections\nsecond');
    } finally {
      for (const file of paths) {
        await fs.unlink(file);
        await fs.rmdir(path.dirname(file));
      }
    }
  });
});
