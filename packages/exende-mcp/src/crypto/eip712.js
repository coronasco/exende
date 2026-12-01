// EIP-712 typed-data hashing (structs, strings, bytes, bytesN, address, bool, (u)intN, arrays).

import { keccak256 } from './keccak.js';
import { bigIntToBytes, concatBytes, hexToBytes } from './bytes.js';

const utf8 = (s) => new TextEncoder().encode(s);

function baseType(t) {
  return t.replace(/\[\d*\]$/, '');
}

function collectDeps(type, types, found = new Set()) {
  const b = baseType(type);
  if (found.has(b) || !types[b]) return found;
  found.add(b);
  for (const field of types[b]) collectDeps(field.type, types, found);
  return found;
}

export function encodeType(primary, types) {
  const deps = [...collectDeps(primary, types)].filter((t) => t !== primary).sort();
  return [primary, ...deps]
    .map((t) => `${t}(${types[t].map((f) => `${f.type} ${f.name}`).join(',')})`)
    .join('');
}

export function typeHash(primary, types) {
  return keccak256(utf8(encodeType(primary, types)));
}

function encodeValue(type, value, types) {
  if (types[type]) return hashStruct(type, value, types);

  const arr = type.match(/^(.*)\[(\d*)\]$/);
  if (arr) {
    const inner = arr[1];
    return keccak256(concatBytes(...value.map((v) => encodeValue(inner, v, types))));
  }
  if (type === 'string') return keccak256(utf8(value));
  if (type === 'bytes') return keccak256(typeof value === 'string' ? hexToBytes(value) : value);
  if (type === 'address') {
    const b = hexToBytes(value);
    if (b.length !== 20) throw new Error('Invalid address: ' + value);
    return concatBytes(new Uint8Array(12), b);
  }
  if (type === 'bool') return bigIntToBytes(value ? 1n : 0n);

  const bytesN = type.match(/^bytes(\d+)$/);
  if (bytesN) {
    const b = typeof value === 'string' ? hexToBytes(value) : value;
    if (b.length !== Number(bytesN[1])) throw new Error(`Expected ${type}`);
    const out = new Uint8Array(32);
    out.set(b);
    return out;
  }

  const int = type.match(/^(u?)int(\d*)$/);
  if (int) {
    let v = BigInt(value);
    if (int[1] === 'u' && v < 0n) throw new Error(`Negative value for ${type}`);
    if (v < 0n) v = (1n << 256n) + v;
    return bigIntToBytes(v);
  }
  throw new Error('Unsupported EIP-712 type: ' + type);
}

export function hashStruct(primary, data, types) {
  const fields = types[primary].map((f) => encodeValue(f.type, data[f.name], types));
  return keccak256(concatBytes(typeHash(primary, types), ...fields));
}

export function domainFields(domain) {
  const all = [
    { name: 'name', type: 'string' },
    { name: 'version', type: 'string' },
    { name: 'chainId', type: 'uint256' },
    { name: 'verifyingContract', type: 'address' },
    { name: 'salt', type: 'bytes32' },
  ];
  return all.filter((f) => domain[f.name] !== undefined);
}

export function hashTypedData({ domain, types, primaryType, message }) {
  const allTypes = { EIP712Domain: domainFields(domain), ...types };
  return keccak256(
    concatBytes(
      Uint8Array.of(0x19, 0x01),
      hashStruct('EIP712Domain', domain, allTypes),
      hashStruct(primaryType, message, allTypes),
    ),
  );
}
