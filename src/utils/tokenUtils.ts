import { Connection, PublicKey } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { enqueueRpcRequest } from './rpcHealth';

const tokenProgramCache = new Map<string, PublicKey>();

/**
 * Dynamically resolves the correct program ID (Token or Token-2022) for a given mint address.
 * Caches the result to prevent redundant RPC calls.
 */
export async function getTokenProgramId(rpc: Connection, mintAddress: string | PublicKey): Promise<PublicKey> {
  const mintStr = mintAddress.toString();
  if (tokenProgramCache.has(mintStr)) {
    return tokenProgramCache.get(mintStr)!;
  }

  try {
    const mintPubkey = new PublicKey(mintAddress);
    // Use high priority to ensure this resolves quickly as it blocks critical paths
    const accountInfo = await enqueueRpcRequest(() => rpc.getAccountInfo(mintPubkey), 'high');
    
    if (!accountInfo) {
      console.warn(`[TokenUtils] Mint account ${mintStr} not found, defaulting to Standard Token Program.`);
      return TOKEN_PROGRAM_ID;
    }

    const programId = accountInfo.owner;
    
    // Ensure it's one of the recognized token programs
    if (programId.equals(TOKEN_PROGRAM_ID) || programId.equals(TOKEN_2022_PROGRAM_ID)) {
      tokenProgramCache.set(mintStr, programId);
      return programId;
    }

    console.warn(`[TokenUtils] Mint ${mintStr} owned by unknown program ${programId.toBase58()}, defaulting to Standard Token Program.`);
    return TOKEN_PROGRAM_ID;
  } catch (err) {
    console.error(`[TokenUtils] Error fetching program ID for mint ${mintStr}:`, err);
    return TOKEN_PROGRAM_ID; // Fallback
  }
}
