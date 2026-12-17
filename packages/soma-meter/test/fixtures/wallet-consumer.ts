import {
  createWallet,
  createMemoryWalletStore,
  InsufficientFundsError,
  handleStripeWebhook,
  type ChargeResult,
} from '../../src/index.js';

const wallet = createWallet({ store: createMemoryWalletStore(), app: 'soma-rooms' });

export async function reply(ownerId: string): Promise<ChargeResult | number> {
  try {
    await wallet.gate(ownerId, { estimatedUsd: 0.03 });
  } catch (err) {
    if (err instanceof InsufficientFundsError) return err.status;
    throw err;
  }
  return wallet.charge({ ownerId, ref: 'call-1', model: 'claude-opus-5-5', inputTokens: 6200, outputTokens: 210 });
}

export async function webhook(payload: string, header: string | undefined) {
  const r = await handleStripeWebhook({ wallet, payload, header, webhookSecret: 'whsec_x' });
  return r.statusCode;
}
