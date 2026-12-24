import { afterEach, describe, expect, it, vi } from 'vitest';
import { AMOUNTS_PROCESSING, moaEncryptionFrom } from '../lib/moa-encryption';
import { moaErrorMessage } from '../lib/moa-sale';

const A = '0x' + 'a1'.repeat(32);
const Z = '0x' + 'b2'.repeat(32);
const SALE = '0x1111111111111111111111111111111111111111';
const USD = '0x2222222222222222222222222222222222222222';
function sdk() {
  return { encrypt: vi.fn(), permits: { grantPermit: vi.fn(async () => {}) }, decryption: { decryptValues: vi.fn() }, terminate: vi.fn() };
}
const open = (fake: ReturnType<typeof sdk>) => moaEncryptionFrom(fake as never, 0);
afterEach(() => vi.restoreAllMocks());

describe('encrypting', () => {
  it('binds the amount to the contract and the wallet as a 64-bit value', async () => {
    const fake = sdk(); fake.encrypt.mockResolvedValue({ encryptedValues: [A], inputProof: '0x01' });
    expect(await open(fake).encrypt(BigInt(5), SALE, USD)).toEqual({ handle: A, inputProof: '0x01' });
    expect(fake.encrypt).toHaveBeenCalledWith({ values: [{ value: BigInt(5), type: 'euint64' }], contractAddress: SALE, userAddress: USD });
  });
  it.each([[[]], [[A, Z]]])('refuses an answer with %j values', async values => {
    const fake = sdk(); fake.encrypt.mockResolvedValue({ encryptedValues: values, inputProof: '0x01' });
    await expect(open(fake).encrypt(BigInt(5), SALE, USD)).rejects.toThrow(/one encrypted amount/);
  });
});

describe('revealing', () => {
  const refs = [{ handle: A, contract: SALE }, { handle: Z, contract: USD }];
  it('asks for one signature covering every contract and keeps the order', async () => {
    const fake = sdk(); fake.decryption.decryptValues.mockResolvedValue({ [Z]: BigInt(2), [A]: BigInt(0) });
    expect(await open(fake).reveal(refs, [SALE, USD])).toEqual([BigInt(0), BigInt(2)]);
    expect(fake.permits.grantPermit).toHaveBeenCalledExactlyOnceWith([SALE, USD]);
  });
  it('waits for a value that is still being computed', async () => {
    const fake = sdk();
    fake.decryption.decryptValues.mockRejectedValueOnce({ code: 'DECRYPTION_FAILED' }).mockRejectedValueOnce({ code: 'RELAYER_REQUEST_FAILED' }).mockResolvedValue({ [A]: BigInt(1), [Z]: BigInt(2) });
    expect(await open(fake).reveal(refs, [SALE])).toEqual([BigInt(1), BigInt(2)]);
    expect(fake.permits.grantPermit).toHaveBeenCalledTimes(1);
  });
  it('gives up after six tries', async () => {
    const fake = sdk(); fake.decryption.decryptValues.mockRejectedValue({ code: 'DECRYPTION_FAILED' });
    await expect(open(fake).reveal(refs, [SALE])).rejects.toMatchObject({ code: 'DECRYPTION_FAILED' });
    expect(fake.decryption.decryptValues).toHaveBeenCalledTimes(6);
  });
  it('says the amounts are still being processed instead of asking for minutes', async () => {
    const fake = sdk();
    fake.decryption.decryptValues.mockRejectedValue({ code: 'RELAYER_REQUEST_FAILED', cause: { relayerApiError: { label: 'readiness_check_timed_out' } } });
    const failure = await open(fake).reveal(refs, [SALE]).then(() => null, cause => cause);
    expect(failure).toMatchObject({ code: AMOUNTS_PROCESSING });
    expect(moaErrorMessage(failure)).toMatch(/still processing your amounts/);
    expect(fake.decryption.decryptValues).toHaveBeenCalledTimes(1);
  });
  it.each(['NOT_ENTITLED', 'SIGNING_REJECTED', undefined])('does not retry %s', async code => {
    const fake = sdk(); fake.decryption.decryptValues.mockRejectedValue({ code });
    await expect(open(fake).reveal(refs, [SALE])).rejects.toMatchObject({ code });
    expect(fake.decryption.decryptValues).toHaveBeenCalledTimes(1);
  });
  it('a declined signature reads nothing', async () => {
    const fake = sdk(); fake.permits.grantPermit.mockRejectedValue({ code: 'SIGNING_REJECTED' });
    await expect(open(fake).reveal(refs, [SALE])).rejects.toMatchObject({ code: 'SIGNING_REJECTED' });
    expect(fake.decryption.decryptValues).not.toHaveBeenCalled();
  });
  it('a missing value is an error, never zero', async () => {
    const fake = sdk(); fake.decryption.decryptValues.mockResolvedValue({ [A]: BigInt(1) });
    await expect(open(fake).reveal(refs, [SALE])).rejects.toThrow(/without a value/);
  });
});
