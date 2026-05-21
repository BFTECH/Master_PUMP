import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import bs58 from 'bs58';
import WalletModel, { decryptWalletKey } from '../models/Wallet';

async function sendAndConfirmTransactionPoll(
  connection: Connection,
  transaction: Transaction,
  signers: import('@solana/web3.js').Signer[],
  commitment: import('@solana/web3.js').Commitment = 'confirmed'
): Promise<string> {
  const bh = await connection.getLatestBlockhash(commitment);
  transaction.recentBlockhash = bh.blockhash;
  transaction.feePayer = signers[0].publicKey;
  transaction.sign(...signers);
  const rawTx = transaction.serialize();
  
  const signature = await connection.sendRawTransaction(rawTx, {
    skipPreflight: true,
    maxRetries: 3,
    preflightCommitment: commitment,
  });
  
  const start = Date.now();
  const timeout = 45000; // 45 seconds timeout
  while (Date.now() - start < timeout) {
    const statuses = await connection.getSignatureStatuses([signature]);
    const status = statuses?.value?.[0];
    if (status) {
      if (status.err) {
        throw new Error(`Transaction failed on-chain: ${JSON.stringify(status.err)}`);
      }
      if (status.confirmationStatus === commitment || status.confirmationStatus === 'finalized') {
        return signature;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
  throw new Error(`Transaction confirmation timeout for signature ${signature}`);
}

const MIN_SOL_BUFFER = 0.005 * LAMPORTS_PER_SOL;
const TOP_UP_AMOUNT = 0.007 * LAMPORTS_PER_SOL;
const MAX_RECLAIM_THRESHOLD = 0.02 * LAMPORTS_PER_SOL;
const MAX_BATCH_SIZE = 20;

export async function runSolvencyCheck(rpc: Connection, logFn: (msg: string) => Promise<void>) {
  try {
    const subWallets = await WalletModel.find({ type: 'sub', retired: { $ne: true } }).lean();
    if (subWallets.length === 0) return;

    const masterWallet = await WalletModel.findOne({ type: 'master' });
    if (!masterWallet) return;

    const masterKp = Keypair.fromSecretKey(bs58.decode(decryptWalletKey(masterWallet.privateKey)));

    // 1. Scan SOL balances (Batch)
    const pubkeys = subWallets.map(w => new PublicKey(w.address));
    const batchSize = 100;
    const solBalances = new Map<string, number>();

    for (let i = 0; i < pubkeys.length; i += batchSize) {
      const batch = pubkeys.slice(i, i + batchSize);
      const accountsInfo = await rpc.getMultipleAccountsInfo(batch);
      for (let j = 0; j < batch.length; j++) {
        const addr = batch[j].toBase58();
        const bal = accountsInfo[j]?.lamports || 0;
        solBalances.set(addr, bal);
      }
      await new Promise(r => setTimeout(r, 50));
    }

    // Update DB Cache
    const dbUpdates = [];
    for (const [addr, bal] of solBalances.entries()) {
      dbUpdates.push({
        updateOne: {
          filter: { address: addr },
          update: { $set: { solBalance: bal.toString(), solBalanceUpdatedAt: new Date() } }
        }
      });
    }
    if (dbUpdates.length > 0) {
      await WalletModel.bulkWrite(dbUpdates, { ordered: false });
    }

    // 2. Identify Deficients & Reclaims
    const toFund: any[] = [];
    const toReclaim: any[] = [];

    for (const w of subWallets) {
      const bal = solBalances.get(w.address) || 0;
      const tokenBal = BigInt(w.lastKnownBalance || '0');

      if (bal < MIN_SOL_BUFFER && tokenBal > 0n) {
        toFund.push(w);
      } else if (bal > MAX_RECLAIM_THRESHOLD) {
        toReclaim.push(w);
      }
    }

    let funded = 0;
    let reclaimed = 0;

    // 3. Execute Funding Batches (Master -> Subs)
    if (toFund.length > 0) {
      for (let i = 0; i < toFund.length; i += MAX_BATCH_SIZE) {
        const batch = toFund.slice(i, i + MAX_BATCH_SIZE);
        const success = await processFundingBatch(rpc, masterKp, batch);
        if (success) funded += batch.length;
      }
    }

    // 4. Execute Reclaim (Subs -> Master) - Done individually as they require different signers
    if (toReclaim.length > 0) {
      for (const w of toReclaim) {
        try {
          const bal = solBalances.get(w.address) || 0;
          const reclaimAmount = bal - TOP_UP_AMOUNT; // Leave exactly TOP_UP_AMOUNT
          if (reclaimAmount > 5000) {
            const kp = Keypair.fromSecretKey(bs58.decode(decryptWalletKey(w.privateKey)));
            const tx = new Transaction().add(SystemProgram.transfer({
              fromPubkey: kp.publicKey,
              toPubkey: masterKp.publicKey,
              lamports: reclaimAmount
            }));
            const bh = await rpc.getLatestBlockhash('confirmed');
            tx.recentBlockhash = bh.blockhash;
            tx.feePayer = kp.publicKey;
            
            await sendAndConfirmTransactionPoll(rpc, tx, [kp]);
            reclaimed++;
          }
        } catch (err) {
          // Ignore individual reclaim failures
        }
      }
    }

    if (funded > 0 || reclaimed > 0) {
      await logFn(`🛡️ *Solvency Buffer* ejecutado\n\n✅ Fondeadas: \`${funded}\` wallets\n🧹 Barridas (Reclaim): \`${reclaimed}\` wallets`);
    }

  } catch (e) {
    console.error('runSolvencyCheck error:', e);
  }
}

// Recursive batch funding logic to handle partial failures
async function processFundingBatch(rpc: Connection, masterKp: Keypair, wallets: any[]): Promise<boolean> {
  if (wallets.length === 0) return true;

  try {
    const tx = new Transaction();
    for (const w of wallets) {
      tx.add(SystemProgram.transfer({
        fromPubkey: masterKp.publicKey,
        toPubkey: new PublicKey(w.address),
        lamports: TOP_UP_AMOUNT
      }));
    }
    
    const bh = await rpc.getLatestBlockhash('confirmed');
    tx.recentBlockhash = bh.blockhash;
    tx.feePayer = masterKp.publicKey;
    
    await sendAndConfirmTransactionPoll(rpc, tx, [masterKp]);
    return true;
  } catch (e) {
    if (wallets.length === 1) {
      console.error(`Funding failed for wallet ${wallets[0].address}`);
      return false;
    }
    // Divide and conquer
    const mid = Math.floor(wallets.length / 2);
    const left = await processFundingBatch(rpc, masterKp, wallets.slice(0, mid));
    const right = await processFundingBatch(rpc, masterKp, wallets.slice(mid));
    return left && right;
  }
}

// Event-triggered logic (Fire and forget)
export async function triggerWalletCheck(rpc: Connection, walletAddress: string) {
  // Simple check, no logging to avoid spam
  try {
    const masterWallet = await WalletModel.findOne({ type: 'master' });
    if (!masterWallet) return;
    const masterKp = Keypair.fromSecretKey(bs58.decode(decryptWalletKey(masterWallet.privateKey)));

    const bal = await rpc.getBalance(new PublicKey(walletAddress));
    const w = await WalletModel.findOne({ address: walletAddress }).lean();
    if (!w) return;

    if (bal < MIN_SOL_BUFFER && BigInt(w.lastKnownBalance || '0') > 0n) {
      await processFundingBatch(rpc, masterKp, [w]);
    }
  } catch (e) {
    // Ignore, background trigger
  }
}
