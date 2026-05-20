import fetch from 'node-fetch';

async function testJup() {
  console.log("Fetching quote...");
  const quoteR = await fetch('https://api.jup.ag/swap/v1/quote?inputMint=So11111111111111111111111111111111111111112&outputMint=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v&amount=1000000&slippageBps=50');
  const quote = await quoteR.json();
  
  if (!quote.routePlan) {
    console.log("Quote failed:", quote);
    return;
  }
  console.log("Quote successful.");

  console.log("Fetching swap with priorityLevelWithMaxLamports...");
  const swapR = await fetch('https://api.jup.ag/swap/v1/swap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      quoteResponse: quote,
      userPublicKey: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4', // Dummy
      wrapAndUnwrapSol: true,
      prioritizationFeeLamports: {
        priorityLevelWithMaxLamports: {
          maxLamports: 10000000,
          priorityLevel: "veryHigh"
        }
      }
    })
  });
  
  const swap = await swapR.json();
  if (swap.swapTransaction) {
    console.log("Swap successful with priorityLevelWithMaxLamports!");
  } else {
    console.log("Swap failed with priorityLevelWithMaxLamports:", swap);
    
    console.log("Fetching swap with autoMultiplier...");
    const swapR2 = await fetch('https://api.jup.ag/swap/v1/swap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        quoteResponse: quote,
        userPublicKey: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4', // Dummy
        wrapAndUnwrapSol: true,
        prioritizationFeeLamports: {
          autoMultiplier: 2
        }
      })
    });
    const swap2 = await swapR2.json();
    if (swap2.swapTransaction) {
        console.log("Swap successful with autoMultiplier!");
    } else {
        console.log("Swap failed with autoMultiplier:", swap2);
    }
  }
}

testJup();
