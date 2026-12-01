import { hashTypedData } from './eip712.js';
import {
  getPublicKey,
  parsePrivateKey,
  publicKeyToAddress,
  signDigest,
  signatureToHex,
} from './secp256k1.js';

export function createWallet(privateKeyHex) {
  const d = parsePrivateKey(privateKeyHex);
  const address = publicKeyToAddress(getPublicKey(d));
  return {
    address,
    signTypedData(typedData) {
      return signatureToHex(signDigest(hashTypedData(typedData), d));
    },
  };
}
