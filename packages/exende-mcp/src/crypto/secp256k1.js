// Minimal secp256k1 ECDSA for Ethereum signatures: RFC 6979 deterministic nonces,
// low-s normalisation and public-key recovery. Dependency-free (BigInt + node:crypto HMAC).

import { createHmac } from 'node:crypto';
import { keccak256 } from './keccak.js';
import { bigIntToBytes, bytesToBigInt, bytesToHex, concatBytes, hexToBytes } from './bytes.js';

export const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
export const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const G = {
  x: 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  y: 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
};

const mod = (a, m = P) => {
  const r = a % m;
  return r >= 0n ? r : r + m;
};

function inv(a, m = P) {
  let [oldR, r] = [mod(a, m), m];
  let [oldS, s] = [1n, 0n];
  while (r !== 0n) {
    const q = oldR / r;
    [oldR, r] = [r, oldR - q * r];
    [oldS, s] = [s, oldS - q * s];
  }
  if (oldR !== 1n) throw new Error('No modular inverse');
  return mod(oldS, m);
}

function powMod(base, exp, m) {
  let result = 1n;
  let b = mod(base, m);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return result;
}

function pointAdd(p1, p2) {
  if (!p1) return p2;
  if (!p2) return p1;
  let lambda;
  if (p1.x === p2.x) {
    if (mod(p1.y + p2.y) === 0n) return null;
    lambda = mod(3n * p1.x * p1.x * inv(2n * p1.y));
  } else {
    lambda = mod((p2.y - p1.y) * inv(p2.x - p1.x));
  }
  const x = mod(lambda * lambda - p1.x - p2.x);
  const y = mod(lambda * (p1.x - x) - p1.y);
  return { x, y };
}

function pointMul(k, point = G) {
  let result = null;
  let addend = point;
  let n = k;
  while (n > 0n) {
    if (n & 1n) result = pointAdd(result, addend);
    addend = pointAdd(addend, addend);
    n >>= 1n;
  }
  return result;
}

function hmac(key, ...data) {
  const h = createHmac('sha256', key);
  for (const d of data) h.update(d);
  return new Uint8Array(h.digest());
}

function rfc6979Nonces(privKey, digest) {
  const x = bigIntToBytes(privKey);
  const h1 = bigIntToBytes(mod(bytesToBigInt(digest), N));
  let V = new Uint8Array(32).fill(1);
  let K = new Uint8Array(32).fill(0);
  K = hmac(K, V, Uint8Array.of(0), x, h1);
  V = hmac(K, V);
  K = hmac(K, V, Uint8Array.of(1), x, h1);
  V = hmac(K, V);
  return {
    next() {
      for (;;) {
        V = hmac(K, V);
        const k = bytesToBigInt(V);
        if (k >= 1n && k < N) return k;
        K = hmac(K, V, Uint8Array.of(0));
        V = hmac(K, V);
      }
    },
    reject() {
      K = hmac(K, V, Uint8Array.of(0));
      V = hmac(K, V);
    },
  };
}

export function parsePrivateKey(hex) {
  const bytes = hexToBytes(hex.trim());
  if (bytes.length !== 32) throw new Error('Private key must be 32 bytes (64 hex characters)');
  const d = bytesToBigInt(bytes);
  if (d <= 0n || d >= N) throw new Error('Private key out of range');
  return d;
}

export function getPublicKey(privKey) {
  const pt = pointMul(privKey);
  return concatBytes(bigIntToBytes(pt.x), bigIntToBytes(pt.y)); // 64 bytes, uncompressed without 0x04
}

export function toChecksumAddress(addr) {
  const lower = addr.toLowerCase().replace(/^0x/, '');
  const hash = bytesToHex(keccak256(lower), false);
  let out = '0x';
  for (let i = 0; i < 40; i++) out += parseInt(hash[i], 16) >= 8 ? lower[i].toUpperCase() : lower[i];
  return out;
}

export function publicKeyToAddress(pub64) {
  return toChecksumAddress(bytesToHex(keccak256(pub64).slice(12)));
}

/** Sign a 32-byte digest. Returns { r, s, recovery } with low-s. */
export function signDigest(digest, privKey) {
  const e = mod(bytesToBigInt(digest), N);
  const nonces = rfc6979Nonces(privKey, digest);
  for (;;) {
    const k = nonces.next();
    const R = pointMul(k);
    const r = mod(R.x, N);
    if (r === 0n) {
      nonces.reject();
      continue;
    }
    let s = mod(inv(k, N) * (e + r * privKey), N);
    if (s === 0n) {
      nonces.reject();
      continue;
    }
    let recovery = (R.y & 1n ? 1 : 0) | (R.x >= N ? 2 : 0);
    if (s > N / 2n) {
      s = N - s;
      recovery ^= 1;
    }
    return { r, s, recovery };
  }
}

/** Recover the 64-byte public key from a digest and signature. */
export function recoverPublicKey(digest, r, s, recovery) {
  const x = r + (recovery & 2 ? N : 0n);
  if (x >= P) throw new Error('Invalid signature');
  const alpha = mod(x * x * x + 7n);
  let y = powMod(alpha, (P + 1n) / 4n, P);
  if (mod(y * y) !== alpha) throw new Error('Invalid signature');
  if ((y & 1n) !== BigInt(recovery & 1)) y = P - y;
  const R = { x, y };
  const e = mod(bytesToBigInt(digest), N);
  const rInv = inv(r, N);
  const u1 = mod(-e * rInv, N);
  const u2 = mod(s * rInv, N);
  const Q = pointAdd(pointMul(u1), pointMul(u2, R));
  if (!Q) throw new Error('Invalid signature');
  return concatBytes(bigIntToBytes(Q.x), bigIntToBytes(Q.y));
}

/** 65-byte Ethereum signature hex: r || s || v (v = 27/28). */
export function signatureToHex({ r, s, recovery }) {
  return bytesToHex(concatBytes(bigIntToBytes(r), bigIntToBytes(s), Uint8Array.of(27 + (recovery & 1))));
}

export function recoverAddress(digest, sigHex) {
  const sig = hexToBytes(sigHex);
  if (sig.length !== 65) throw new Error('Signature must be 65 bytes');
  const r = bytesToBigInt(sig.slice(0, 32));
  const s = bytesToBigInt(sig.slice(32, 64));
  let v = sig[64];
  if (v >= 27) v -= 27;
  return publicKeyToAddress(recoverPublicKey(digest, r, s, v));
}
