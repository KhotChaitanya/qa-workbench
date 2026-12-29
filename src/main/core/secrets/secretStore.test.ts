import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SecretStore, SecretUnavailableError, type SecretCrypto } from './secretStore';

/** Test crypto: XOR with a key, "rotatable", and able to lose its key like a Keychain after an unsigned update. */
function fakeCrypto() {
  const s = { key: 0x5a, available: true, rotateNext: false, calls: { encrypt: 0 } };
  const xor = (b: Buffer, k: number) => Buffer.from(b.map((x) => x ^ k));
  const crypto: SecretCrypto = {
    isAvailable: async () => s.available,
    encrypt: async (plain) => {
      s.calls.encrypt++;
      return Buffer.concat([Buffer.from([s.key]), xor(Buffer.from(plain, 'utf8'), s.key)]);
    },
    decrypt: async (blob) => {
      if (blob[0] !== s.key) throw new Error('key not available');
      const out = { value: xor(blob.subarray(1), s.key).toString('utf8'), shouldReEncrypt: s.rotateNext };
      s.rotateNext = false;
      return out;
    },
  };
  return { crypto, s };
}

let tmp: string;
let dir: string;
beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-sec-')));
  dir = path.join(tmp, 'userData', 'secrets');
});
afterEach(() => fs.rm(tmp, { recursive: true, force: true }));

describe('SecretStore', () => {
  it('stores encrypted values and reads them back; nothing readable on disk', async () => {
    const { crypto } = fakeCrypto();
    const st = new SecretStore(dir, crypto);
    await st.set('jira:demo.atlassian.net', 'jira-token-ABC123');
    await st.set('acct:demo:admin-01', 'Staging#Pass1');
    expect(await st.get('jira:demo.atlassian.net')).toEqual({ state: 'ok', value: 'jira-token-ABC123' });
    expect(await st.status('acct:demo:admin-01')).toBe('ok');
    const names = await fs.readdir(dir);
    expect(names).toHaveLength(2);
    for (const n of names) {
      expect(n).toMatch(/^[0-9a-f]{40}\.json$/); // the reference never becomes a path
      const text = await fs.readFile(path.join(dir, n), 'utf8');
      expect(text).not.toMatch(/jira-token-ABC123|Staging#Pass1/);
    }
  });

  it.runIf(process.platform !== 'win32')('files and folder are owner-only', async () => {
    const st = new SecretStore(dir, fakeCrypto().crypto);
    await st.set('jira:x', 'token-value');
    expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
    expect((await fs.stat(path.join(dir, (await fs.readdir(dir))[0]!))).mode & 0o777).toBe(0o600);
  });

  it('missing, deleted and overwritten values', async () => {
    const st = new SecretStore(dir, fakeCrypto().crypto);
    expect(await st.get('acct:demo:viewer-01')).toEqual({ state: 'missing' });
    await st.set('acct:demo:viewer-01', 'first-pass');
    await st.set('acct:demo:viewer-01', 'second-pass');
    expect(await st.get('acct:demo:viewer-01')).toEqual({ state: 'ok', value: 'second-pass' });
    await st.delete('acct:demo:viewer-01');
    expect(await st.status('acct:demo:viewer-01')).toBe('missing');
  });

  it('a value that can no longer be decrypted is "unreadable" (re-prompt), never an exception', async () => {
    const { crypto, s } = fakeCrypto();
    const st = new SecretStore(dir, crypto);
    await st.set('jira:x', 'token-value');
    s.key = 0x11; // Keychain access lost after an unsigned update
    const r = await st.get('jira:x');
    expect(r.state).toBe('unreadable');
    expect(r.state === 'unreadable' && r.reason).toMatch(/enter it again/);
    await st.set('jira:x', 'token-value-2'); // the QA enters it again
    expect(await st.get('jira:x')).toEqual({ state: 'ok', value: 'token-value-2' });
  });

  it('a damaged or swapped file is "unreadable"', async () => {
    const st = new SecretStore(dir, fakeCrypto().crypto);
    await st.set('acct:a:one', 'pass-one');
    await st.set('acct:a:two', 'pass-two');
    const [f1, f2] = await fs.readdir(dir);
    // a file copied over another reference's file must not hand out the wrong secret
    await fs.copyFile(path.join(dir, f1!), path.join(dir, f2!));
    const results = [await st.status('acct:a:one'), await st.status('acct:a:two')].sort();
    expect(results).toEqual(['ok', 'unreadable']);
    await fs.writeFile(path.join(dir, f1!), '{oops');
    expect((await st.get('acct:a:one')).state).toBe('unreadable');
  });

  it('re-encrypts when the OS says the key was rotated', async () => {
    const { crypto, s } = fakeCrypto();
    const st = new SecretStore(dir, crypto);
    await st.set('jira:x', 'token-value');
    s.rotateNext = true;
    expect(await st.get('jira:x')).toEqual({ state: 'ok', value: 'token-value' });
    expect(s.calls.encrypt).toBe(2);
  });

  it('refuses to save when secure storage is not available, and refuses bad references and sizes', async () => {
    const { crypto, s } = fakeCrypto();
    const st = new SecretStore(dir, crypto);
    s.available = false;
    await expect(st.set('jira:x', 'v-123')).rejects.toThrow(SecretUnavailableError);
    s.available = true;
    for (const bad of ['../x', 'Jira:x', 'a/b', '']) await expect(st.set(bad, 'v-123')).rejects.toThrow(/invalid secret reference/);
    await expect(st.get('../x')).rejects.toThrow(/invalid secret reference/);
    await expect(st.set('jira:x', '')).rejects.toThrow(/1 to 10000/);
  });

  it('lists references by prefix without decrypting, skipping damaged and foreign files', async () => {
    const { crypto, s } = fakeCrypto();
    const st = new SecretStore(dir, crypto);
    expect(await st.refs('ai:')).toEqual([]); // no folder yet
    await st.set('ai:p00000001:abcdef12', 'k-1');
    await st.set('ai:p00000002:abcdef12', 'k-2');
    await st.set('jira:token', 't-1');
    await fs.writeFile(path.join(dir, `${'0'.repeat(40)}.json`), '{bad');
    await fs.writeFile(path.join(dir, 'notes.txt'), 'x');
    const files = (await fs.readdir(dir)).filter((n) => /^[a-f0-9]{40}\.json$/.test(n) && !n.startsWith('0000'));
    await fs.copyFile(path.join(dir, files[0]!), path.join(dir, `${'f'.repeat(40)}.json`)); // a copy under a name that is not its ref's
    s.key = 0x11; // values no longer decryptable: listing must not need them
    expect((await st.refs('ai:')).sort()).toEqual(['ai:p00000001:abcdef12', 'ai:p00000002:abcdef12']);
    expect(await st.refs('jira:')).toEqual(['jira:token']);
  });
});
