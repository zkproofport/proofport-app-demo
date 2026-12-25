import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { askRpc, awaitRelayAnswer, keepAsking, NoAnswerError, PatientProvider, whileAwake } from '../lib/patience';

const never = () => new Promise<never>(() => {});
const ask = vi.fn();
const reply = (body: unknown, status = 200) => ({ ok: status === 200, status, json: async () => body });
beforeEach(() => { vi.useFakeTimers(); ask.mockReset(); vi.stubGlobal('fetch', ask); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const settle = async <T,>(promise: Promise<T>, ms: number) => {
  const done = promise.then(value => ({ value }), error => ({ error }));
  await vi.advanceTimersByTimeAsync(ms);
  return Promise.race([done, Promise.resolve('waiting' as const)]);
};

describe('whileAwake', () => {
  it('gives up after the page was awake that long, not before', async () => {
    const wait = whileAwake(never(), 30000);
    expect(await settle(wait, 29_000)).toBe('waiting');
    expect(await settle(wait, 1_000)).toEqual({ error: expect.any(NoAnswerError) });
  });
  it('does not count the time the phone froze the page', async () => {
    let answer!: (value: string) => void;
    const wait = whileAwake(new Promise<string>(resolve => { answer = resolve; }), 30000);
    await vi.advanceTimersByTimeAsync(2000);
    // Frozen for five minutes: the clock moves, the timers did not run.
    vi.setSystemTime(Date.now() + 300_000);
    expect(await settle(wait, 1000)).toBe('waiting');
    answer('proof');
    expect(await settle(wait, 0)).toEqual({ value: 'proof' });
  });
});

describe('askRpc', () => {
  it('moves to the next server when one never answers', async () => {
    ask.mockImplementationOnce(never).mockResolvedValueOnce(reply({ result: '0x1' }));
    expect(await settle(askRpc(['a', 'b'], {}), 8_000)).toEqual({ value: { result: '0x1' } });
    expect(ask.mock.calls.map(([url]) => url)).toEqual(['a', 'b']);
    expect(ask.mock.calls[0][1].signal.aborted).toBe(true);
  });
  it.each([
    ['a dropped connection', () => Promise.reject(new TypeError('Load failed'))], ['a busy server', async () => reply('', 503)], ['a rate limit', async () => reply({}, 429)],
    ['a page instead of JSON', async () => ({ status: 200, json: async () => { throw new SyntaxError('<html>'); } })],
    ['a server that is behind', async () => reply({ error: { code: -32000, message: 'header not found' } })],
  ])('asks again after %s', async (_name, first) => {
    ask.mockImplementationOnce(first).mockResolvedValueOnce(reply({ result: '0x2' }));
    expect(await settle(askRpc(['a'], {}), 0)).toEqual({ value: { result: '0x2' } });
  });
  it("passes on the contract's refusal at once", async () => {
    const refusal = { error: { code: 3, message: 'execution reverted', data: '0x12' } };
    ask.mockResolvedValue(reply(refusal));
    expect(await settle(askRpc(['a', 'b'], {}), 0)).toEqual({ value: refusal });
    expect(ask).toHaveBeenCalledTimes(1);
  });
  it('says so when no server answers', async () => {
    ask.mockRejectedValue(new TypeError('Load failed'));
    expect(await settle(askRpc(['a', 'b'], {}), 0)).toEqual({ error: expect.any(NoAnswerError) });
    expect(ask).toHaveBeenCalledTimes(3);
    await expect(askRpc([], {})).rejects.toThrow(/No RPC server/);
  });
  it('is what the page reads the chain through', async () => {
    ask.mockRejectedValueOnce(new TypeError('Load failed')).mockImplementation(async (_url, init) => reply([JSON.parse(init.body)].flat().map(({ id }) => ({ jsonrpc: '2.0', id, result: '0x10' }))));
    const provider = new PatientProvider(['http://a', 'http://b'], 97);
    expect(await settle(provider.getBlockNumber(), 1000)).toEqual({ value: 16 });
    provider.destroy();
  });
});

describe('a proof that is ready', () => {
  it('is checked again when the check got no answer', async () => {
    const read = vi.fn().mockRejectedValueOnce(new NoAnswerError('x')).mockResolvedValueOnce('ok');
    expect(await settle(keepAsking(read, () => true), 2000)).toEqual({ value: 'ok' });
  });
  it.each([['the contract refused', new Error('reverted'), true, 1], ['the page moved on', new NoAnswerError('x'), false, 1], ['nothing ever answers', new NoAnswerError('x'), true, 5]])(
    'is not asked about forever: %s', async (_name, error, current, calls) => {
      const read = vi.fn().mockRejectedValue(error);
      expect(await settle(keepAsking(read, () => current), 60_000)).toEqual({ error });
      expect(read).toHaveBeenCalledTimes(calls);
    });
});

describe('awaitRelayAnswer', () => {
  const pending = (update: string) => update === 'pending';
  it('survives polls that were cut off or never answered', async () => {
    const poll = vi.fn().mockResolvedValueOnce('pending').mockRejectedValueOnce(new TypeError('Load failed')).mockImplementationOnce(never).mockResolvedValueOnce('completed');
    expect(await settle(awaitRelayAnswer(poll, pending, () => true, 540_000), 20_000)).toEqual({ value: 'completed' });
  });
  it('ends at once when the relay no longer knows the request', async () => {
    const poll = vi.fn().mockRejectedValue(new Error('Request not found or expired'));
    expect(await settle(awaitRelayAnswer(poll, pending, () => true, 540_000), 0)).toEqual({ error: expect.any(Error) });
  });
  it('gives up on a relay that stays down, on time running out, and on a page that moved on', async () => {
    const down = vi.fn().mockRejectedValue(new TypeError('Load failed'));
    expect(await settle(awaitRelayAnswer(down, pending, () => true, 540_000), 30_000)).toEqual({ error: expect.any(TypeError) });
    expect(await settle(awaitRelayAnswer(async () => 'pending', pending, () => true, 5_000), 6_000)).toEqual({ value: undefined });
    expect(await settle(awaitRelayAnswer(down, pending, () => false, 5_000), 0)).toEqual({ value: undefined });
  });
});
