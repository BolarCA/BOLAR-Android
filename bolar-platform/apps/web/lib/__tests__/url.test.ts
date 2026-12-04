import { describe, expect, it } from 'vitest';
import { safeHttpLink, safeNextPath } from '../url';

describe('safeNextPath (pass 2C #4)', () => {
  it('keeps same-origin relative paths with query and hash', () => {
    expect(safeNextPath('/manager/leases?status=review#top')).toBe('/manager/leases?status=review#top');
    expect(safeNextPath('/')).toBe('/');
  });
  it('rejects protocol-relative, backslash and absolute targets', () => {
    expect(safeNextPath('//evil.test/login', '/home')).toBe('/home');
    expect(safeNextPath('/\\evil.test/login', '/home')).toBe('/home');
    expect(safeNextPath('https://evil.test/login', '/home')).toBe('/home');
    expect(safeNextPath('javascript:alert(1)', '/home')).toBe('/home');
    expect(safeNextPath('manager', '/home')).toBe('/home');
    expect(safeNextPath('/x\nSet-Cookie: a=b', '/home')).toBe('/home');
    expect(safeNextPath(null, '/home')).toBe('/home');
    expect(safeNextPath('', '/home')).toBe('/home');
  });
});

describe('safeHttpLink (pass 2C #5)', () => {
  it('returns http(s) links with their host and nothing else', () => {
    expect(safeHttpLink('https://www.hud.gov/topics/x')).toEqual({ href: 'https://www.hud.gov/topics/x', host: 'www.hud.gov' });
    expect(safeHttpLink('http://leginfo.legislature.ca.gov/a?b=1')).toMatchObject({ host: 'leginfo.legislature.ca.gov' });
    expect(safeHttpLink('javascript:alert(document.cookie)')).toBeNull();
    expect(safeHttpLink('data:text/html,hi')).toBeNull();
    expect(safeHttpLink('file:///etc/passwd')).toBeNull();
    expect(safeHttpLink('not a url')).toBeNull();
    expect(safeHttpLink(null)).toBeNull();
  });
});
