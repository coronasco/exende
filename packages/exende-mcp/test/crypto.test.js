import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH } from 'node:crypto';
import { keccak256 } from '../src/crypto/keccak.js';
import { bytesToHex, hexToBytes } from '../src/crypto/bytes.js';
import { hashStruct, hashTypedData, domainFields } from '../src/crypto/eip712.js';
import {
  getPublicKey,
  parsePrivateKey,
  publicKeyToAddress,
  recoverAddress,
  signDigest,
  signatureToHex,
} from '../src/crypto/secp256k1.js';
import { createWallet } from '../src/crypto/wallet.js';

test('keccak256 known vectors', () => {
  assert.equal(
    bytesToHex(keccak256(new Uint8Array())),
    '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
  );
  assert.equal(
    bytesToHex(keccak256('hello')),
    '0x1c8aff950685c2ed4bc3174f3472287b56d9517b9c948127319a09a7a36deac8',
  );
  // Multi-block input (> 136 bytes)
  const long = 'a'.repeat(300);
  assert.equal(bytesToHex(keccak256(long)).length, 66);
  // Function selector sanity: transfer(address,uint256) -> a9059cbb
  assert.equal(bytesToHex(keccak256('transfer(address,uint256)')).slice(0, 10), '0xa9059cbb');
});

test('public key matches node ECDH and Hardhat account #1 address', () => {
  const pk = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
  const d = parsePrivateKey(pk);
  const pub = getPublicKey(d);
  const ecdh = createECDH('secp256k1');
  ecdh.setPrivateKey(Buffer.from(hexToBytes(pk)));
  assert.equal(bytesToHex(pub, false), ecdh.getPublicKey('hex').slice(2));
  assert.equal(publicKeyToAddress(pub), '0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
});

test('EIP-712 spec "Mail" example: hashes and deterministic signature', () => {
  const typedData = {
    domain: {
      name: 'Ether Mail',
      version: '1',
      chainId: 1,
      verifyingContract: '0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC',
    },
    types: {
      Person: [
        { name: 'name', type: 'string' },
        { name: 'wallet', type: 'address' },
      ],
      Mail: [
        { name: 'from', type: 'Person' },
        { name: 'to', type: 'Person' },
        { name: 'contents', type: 'string' },
      ],
    },
    primaryType: 'Mail',
    message: {
      from: { name: 'Cow', wallet: '0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826' },
      to: { name: 'Bob', wallet: '0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB' },
      contents: 'Hello, Bob!',
    },
  };
  const allTypes = { EIP712Domain: domainFields(typedData.domain), ...typedData.types };
  assert.equal(
    bytesToHex(hashStruct('EIP712Domain', typedData.domain, allTypes)),
    '0xf2cee375fa42b42143804025fc449deafd50cc031ca257e0b194a650a912090f',
  );
  assert.equal(
    bytesToHex(hashStruct('Mail', typedData.message, allTypes)),
    '0xc52c0ee5d84264471806290a3f2c4cecfc5490626bf912d01f240d7a274b371e',
  );
  const digest = hashTypedData(typedData);
  assert.equal(bytesToHex(digest), '0xbe609aee343fb3c4b28e1df9e632fca64fcfaede20f02e86244efddf30957bd2');

  const cowKey = keccak256('cow');
  const d = parsePrivateKey(bytesToHex(cowKey));
  assert.equal(publicKeyToAddress(getPublicKey(d)), '0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826');

  const sig = signDigest(digest, d);
  assert.equal(sig.r, 0x4355c47d63924e8a72e509b65029052eb6c299d53a04e167c5775fd466751c9dn);
  assert.equal(sig.s, 0x07299936d304c153f6443dfa05f40ff007d72911b6f72307f996231605b91562n);
  assert.equal(27 + (sig.recovery & 1), 28);

  assert.equal(recoverAddress(digest, signatureToHex(sig)), '0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826');
});

test('wallet signs EIP-3009 TransferWithAuthorization and the signer is recoverable', () => {
  const wallet = createWallet('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
  const typedData = {
    domain: {
      name: 'USD Coin',
      version: '2',
      chainId: 8453,
      verifyingContract: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    },
    types: {
      TransferWithAuthorization: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
      ],
    },
    primaryType: 'TransferWithAuthorization',
    message: {
      from: wallet.address,
      to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
      value: '10000',
      validAfter: '1740672089',
      validBefore: '1740672154',
      nonce: '0x' + '11'.repeat(32),
    },
  };
  for (let i = 0; i < 5; i++) {
    typedData.message.nonce = '0x' + String(i).padStart(2, '0').repeat(32);
    const sig = wallet.signTypedData(typedData);
    assert.equal(sig.length, 132);
    assert.equal(recoverAddress(hashTypedData(typedData), sig), wallet.address);
  }
});

test('signed requests reserve the session budget until there is settlement evidence', async (t) => {
  const { X402Payer, BASE_USDC, BASE_NETWORK } = await import('../src/x402.js');
  const payer = new X402Payer({ privateKey: '0x' + '1'.repeat(64), sessionBudgetUsd: 0.02 });
  const challenge = {
    x402Version: 2,
    accepts: [{ scheme: 'exact', asset: BASE_USDC, network: BASE_NETWORK, amount: '20000', payTo: '0x' + 'a'.repeat(40) }],
  };
  let finishAttempt;
  let markSent;
  const sent = new Promise(resolve => { markSent = resolve; });
  let signedRequests = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    assert.equal(init.redirect, 'error');
    if (!new Headers(init.headers).has('payment-signature')) {
      return Response.json(challenge, { status: 402 });
    }
    signedRequests++;
    markSent();
    return new Promise((_resolve, reject) => { finishAttempt = reject; });
  });
  const url = 'https://example.invalid/fixture';
  const first = payer.fetch(url);
  await sent;
  assert.equal(payer.status().reserved_usd, 0.02);
  await assert.rejects(payer.fetch(url), /Session budget exhausted/);
  finishAttempt(new Error('Response unavailable'));
  await assert.rejects(first, /Response unavailable/);
  assert.equal(payer.status().reserved_usd, 0);
  assert.equal(payer.status().unconfirmed_usd, 0.02);
  assert.equal(payer.status().remaining_usd, 0);
  assert.equal(payer.status().spent_usd, 0);
  await assert.rejects(payer.fetch(url), /Session budget exhausted/);
  assert.equal(signedRequests, 1);
});

