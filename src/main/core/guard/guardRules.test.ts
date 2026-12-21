import { describe, expect, it } from 'vitest';
import { checkUpstream, classifyAddress, decideHost, normalizeHost, parseEntry } from './guardRules';

describe('normalizeHost', () => {
  it.each([
    ['Staging.QA.Test', 'staging.qa.test'],
    ['staging.qa.test.', 'staging.qa.test'],
    ['bücher.qa.test', 'xn--bcher-kva.qa.test'],
    ['BÜCHER.qa.test', 'xn--bcher-kva.qa.test'],
    ['127.1', '127.0.0.1'],
    ['0x7f.0.0.1', '127.0.0.1'],
    ['2130706433', '127.0.0.1'],
    ['0177.0.0.1', '127.0.0.1'],
    ['[::1]', '::1'],
    ['0:0:0:0:0:0:0:1', '::1'],
    ['::FFFF:127.0.0.1', '::ffff:7f00:1'],
    ['st%61ging.qa.test', 'staging.qa.test'],
  ])('%s -> %s', (raw, canon) => expect(normalizeHost(raw)).toBe(canon));

  it.each(['', ' ', 'a b.test', 'host:80', 'user@host', 'host/path', '[::1', 'a..b', '.', '..', '-.x', 'a.-b-.c', `${'a'.repeat(64)}.test`, 'x'.repeat(400)])('rejects %j', (raw) =>
    expect(normalizeHost(raw)).toBeNull(),
  );
});

describe('decideHost', () => {
  const rules = { allow: ['staging.qa.test', '*.cdn.qa.test', '10.0.0.5', 'Bücher.QA.test'], deny: ['admin.cdn.qa.test'] };
  it.each([
    ['staging.qa.test', true],
    ['STAGING.qa.test.', true],
    ['sub.staging.qa.test', false], // exact entries do not cover subdomains
    ['evil-staging.qa.test', false],
    ['stagingXqa.test', false],
    ['img.cdn.qa.test', true],
    ['a.b.cdn.qa.test', true],
    ['cdn.qa.test', false], // "*." covers subdomains only
    ['evilcdn.qa.test', false],
    ['admin.cdn.qa.test', false], // deny wins over a wildcard allow
    ['xn--bcher-kva.qa.test', true],
    ['bücher.qa.test', true],
    ['10.0.0.5', true],
    ['10.0.0.6', false],
    ['10.0.5', true], // shorthand for the listed 10.0.0.5
    ['127.0.0.1', false],
    ['::1', false],
    ['prod.qa.test', false],
  ])('%s -> %s', (host, allowed) => expect(decideHost(host, rules).allow).toBe(allowed));

  it('deny wins over an exact allow, and covers shorthand IPs', () => {
    expect(decideHost('staging.qa.test', { allow: ['staging.qa.test'], deny: ['staging.qa.test'] })).toMatchObject({ allow: false, reason: 'denied' });
    expect(decideHost('10.0.5', { allow: ['10.0.0.5'], deny: ['10.0.0.5'] }).allow).toBe(false);
  });

  it('wildcards never match IP addresses, and "*.<ip>" entries are ignored', () => {
    expect(parseEntry('*.0.0.1')).toBeNull();
    expect(decideHost('127.0.0.1', { allow: ['*.0.0.1'], deny: [] }).allow).toBe(false);
  });

  it('reports whether the allow entry was exact', () => {
    expect(decideHost('staging.qa.test', rules).exact).toBe(true);
    expect(decideHost('img.cdn.qa.test', rules).exact).toBe(false);
  });

  it('a bad host is denied, and a bad rule entry matches nothing', () => {
    expect(decideHost('a b', rules)).toMatchObject({ allow: false, reason: 'invalid host' });
    expect(decideHost('x', { allow: ['bad entry'], deny: [] }).allow).toBe(false);
  });
});

describe('classifyAddress', () => {
  it.each([
    ['8.8.8.8', 'public'],
    ['203.0.113.10', 'public'],
    ['127.0.0.1', 'loopback'],
    ['127.255.1.2', 'loopback'],
    ['0.0.0.0', 'unspecified'],
    ['10.1.2.3', 'private'],
    ['172.16.0.1', 'private'],
    ['172.31.255.255', 'private'],
    ['172.32.0.1', 'public'],
    ['192.168.1.1', 'private'],
    ['100.64.0.1', 'private'],
    ['169.254.169.254', 'link-local'],
    ['224.0.0.1', 'multicast'],
    ['255.255.255.255', 'reserved'],
    ['::1', 'loopback'],
    ['::', 'unspecified'],
    ['fd00::1', 'private'],
    ['fe80::1', 'link-local'],
    ['fe80::1%lo0', 'link-local'],
    ['ff02::1', 'multicast'],
    ['::ffff:127.0.0.1', 'loopback'],
    ['::ffff:7f00:1', 'loopback'],
    ['::ffff:10.0.0.1', 'private'],
    ['64:ff9b::a00:1', 'private'],
    ['::127.0.0.1', 'reserved'],
    ['2606:4700::1111', 'public'],
    ['not-an-ip', 'reserved'],
  ])('%s -> %s', (a, c) => expect(classifyAddress(a)).toBe(c));
});

describe('checkUpstream (after DNS)', () => {
  const rules = { allow: ['staging.qa.test', '*.cdn.qa.test', '10.9.9.9', '127.0.0.1'], deny: [] };
  it('public addresses pass', () => expect(checkUpstream('8.8.8.8', 'img.cdn.qa.test', rules)).toBeNull());
  it('a wildcard-allowed name may not reach loopback, private or link-local addresses', () => {
    expect(checkUpstream('127.0.0.2', 'img.cdn.qa.test', rules)).toMatch(/loopback/);
    expect(checkUpstream('10.1.1.1', 'img.cdn.qa.test', rules)).toMatch(/private/);
    expect(checkUpstream('169.254.169.254', 'img.cdn.qa.test', rules)).toMatch(/link-local/);
    expect(checkUpstream('::ffff:192.168.0.1', 'img.cdn.qa.test', rules)).toMatch(/private/);
  });
  it('an exactly listed name may reach a private address (staging on the office network), never loopback', () => {
    expect(checkUpstream('10.1.1.1', 'staging.qa.test', rules)).toBeNull();
    expect(checkUpstream('127.0.0.2', 'staging.qa.test', rules)).toMatch(/loopback/);
    expect(checkUpstream('0.0.0.0', 'staging.qa.test', rules)).toMatch(/unspecified/);
    expect(checkUpstream('224.0.0.1', 'staging.qa.test', rules)).toMatch(/multicast/);
  });
  it('a listed address is always allowed', () => {
    expect(checkUpstream('10.9.9.9', 'img.cdn.qa.test', rules)).toBeNull();
    expect(checkUpstream('127.0.0.1', 'img.cdn.qa.test', rules)).toBeNull();
  });
});
