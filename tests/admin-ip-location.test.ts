import { describe, expect, it } from 'vitest';
import { normalizeDevice } from '../src/admin/devices';
import { ipLocation } from '../src/admin/ip-location';

describe('offline Admin IP location', () => {
  it('retains the stored address and adds the region to the device response', () => {
    const ip = ' ::ffff:120.24.78.68 ';
    expect(normalizeDevice({ id: 1, ip }, null)).toMatchObject({ ip, ipLocation: '广东省 · 深圳市' });
    expect(normalizeDevice({ id: 1 }, null)).toMatchObject({ ip: '', ipLocation: '' });
  });

  it.each([
    ['180.76.76.76', '北京市'], ['2400:3200::1', '浙江省 · 杭州市'],
    ['8.8.8.8', '美国 · California'], ['10.0.0.1', '内网地址'],
    ['::ffff:192.168.2.4', '内网地址'], ['100.64.0.1', '内网地址'],
    ['fc00::1', '内网地址'], ['fe80::1', '内网地址'], ['::1', '本机回环地址'],
    ['127.0.0.1', '本机回环地址'], ['203.0.113.1', '保留地址'], ['::', '保留地址'],
    ['2001:db8::1', '保留地址'], [' ', ''], ['bad input', '归属地未知'],
    ['120.24.78.68, 10.0.0.1', '归属地未知'],
  ])('labels %s', (ip, expected) => expect(ipLocation(ip)).toEqual(expected));
});
