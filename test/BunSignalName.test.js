// Bun reports a signal it cannot name as a number, and the result schemas carry
// signal names. BunShellRunner._signalName turns one into the other before a
// result is parsed (CodeRabbit review of git-stunts/plumbing#30).
import { constants } from 'node:os';
import BunShellRunner from '../src/infrastructure/adapters/bun/BunShellRunner.js';

describe('BunShellRunner._signalName', () => {
  it('names a numeric signal, keeps a name, and keeps an unknown number as text', () => {
    expect(BunShellRunner._signalName(constants.signals.SIGKILL)).toBe('SIGKILL');
    expect(BunShellRunner._signalName(constants.signals.SIGINT)).toBe('SIGINT');
    expect(BunShellRunner._signalName('SIGTERM')).toBe('SIGTERM');
    expect(BunShellRunner._signalName(null)).toBeNull();
    expect(BunShellRunner._signalName(undefined)).toBeNull();
    expect(BunShellRunner._signalName(250)).toBe('250');
  });
});
