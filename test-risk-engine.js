"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const executionRiskEngine_1 = require("./src/utils/executionRiskEngine");
const web3_js_1 = require("@solana/web3.js");
const engine = executionRiskEngine_1.ExecutionRiskEngine.getInstance();
const scenarios = [
    { amount: 0.1, desc: 'Venta pequeña (0.1 SOL)' },
    { amount: 1.0, desc: 'Venta normal (1 SOL)' },
    { amount: 10.0, desc: 'Venta grande (10 SOL)' }
];
console.log('--- TEST: EXECUTION RISK ENGINE ---\n');
scenarios.forEach(s => {
    const lamportsValue = s.amount * web3_js_1.LAMPORTS_PER_SOL;
    const result = engine.reserveFee('test_wallet_' + s.amount, lamportsValue);
    console.log(`🔹 Escenario: ${s.desc}`);
    console.log(`   - Valor esperado: ${s.amount} SOL`);
    console.log(`   - Fee máximo calculado: ${(result.maxLamports / web3_js_1.LAMPORTS_PER_SOL).toFixed(6)} SOL (${result.maxLamports} lamports)`);
    console.log(`   - % del valor: ${((result.maxLamports / lamportsValue) * 100).toFixed(2)}%`);
    console.log(`   - Prioridad: ${result.priorityLevel}\n`);
});
