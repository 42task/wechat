import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import type { Lookup } from 'ip2region';

// The project targets CommonJS with legacy TypeScript module resolution.
const { IP2Region } = require('ip2region/node') as {
  IP2Region: new (options: { families: number[] }) => Lookup;
};
const countries = new Intl.DisplayNames('zh-CN', { type: 'region', fallback: 'none' });
const databases = new Map<number, Lookup | null>();

// Load each offline database at most once, and only for families seen in Admin.
function database(family: number) {
  if (!databases.has(family)) {
    try {
      databases.set(family, new IP2Region({ families: [family] }));
    } catch {
      console.warn(`Admin IPv${family} location database unavailable`);
      databases.set(family, null);
    }
  }
  return databases.get(family);
}

export function ipLocation(raw: string): string {
  const ip = raw.trim();
  if (!ip) return '';
  const unknown = '归属地未知';
  if (!isIP(ip)) return unknown;
  try {
    const address = ipaddr.process(ip); // Includes IPv4-mapped IPv6.
    const range = address.range();
    if (['private', 'uniqueLocal', 'linkLocal', 'carrierGradeNat'].includes(range)) return '内网地址';
    if (range === 'loopback') return '本机回环地址';
    if (range !== 'unicast') return '保留地址';

    const result = database(address.kind() === 'ipv4' ? 4 : 6)?.lookup(address.toString());
    if (!result) return unknown;
    const { country, subdivisions, city } = result;
    const region = subdivisions?.[0]?.name;
    const code = country?.code;
    const name = code && /^[A-Z]{2}$/.test(code) ? countries.of(code) ?? country?.name : country?.name;
    const parts = [code === 'CN' && (region || city?.name) ? '' : name, region, city?.name];
    return [...new Set(parts.filter(Boolean))].join(' · ') || unknown;
  } catch {
    // A malformed legacy record or lookup failure must never hide the device list.
    return unknown;
  }
}
