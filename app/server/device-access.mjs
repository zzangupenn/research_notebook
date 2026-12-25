import { isIP } from 'node:net';

const header = (headers, name) => headers instanceof Headers ? headers.get(name) : headers[name];
export function normalizedAddress(value) {
  if (typeof value !== 'string') return null;
  const address = value.trim();
  if (!isIP(address)) return null;
  if (isIP(address) === 4) return address;
  const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  const mapped = canonical.match(/^::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})$/);
  return mapped ? [parseInt(mapped[1], 16) >> 8, parseInt(mapped[1], 16) & 255, parseInt(mapped[2], 16) >> 8, parseInt(mapped[2], 16) & 255].join('.') : canonical;
}
export function forwardedAddress(headers) { return normalizedAddress(header(headers, 'x-forwarded-for')); }
export function blockedDevice(headers, policy) {
  const blocked = policy?.blockedDevices;
  if (blocked === undefined) return false;
  if (!Array.isArray(blocked) || blocked.some(device => !Array.isArray(device?.addresses) || !device.addresses.length || device.addresses.some(value => !normalizedAddress(value)))) throw new Error('Invalid blocked-device policy.');
  if (!blocked.length) return false;
  const forwarded = header(headers, 'x-forwarded-for');
  // Only Serve can reach these loopback backends remotely. Its verified source
  // replaces X-Forwarded-For, rather than accepting a client-supplied chain.
  if (forwarded === undefined || forwarded === null) return false;
  const address = normalizedAddress(forwarded);
  if (!address) return true;
  return blocked.some(device => Array.isArray(device.addresses) && device.addresses.some(value => normalizedAddress(value) === address));
}
