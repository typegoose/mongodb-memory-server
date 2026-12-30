import { ChildProcess, spawn } from 'child_process';
import { EventEmitter, once } from 'events';
import { PassThrough, Writable } from 'stream';
import { setImmediate } from 'timers/promises';
import MongoInstance from '../MongoInstance';

jest.mock('child_process', () => ({
  ...jest.requireActual<typeof import('child_process')>('child_process'),
  spawn: jest.fn(),
}));

function launch(stdout?: Writable) {
  const child = Object.assign(new EventEmitter(), {
    pid: 1234,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    unref: jest.fn(),
  });
  jest.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);
  const instance = new MongoInstance({ instance: { port: 27017, dbPath: 'unused', stdout } });
  instance._launchMongod('unused');

  return { child, instance };
}

describe('mongod stdout forwarding', () => {
  it('keeps the normal data listener when no destination is configured', () => {
    const { child, instance } = launch();
    child.stdout.write('Waiting for connections');
    expect(instance.isInstanceReady).toBe(true);
    expect(child.stdout.listenerCount('data')).toBe(1);
  });

  it('preserves raw stdout and lets another launch reuse the writable', async () => {
    const output = new PassThrough();
    let log = '';
    output.on('data', (data) => {
      log += data.toString();
    });

    for (let i = 0; i < 2; i++) {
      const { child, instance } = launch(output);
      const end = once(child.stdout, 'end');
      child.stderr.write('diagnostic\n');
      child.stdout.end(' Waiting for connections\r\n');
      await end;
      expect(instance.isInstanceReady).toBe(true);
      expect(output.writableEnded).toBe(false);
    }

    expect(log).toBe(' Waiting for connections\r\n'.repeat(2));
    output.end();
  });

  it('resumes readiness checks when the caller handles a write error', async () => {
    const output = new Writable({
      write(_chunk, _encoding, callback) {
        callback(new Error('write failed'));
      },
    });
    const error = once(output, 'error');
    const { child, instance } = launch(output);
    child.stdout.write('initial');
    await error;
    child.stdout.write('Waiting for connections');
    await setImmediate();
    expect(instance.isInstanceReady).toBe(true);
  });

  it('ignores a destination that is already closed', async () => {
    const output = new PassThrough();
    output.destroy();
    await setImmediate();
    const { child, instance } = launch(output);
    child.stdout.write('initial');
    child.stdout.write('Waiting for connections');
    await setImmediate();
    expect(instance.isInstanceReady).toBe(true);
    expect(output.listenerCount('unpipe')).toBe(0);
  });

  it('respects backpressure and resumes when the caller drains the stream', async () => {
    const output = new PassThrough({ highWaterMark: 1 });
    const { child, instance } = launch(output);
    child.stdout.write('initial');
    child.stdout.write('Waiting for connections');
    expect(child.stdout.isPaused()).toBe(true);
    output.resume();
    await setImmediate();
    expect(instance.isInstanceReady).toBe(true);
    child.emit('exit', 0);
    output.end();
  });

  it('detaches only the affected source on a premature close or exit', async () => {
    const output = new PassThrough();
    const onUnpipe = jest.fn();
    output.on('unpipe', onUnpipe);
    const first = launch(output);
    const second = launch(output);
    first.child.stdout.destroy();
    await setImmediate();
    first.child.emit('close', 0, null);
    first.child.emit('close', 0, null);
    expect(onUnpipe).toHaveBeenCalledTimes(1);

    second.child.stdout.write('still connected');
    expect(output.read().toString()).toBe('still connected');
    second.child.emit('exit', 0);
    second.child.emit('close', 0, null);
    expect(onUnpipe).toHaveBeenCalledTimes(2);
    expect(output.listeners('unpipe')).toEqual([onUnpipe]);
    expect(output.writableEnded).toBe(false);
    output.end();
  });
});
