import { Connection, PublicKey, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, getMint } from '@solana/spl-token';
import { enqueueRpcRequest } from './rpcHealth';
import { getTokenProgramId } from './tokenUtils';

// ─── TYPES ──────────────────────────────────────────────────────────────────
export interface WalletData {
  address: string;
  name?: string;
}

export interface NormalizedBalance {
  wallet: string;
  sol: number;
  tokenBalanceRaw: bigint;
  tokenBalance: number;
  lastUpdatedSlot: number;
}

export interface ConsolidatedReport {
  activeWallets: number;
  ignoredWallets: number;
  totalSol: number;
  totalTokenRaw: bigint;
  totalToken: number;
  decimals: number;
  durationSec: number;
  pages: string[]; // Pre-formatted Telegram messages (~3500 chars each)
}

// ─── CACHE (Slot-Aware) ─────────────────────────────────────────────────────
// key: "address_type" (e.g. "WalletA_SOL", "WalletA_TOKEN")
interface CacheEntry {
  balance: number | bigint;
  slot: number;
  timestamp: number;
}
const CACHE_TTL_MS = 120_000; // 120s
const balanceCache = new Map<string, CacheEntry>();
const decimalsCache = new Map<string, number>();

function getFromCache(key: string): CacheEntry | null {
  const entry = balanceCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.timestamp > CACHE_TTL_MS) return null;
  return entry;
}

function setToCache(key: string, balance: number | bigint, slot: number) {
  balanceCache.set(key, { balance, slot, timestamp: Date.now() });
}

// ─── HELPERS ────────────────────────────────────────────────────────────────

/**
 * Fetches token decimals dynamically to format the UI.
 * Rules: decimals <= 6 -> 4 display decimals, > 6 -> 2 display decimals.
 */
async function fetchDynamicDecimals(rpc: Connection, mintAddress: string): Promise<number> {
  if (decimalsCache.has(mintAddress)) return decimalsCache.get(mintAddress)!;
  
  try {
    const mintPubkey = new PublicKey(mintAddress);
    // FIX: Resolve the correct program ID (Token vs Token-2022) before calling getMint
    const tokenProgramId = await getTokenProgramId(rpc, mintAddress);
    const mintInfo = await enqueueRpcRequest(() => getMint(rpc, mintPubkey, undefined, tokenProgramId), 'high');
    decimalsCache.set(mintAddress, mintInfo.decimals);
    return mintInfo.decimals;
  } catch (err) {
    console.error('Failed to fetch mint decimals, fallback to 6', err);
    decimalsCache.set(mintAddress, 6);
    return 6;
  }
}

/** Format token number intelligently */
function formatToken(amount: number, decimals: number): string {
  if (amount === 0) return '0';
  const displayDecimals = decimals <= 6 ? 4 : 2;
  
  // Format with commas and dynamic decimals
  return amount.toLocaleString('en-US', {
    minimumFractionDigits: 0,
    maximumFractionDigits: displayDecimals,
  });
}

/** Chunks an array into smaller arrays */
function chunkArray<T>(array: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < array.length; i += size) {
    chunks.push(array.slice(i, i + size));
  }
  return chunks;
}

// ─── CORE PIPELINE ──────────────────────────────────────────────────────────

/**
 * Pipeline Stage 1 & 2 & 3: Fetching and Normalizing.
 * Computes ATAs locally, checks cache, batches queries to RPC, and normalizes output.
 */
