import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { EventEmitter } from 'node:events';

class MockStdin extends EventEmitter {
  read() {
    return null;
  }
}

const mockStdin = new MockStdin();
const mockStdout = { write: jest.fn() };

jest.mock('process', () => ({
  stdin: mockStdin,
  stdout: mockStdout,
}));

import { CLEANUP_EXIT_DEADLINE_MS, NativeMessagingHost } from './native-messaging-host';

describe('NativeMessagingHost cleanup', () => {
  afterEach(() => {
    mockStdin.removeAllListeners();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('runs stop() once and exits once when stdin end then error both fire', async () => {
    jest.useFakeTimers();
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const host = new NativeMessagingHost();

    let resolveStop!: () => void;
    const stop = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveStop = resolve;
        }),
    );
    host.setServer({ isRunning: true, stop } as any);
    host.start();

    mockStdin.emit('end');
    mockStdin.emit('error', new Error('broken pipe'));

    expect(stop).toHaveBeenCalledTimes(1);
    expect(exitSpy).not.toHaveBeenCalled();

    resolveStop();
    await Promise.resolve();
    await Promise.resolve();

    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);

    jest.advanceTimersByTime(CLEANUP_EXIT_DEADLINE_MS);
    expect(exitSpy).toHaveBeenCalledTimes(1);
  });

  it('exits with 0 at the deadline when stop() never settles', () => {
    jest.useFakeTimers();
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const host = new NativeMessagingHost();

    const stop = jest.fn(() => new Promise<void>(() => {}));
    host.setServer({ isRunning: true, stop } as any);
    host.start();

    mockStdin.emit('end');

    expect(stop).toHaveBeenCalledTimes(1);
    expect(exitSpy).not.toHaveBeenCalled();

    jest.advanceTimersByTime(CLEANUP_EXIT_DEADLINE_MS - 1);
    expect(exitSpy).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1);
    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });
});