test('invalid configured spending limits disable signing rather than falling back to defaults', async () => {
  const { ExendeClient, loadConfig } = await import('../src/client.js');
  for (const limit of ['0.0000006', 'typo', '-1', 'Infinity']) {
    const client = new ExendeClient(loadConfig({EXENDE_WALLET_PRIVATE_KEY: '1'.repeat(64), EXENDE_BUDGET_USD: limit}));
    assert.throws(() => client.requirePayer(), /EXENDE_BUDGET_USD/);
  }
});

test('Retry and Jobs Data credentials are sent only to their corresponding service', async t => {
  const { ExendeClient, loadConfig } = await import('../src/client.js');
  const { buildTools } = await import('../src/tools.js');
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push([new URL(url).hostname, new Headers(init.headers).get('authorization'), init.redirect]);
    return Response.json({});
  });
  const client = new ExendeClient(loadConfig({EXENDE_API_KEY:'exd_test_jobs', EXENDE_RETRY_API_KEY:'ex_test_retry'}));
  const tools = buildTools(client);
  await tools.find(tool => tool.name === 'exende_get_job').run({id:'job_id'});
  await tools.find(tool => tool.name === 'exende_retry_create').run({method:'GET', url:'https://example.com'});
  assert.deepEqual(calls, [
    ['data.exende.dev', 'Bearer exd_test_jobs', 'error'],
    ['retry.exende.dev', 'Bearer ex_test_retry', 'error'],
  ]);
  const jobsOnly = new ExendeClient(loadConfig({EXENDE_API_KEY:'exd_test_jobs'}));
  assert.throws(() => jobsOnly.requireRetryKey(), /EXENDE_RETRY_API_KEY/);
  const oldConfig = loadConfig({EXENDE_API_KEY:'ex_test_retry'});
  assert.equal(oldConfig.apiKey, null);
  assert.equal(oldConfig.retryApiKey, 'ex_test_retry');
});

test('inbox access survives an interrupted creation response and lookup is read-only', async () => {
  const { buildTools } = await import('../src/tools.js');
  const token = 'ab'.repeat(32);
  const calls = [];
  const tools = buildTools({ config: { toolsets: ['agent'] }, request: async request => {
    calls.push(request);
    if (request.method === 'POST') throw new Error('Uncertain purchase');
    return { data: { id: 'existing-inbox' } };
  } });
  const create = tools.find(t => t.name === 'exende_inbox_create');
  await assert.rejects(create.run({ expected_from:'example@example.com', access_token:token }), error => error.message.includes(token));
  assert.equal(calls[0].body.access_token, token);
  const lookup = tools.find(t => t.name === 'exende_inbox_lookup');
  assert.deepEqual(await lookup.run({ access_token:token }), {id:'existing-inbox'});
  assert.deepEqual(calls[1], { service:'api', path:'/v1/inboxes/lookup', bearer:token });
});
