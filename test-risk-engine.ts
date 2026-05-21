import { ExecutionRiskEngine } from './src/utils/executionRiskEngine';
import { LAMPORTS_PER_SOL } from '@solana/web3.js';

const engine = ExecutionRiskEngine.getInstance();

const scenarios = [
  { amount: 0.1, desc: 'Venta pequeña (0.1 SOL)' },
  { amount: 1.0, desc: 'Venta normal (1 SOL)' },
  { amount: 10.0, desc: 'Venta grande (10 SOL)' }
];

console.log('--- TEST: EXECUTION RISK ENGINE ---\n');

scenarios.forEach(s => {
  const lamportsValue = s.amount * LAMPORTS_PER_SOL;
  const result = engine.reserveFee('test_wallet_' + s.amount, lamportsValue);
  
  console.log(`🔹 Escenario: ${s.desc}`);
  console.log(`   - Valor esperado: ${s.amount} SOL`);
  console.log(`   - Fee máximo calculado: ${(result.maxLamports / LAMPORTS_PER_SOL).toFixed(6)} SOL (${result.maxLamports} lamports)`);
  console.log(`   - % del valor: ${((result.maxLamports / lamportsValue) * 100).toFixed(2)}%`);
  console.log(`   - Prioridad: ${result.priorityLevel}\n`);
});
