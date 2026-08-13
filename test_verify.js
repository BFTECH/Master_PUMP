const { Connection } = require('@solana/web3.js');

async function test() {
    const conn = new Connection('https://api.mainnet-beta.solana.com');
    const tx = await conn.getParsedTransaction('5FgJBQqn1F8AcCa8vNHbTFzQ3byBJ6s9REjaPrLe7b62x6KnX4K315yPmGzWtBEXg9Uz1r9iDonoqd9W7y4rXDMk', { maxSupportedTransactionVersion: 0 });
    
    if (!tx || !tx.meta || tx.meta.err) {
        console.log("Tx failed or not found");
        return;
    }
    const accountKeys = tx.transaction.message.accountKeys.map(a => typeof a === 'string' ? a : a.pubkey.toBase58());
    const feePayer = accountKeys[0];
    
    console.log("Fee payer:", feePayer);
    
    const preTokenBalances = tx.meta.preTokenBalances || [];
    const postTokenBalances = tx.meta.postTokenBalances || [];
    
    // The token was LION (maybe?). I need to dump balances.
    for (const post of postTokenBalances) {
        const pre = preTokenBalances.find(b => b.mint === post.mint && b.owner === feePayer);
        const preAmount = pre ? Number(pre.uiTokenAmount.uiAmount || 0) : 0;
        const postAmount = Number(post.uiTokenAmount.uiAmount || 0);
        console.log(`Mint ${post.mint} change for payer: ${Math.abs(postAmount - preAmount)}`);
    }
}
test();