export async function getConsolidatedBalances(
  rpc: Connection,
  tokenMintAddress: string,
  wallets: WalletData[]
): Promise<{ balances: NormalizedBalance[], durationSec: number }> {
  const startTime = Date.now();
  const mintPubkey = new PublicKey(tokenMintAddress);
  const decimals = await fetchDynamicDecimals(rpc, tokenMintAddress);
  const tokenDivisor = Math.pow(10, decimals);
  
  // FIX: Dynamic Token Program ID for Token-2022 Support
  const tokenProgramId = await getTokenProgramId(rpc, mintPubkey);

  const results: NormalizedBalance[] = [];
  
  // Predict ATAs locally for all wallets (avoids getTokenAccountsByOwner)
  const walletPubkeys = wallets.map(w => new PublicKey(w.address));
  const ataPubkeys = walletPubkeys.map(pk => getAssociatedTokenAddressSync(mintPubkey, pk, true, tokenProgramId));

  // We process wallets in chunks of 25 to respect getMultipleAccountsInfo limits
  const CHUNK_SIZE = 25;
  const walletChunks = chunkArray(wallets, CHUNK_SIZE);
  const pubkeyChunks = chunkArray(walletPubkeys, CHUNK_SIZE);
  const ataChunks = chunkArray(ataPubkeys, CHUNK_SIZE);

  for (let i = 0; i < walletChunks.length; i++) {
    const wChunk = walletChunks[i];
    const pkChunk = pubkeyChunks[i];
    const ataChunk = ataChunks[i];

    // Check cache first for this chunk
    const solCacheHits = pkChunk.map(pk => getFromCache(`${pk.toBase58()}_SOL`));
    const tokenCacheHits = pkChunk.map(pk => getFromCache(`${pk.toBase58()}_TOKEN`));

    // Determine which keys actually need fetching
    const keysToFetch: PublicKey[] = [];
    const fetchIndexMap = new Map<string, number>();

    for (let j = 0; j < wChunk.length; j++) {
      if (!solCacheHits[j]) {
        keysToFetch.push(pkChunk[j]);
        fetchIndexMap.set(`SOL_${j}`, keysToFetch.length - 1);
      }
      if (!tokenCacheHits[j]) {
        keysToFetch.push(ataChunk[j]);
        fetchIndexMap.set(`TOKEN_${j}`, keysToFetch.length - 1);
      }
    }

    // Fetch missing from RPC via Rate Limiter Queue
    let fetchedAccounts: (import('@solana/web3.js').AccountInfo<Buffer> | null)[] = [];
    let fetchSlot = 0;

    if (keysToFetch.length > 0) {
      try {
        // Enqueue high priority read request
        // Using getMultipleAccountsInfo wrapper that returns context for slot
        const response = await enqueueRpcRequest(() => 
          rpc.getMultipleAccountsInfoAndContext(keysToFetch)
        , 'normal');
        
        fetchedAccounts = response.value;
        fetchSlot = response.context.slot;
      } catch (err) {
        console.error(`[Balance Consolidation] Error fetching chunk ${i}`, err);
        // Soft fail: we will just treat these as 0 or cached below
      }
    }

    // Merge Cache + Fetched
    for (let j = 0; j < wChunk.length; j++) {
      const address = wChunk[j].address;
      
      // Resolve SOL
      let sol = 0;
      let solSlot = 0;
      if (solCacheHits[j]) {
        sol = Number(solCacheHits[j]!.balance);
        solSlot = solCacheHits[j]!.slot;
      } else {
        const reqIdx = fetchIndexMap.get(`SOL_${j}`);
        if (reqIdx !== undefined && fetchedAccounts[reqIdx]) {
          sol = fetchedAccounts[reqIdx]!.lamports;
          solSlot = fetchSlot;
          setToCache(`${address}_SOL`, sol, solSlot);
        }
      }

      // Resolve Token
      let tokenRaw = 0n;
      let tokenSlot = 0;
      if (tokenCacheHits[j]) {
        tokenRaw = BigInt(tokenCacheHits[j]!.balance);
        tokenSlot = tokenCacheHits[j]!.slot;
      } else {
        const reqIdx = fetchIndexMap.get(`TOKEN_${j}`);
        if (reqIdx !== undefined && fetchedAccounts[reqIdx]) {
          const accData = fetchedAccounts[reqIdx]!.data;
          // Spl Token Account layout: mint(32), owner(32), amount(8)
          // We read the uint64 amount starting at offset 64
          if (accData.length >= 72) {
            tokenRaw = accData.readBigUInt64LE(64);
            tokenSlot = fetchSlot;
            setToCache(`${address}_TOKEN`, tokenRaw, tokenSlot);
          }
        }
      }

      results.push({
        wallet: address,
        sol: sol / LAMPORTS_PER_SOL,
        tokenBalanceRaw: tokenRaw,
        tokenBalance: Number(tokenRaw) / tokenDivisor,
        lastUpdatedSlot: Math.max(solSlot, tokenSlot)
      });
    }
  }

  const durationSec = (Date.now() - startTime) / 1000;
  return { balances: results, durationSec };
}

