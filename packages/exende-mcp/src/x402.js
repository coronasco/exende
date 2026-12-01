// x402 v2 client for Exende: exact scheme, USDC on Base (eip155:8453), EIP-3009 authorization.
// Includes hard spending limits so an agent can never spend more than the user allowed.

import { randomBytes } from 'node:crypto';
import { createWallet } from './crypto/wallet.js';
import { bytesToHex } from './crypto/bytes.js';

export const BASE_NETWORK = 'eip155:8453';
export const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const USDC_DECIMALS = 6;

const TRANSFER_WITH_AUTHORIZATION = [
  { name: 'from', type: 'address' },
  { name: 'to', type: 'address' },
  { name: 'value', type: 'uint256' },
  { name: 'validAfter', type: 'uint256' },
  { name: 'validBefore', type: 'uint256' },
  { name: 'nonce', type: 'bytes32' },
];

export class PaymentError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'PaymentError';
    this.details = details;
  }
}

function b64encodeJson(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
}

function b64decodeJson(value) {
  try {
    return JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

export function atomicToUsd(atomic) {
  return Number(BigInt(atomic)) / 10 ** USDC_DECIMALS;
}

function usdToAtomic(usd, label) {
  const match = /^(\d*)\.?(\d{0,6})$/.exec(String(usd).trim());
  if (!match || (!match[1] && !match[2])) {
    throw new PaymentError(`${label} must be a nonnegative USD amount with at most six fractional digits.`);
  }
  return BigInt(match[1] || 0) * 1_000_000n + BigInt(match[2].padEnd(USDC_DECIMALS, '0'));
}

export function newPaymentIdentifier() {
  return 'pay_' + randomBytes(16).toString('hex');
}

export class X402Payer {
  /**
   * @param {object} opts
   * @param {string} opts.privateKey  hex private key of a dedicated hot wallet
   * @param {number} opts.maxPerRequestUsd  hard cap per paid request
   * @param {number} opts.sessionBudgetUsd  hard cap for the lifetime of this process
   * @param {string} [opts.expectedPayTo]  optional pinned recipient address
   */
  constructor({ privateKey, maxPerRequestUsd = 0.25, sessionBudgetUsd = 1, expectedPayTo }) {
    this.wallet = createWallet(privateKey);
    this.maxPerRequest = usdToAtomic(maxPerRequestUsd, 'EXENDE_MAX_PRICE_USD');
    this.budget = usdToAtomic(sessionBudgetUsd, 'EXENDE_BUDGET_USD');
    this.spent = 0n;
    this.reserved = 0n;
    this.unconfirmed = 0n;
    this.expectedPayTo = expectedPayTo ? expectedPayTo.toLowerCase() : null;
    this.payments = [];
  }

  get address() {
    return this.wallet.address;
  }

  status() {
    return {
      wallet: this.address,
      network: BASE_NETWORK,
      spent_usd: atomicToUsd(this.spent),
      session_budget_usd: atomicToUsd(this.budget),
      reserved_usd: atomicToUsd(this.reserved),
      unconfirmed_usd: atomicToUsd(this.unconfirmed),
      remaining_usd: atomicToUsd(this.budget - this.spent - this.reserved - this.unconfirmed),
      max_per_request_usd: atomicToUsd(this.maxPerRequest),
      payments: this.payments,
    };
  }

  /** Parse a 402 response into a v2 PaymentRequired object. */
  static async readChallenge(res) {
    const header = res.headers.get('payment-required');
    let challenge = header ? b64decodeJson(header) : null;
    if (!challenge) {
      try {
        const body = await res.clone().json();
        if (body && Array.isArray(body.accepts)) challenge = body;
      } catch {
        /* ignore */
      }
    }
    return challenge;
  }

  selectRequirement(challenge) {
    if (!challenge || !Array.isArray(challenge.accepts)) {
      throw new PaymentError('The server returned 402 without a readable x402 challenge.');
    }
    if (challenge.x402Version !== 2) {
      throw new PaymentError(`Unsupported x402 version: ${challenge.x402Version}`);
    }
    const req = challenge.accepts.find(
      (a) =>
        a?.scheme === 'exact' &&
        a.network === BASE_NETWORK &&
        typeof a.asset === 'string' &&
        a.asset.toLowerCase() === BASE_USDC.toLowerCase(),
    );
    if (!req) {
      throw new PaymentError('No supported payment option (exact USDC on Base) in the challenge.', {
        accepts: challenge.accepts,
      });
    }
    if (!/^0x[0-9a-fA-F]{40}$/.test(req.payTo || '')) {
      throw new PaymentError('Challenge has an invalid payTo address.');
    }
    if (this.expectedPayTo && req.payTo.toLowerCase() !== this.expectedPayTo) {
      throw new PaymentError(`Refusing to pay unexpected recipient ${req.payTo}.`);
    }
    if (typeof req.amount !== 'string' || !/^[1-9]\d{0,77}$/.test(req.amount)) throw new PaymentError('Challenge has an invalid amount.');
    const amount = BigInt(req.amount);
    if (amount > this.maxPerRequest) {
      throw new PaymentError(
        `Price $${atomicToUsd(amount)} is above the per-request limit of $${atomicToUsd(this.maxPerRequest)} (EXENDE_MAX_PRICE_USD).`,
      );
    }
    if (this.spent + this.reserved + this.unconfirmed + amount > this.budget) {
      throw new PaymentError(
        `Session budget exhausted: committed $${atomicToUsd(this.spent + this.reserved + this.unconfirmed)} of $${atomicToUsd(this.budget)}; this call costs $${atomicToUsd(amount)} (EXENDE_BUDGET_USD).`,
      );
    }
    return { ...req, amount: amount.toString() };
  }

  buildPaymentHeader(challenge, requirement, { paymentId } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const authorization = {
      from: this.address,
      to: requirement.payTo,
      value: requirement.amount,
      validAfter: String(now - 600),
      validBefore: String(now + Math.min(Number(requirement.maxTimeoutSeconds || 60), 120)),
      nonce: bytesToHex(randomBytes(32)),
    };
    const chainId = Number(BASE_NETWORK.split(':')[1]);
    const signature = this.wallet.signTypedData({
      domain: {
        name: requirement.extra?.name || 'USD Coin',
        version: requirement.extra?.version || '2',
        chainId,
        verifyingContract: requirement.asset,
      },
      types: { TransferWithAuthorization: TRANSFER_WITH_AUTHORIZATION },
      primaryType: 'TransferWithAuthorization',
      message: authorization,
    });

    // Echo server-declared extensions (required by the v2 spec) and add our payment identifier.
    const extensions = challenge.extensions ? structuredClone(challenge.extensions) : {};
    if (paymentId || extensions['payment-identifier']) {
      const decl = extensions['payment-identifier'] || {};
      extensions['payment-identifier'] = {
        ...decl,
        info: { ...(decl.info || {}), id: paymentId || newPaymentIdentifier() },
      };
    }

    const payload = {
      x402Version: 2,
      ...(challenge.resource ? { resource: challenge.resource } : {}),
      accepted: requirement,
      payload: { signature, authorization },
      ...(Object.keys(extensions).length ? { extensions } : {}),
    };
    return b64encodeJson(payload);
  }

  record(requirement, url, settlementHeader) {
    const amount = BigInt(requirement.amount);
    const settlement = settlementHeader ? b64decodeJson(settlementHeader) : null;
    const confirmed = settlement?.success === true && typeof settlement.transaction === 'string' && settlement.transaction.length > 0;
    this.reserved -= amount;
    if (confirmed) this.spent += amount;
    else this.unconfirmed += amount;
    const entry = {
      at: new Date().toISOString(),
      url,
      usd: atomicToUsd(amount),
      transaction: confirmed ? settlement.transaction : null,
      ...(confirmed ? {} : { uncertain: true }),
    };
    this.payments.push(entry);
    if (this.payments.length > 50) this.payments.shift();
    return entry;
  }

  /**
   * Perform a request; if it answers 402, pay and repeat it once.
   * Returns { res, payment } where payment is null when nothing was paid.
   */
  async fetch(url, init = {}, { paymentId } = {}) {
    const first = await fetch(url, { ...init, redirect: 'error' });
    if (first.status !== 402) return { res: first, payment: null };

    const challenge = await X402Payer.readChallenge(first);
    const requirement = this.selectRequirement(challenge);
    const header = this.buildPaymentHeader(challenge, requirement, { paymentId });

    const headers = new Headers(init.headers || {});
    headers.set('PAYMENT-SIGNATURE', header);

    // Reserve synchronously before the signed request leaves the process. A network
    // error or an unsuccessful HTTP result cannot prove the signature went unused.
    this.reserved += BigInt(requirement.amount);
    let res;
    let settlementHeader;
    try {
      for (const delay of [0, 2000, 4000, 8000]) {
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        res = await fetch(url, { ...init, headers, redirect: 'error' });
        settlementHeader = res.headers.get('payment-response');
        if (res.status !== 503 || settlementHeader) break;
        const code = await res.clone().json().then(body => body?.error?.code).catch(() => null);
        if (code !== 'PAYMENT_RECONCILIATION_PENDING') break;
      }
    } catch (error) {
      this.record(requirement, url, settlementHeader);
      throw error;
    }
    const payment = this.record(requirement, url, settlementHeader);
    return { res, payment };
  }
}