// ─── REPORT BUILDER & PAGINATION ────────────────────────────────────────────

/**
 * Pipeline Stage 4 & 5: Filtering, Sorting, Aggregating, and Paginating.
 */
export async function buildConsolidatedReport(
  rpc: Connection,
  tokenMintAddress: string,
  wallets: WalletData[],
  dryRun: boolean
): Promise<ConsolidatedReport> {
  
  const decimals = await fetchDynamicDecimals(rpc, tokenMintAddress);
  const { balances, durationSec } = await getConsolidatedBalances(rpc, tokenMintAddress, wallets);

  // Filter & Sort
  const activeBalances = balances.filter(b => b.tokenBalanceRaw > 0n);
  activeBalances.sort((a, b) => b.tokenBalanceRaw > a.tokenBalanceRaw ? 1 : b.tokenBalanceRaw < a.tokenBalanceRaw ? -1 : 0);

  const ignoredWallets = balances.length - activeBalances.length;

  // Aggregate
  let totalSol = 0;
  let totalTokenRaw = 0n;
  let totalToken = 0;

  for (const b of activeBalances) {
    totalSol += b.sol;
    totalTokenRaw += b.tokenBalanceRaw;
    totalToken += b.tokenBalance;
  }

  // Build Pagination (Telegram Max ~4096 chars per message)
  // We aim for ~3500 chars to be safe.
  const pages: string[] = [];
  const CHAR_LIMIT = 3500;
  
  const header = 
    `📊 *Balance Consolidado*\n\n` +
    `🪙 *Token:* \`${tokenMintAddress}\`\n\n` +
    `👛 *Wallets activas:* ${activeBalances.length}\n` +
    `💰 *Total SOL:* ${totalSol.toFixed(4)} SOL\n` +
    `🧪 *Total Token:* ${formatToken(totalToken, decimals)} TOKENS\n` +
    `📦 *Wallets ignoradas (0 tokens):* ${ignoredWallets}\n` +
    `⏱ *Tiempo total:* ${durationSec.toFixed(1)}s\n` +
    (dryRun ? `\n⚠️ *MODO SIMULACRO ACTIVO* (Sólo lectura)\n` : ``) +
    `\n---\n\n`;

  let currentPage = header;
  let batchIndex = 1;

  if (activeBalances.length === 0) {
    pages.push(currentPage + `_No se encontraron wallets con saldo en este token._`);
    return {
      activeWallets: 0,
      ignoredWallets,
      totalSol,
      totalTokenRaw,
      totalToken,
      decimals,
      durationSec,
      pages
    };
  }

  let currentBatchStr = `📦 *Lote ${batchIndex}*\n\n`;

  for (let i = 0; i < activeBalances.length; i++) {
    const b = activeBalances[i];
    const shortAddr = `${b.wallet.slice(0, 4)}...${b.wallet.slice(-4)}`;
    const solStr = b.sol.toFixed(4);
    const tokenStr = formatToken(b.tokenBalance, decimals);

    const entry = 
      `👛 \`${shortAddr}\`\n` +
      `💰 SOL: ${solStr}\n` +
      `🪙 Token: ${tokenStr}\n\n`;

    if ((currentPage.length + currentBatchStr.length + entry.length) > CHAR_LIMIT) {
      // Current page is full, push it and start a new one
      pages.push(currentPage + currentBatchStr);
      currentPage = ``;
      batchIndex++;
      currentBatchStr = `📦 *Lote ${batchIndex}*\n\n` + entry;
    } else {
      currentBatchStr += entry;
      // If we hit 10 items, just roll to the next batch visually but same telegram page
      if ((i + 1) % 10 === 0 && (i + 1) !== activeBalances.length) {
        batchIndex++;
        currentBatchStr += `\n📦 *Lote ${batchIndex}*\n\n`;
      }
    }
  }

  // Push remaining
  if (currentBatchStr.trim().length > 0) {
    pages.push(currentPage + currentBatchStr);
  }

  return {
    activeWallets: activeBalances.length,
    ignoredWallets,
    totalSol,
    totalTokenRaw,
    totalToken,
    decimals,
    durationSec,
    pages
  };
}
