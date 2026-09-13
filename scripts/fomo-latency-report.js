#!/usr/bin/env node
/**
 * Reporte de latencia end-to-end del pipeline FOMO (Fase 1: medir, no cambiar).
 *
 * Cadena de frescura medida:
 *   swap.createdAt   → hora real del trade según FOMO
 *   detectedAt       → primer poll del scraper que lo vio
 *   ingestedAt       → llegada a nuestra DB (POST /api/fomo/trade-event)
 *   feedSignaledAt   → decisión BUY del feed loop (emitido al pipeline de convergencia)
 *   FomoFirstBuy     → señal canónica (join exacto por eventId = feed:<fomoId>)
 *
 * Etapas calculadas: ingest, detect, consume (feed loop), emit (convergencia) y
 * signal (trade → señal canónica, extremo a extremo).
 *
 * Para cada etapa calcula p50 / p95 / p99 / max: global, por CAPA de polling
 * (hot/warm/cold — la capa que agendó ese poll) y por flujo (normal vs backfill).
 *
 * Uso:
 *   node scripts/fomo-latency-report.js              # últimas 24 h
 *   node scripts/fomo-latency-report.js --hours 6
 *   node scripts/fomo-latency-report.js --json
 *
 * Nota metodológica: tras un corte o reinicio, el primer poll reenvía el historial
 * reciente de cada handle (backfill). Esos eventos tienen una latencia enorme que
 * NO representa el régimen normal, así que se reportan aparte
 * ("backfill" = se detectó >15 min después del trade).
 */
'use strict';

const path = require('path');
const fs = require('fs');

function loadEnv() {
  try {
    const raw = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf-8');
    for (const line of raw.split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch (e) { /* .env opcional */ }
}
loadEnv();

const mongoose = require('mongoose');

const args = process.argv.slice(2);
const argOf = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const HOURS = Number(argOf('--hours', 24));
const JSON_OUT = args.includes('--json');
const BACKFILL_MS = 15 * 60 * 1000;
const SOLANA_NETWORK_ID = 1399811149;
const MONGO = process.env.MONGO_URI || process.env.MONGO_URL || process.env.DATABASE_URL
  || 'mongodb://127.0.0.1:27017/master_pump';

const STAGES = ['ingest', 'detect', 'consume', 'emit', 'signal'];

// ─── Estadística ─────────────────────────────────────────────────────────────
function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}
function stats(valuesMs) {
  const v = valuesMs.filter((x) => Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  if (v.length === 0) return { n: 0, p50: null, p95: null, p99: null, max: null };
  return { n: v.length, p50: percentile(v, 0.5), p95: percentile(v, 0.95), p99: percentile(v, 0.99), max: v[v.length - 1] };
}
function secs(ms) {
  if (ms === null || ms === undefined) return '—';
  const s = ms / 1000;
  if (s < 10) return s.toFixed(1);
  if (s < 100) return s.toFixed(0);
  return String(Math.round(s));
}
const pad = (s, n) => String(s).padStart(n);

function printGroup(label, stages, note) {
  const any = STAGES.some((k) => stages[k] && stages[k].n > 0);
  if (!any) return;
  console.log(`\n  ── ${label}${note ? '  ' + note : ''}`);
  console.log('     etapa     n |       p50 |       p95 |       p99 |       max');
  for (const k of STAGES) {
    const s = stages[k];
    if (!s || s.n === 0) continue;
    console.log(`     ${k.padEnd(8)} ${pad(s.n, 5)} | ${pad(secs(s.p50), 9)} | ${pad(secs(s.p95), 9)} | ${pad(secs(s.p99), 9)} | ${pad(secs(s.max), 9)}`);
  }
}

// ─── Recolección ─────────────────────────────────────────────────────────────
async function main() {
  await mongoose.connect(MONGO, { serverSelectionTimeoutMS: 10000 });
  const FomoTradeEvent = require('../dist/models/FomoTradeEvent').default;
  const FomoFirstBuy = require('../dist/models/FomoFirstBuy').default;

  const since = new Date(Date.now() - HOURS * 3600 * 1000);
  const buckets = new Map();
  const handleStats = new Map();
  let total = 0, withDetect = 0, withProbe = 0, withSignal = 0, backfill = 0, nonSolana = 0;

  const push = (key, stage, ms) => {
    if (!buckets.has(key)) buckets.set(key, { ingest: [], detect: [], consume: [], emit: [], signal: [] });
    buckets.get(key)[stage].push(ms);
  };
  const diff = (later, earlier) => (later && earlier ? new Date(later).getTime() - new Date(earlier).getTime() : null);

  const cur = FomoTradeEvent.find({ ingestedAt: { $gte: since } })
    .select('createdAt detectedAt ingestedAt feedSignaledAt latencyProbe fomoHandle inTokenAddress outTokenAddress inNetworkId outNetworkId')
    .lean()
    .cursor();

  for await (const ev of cur) {
    total++;
    const tier = (ev.latencyProbe && ev.latencyProbe.tier) || 'sin-dato';
    const inNet = Number(ev.inNetworkId), outNet = Number(ev.outNetworkId);
    const solana = inNet === SOLANA_NETWORK_ID && outNet === SOLANA_NETWORK_ID;
    if (!solana) nonSolana++;

    const ingestMs = diff(ev.ingestedAt, ev.createdAt);
    const detectMs = diff(ev.detectedAt, ev.createdAt);
    const consumeMs = diff(ev.feedSignaledAt, ev.ingestedAt);

    // hasProbe distingue los eventos medidos de los que entraron antes de que
    // existiera la sonda: sin este corte, eventos viejos sin detectedAt caían en
    // "flujo normal" con latencias enormes y ensuciaban los percentiles.
    const hasProbe = ev.detectedAt != null;
    if (hasProbe) withDetect++;
    if (ev.latencyProbe && ev.latencyProbe.tier) withProbe++;
    if (ev.feedSignaledAt) withSignal++;
    const isBackfill = hasProbe && detectMs > BACKFILL_MS;
    if (isBackfill) backfill++;

    const flow = !hasProbe ? 'flujo:sin-sonda' : (isBackfill ? 'flujo:backfill' : 'flujo:normal');
    for (const g of ['TOTAL', flow, solana ? 'cadena:solana' : 'cadena:otra']) {
      if (ingestMs !== null) push(g, 'ingest', ingestMs);
      if (detectMs !== null) push(g, 'detect', detectMs);
      if (consumeMs !== null) push(g, 'consume', consumeMs);
    }
    // Las capas se reportan SOLO con flujo medido y no-backfill: una capa "cold"
    // cuyo primer poll trae horas de historial no dice nada de su cadencia real.
    if (hasProbe && !isBackfill) {
      const g = `capa:${tier}`;
      if (ingestMs !== null) push(g, 'ingest', ingestMs);
      if (detectMs !== null) push(g, 'detect', detectMs);
      if (consumeMs !== null) push(g, 'consume', consumeMs);
    }

    const h = String(ev.fomoHandle || '').toLowerCase();
    if (h && detectMs !== null && !isBackfill) {
      if (!handleStats.has(h)) handleStats.set(h, []);
      handleStats.get(h).push(detectMs);
    }
  }

  // ─── Señal canónica: FomoFirstBuy, unida EXACTAMENTE por eventId = feed:<fomoId>
  // (el detector guarda el id del swap que disparó la señal, así que no hay
  // heurística de mint/fecha). emit = tiempo de convergencia; signal = trade →
  // señal publicada, el número de frescura extremo a extremo que pediste.
  const firstBuyAt = new Map(); // eventId -> createdAt (ms)
  const fbCur = FomoFirstBuy.find({}).select('eventId createdAt').lean().cursor();
  for await (const fb of fbCur) {
    const k = String(fb.eventId || '');
    if (!k) continue;
    const t = new Date(fb.createdAt).getTime();
    const prev = firstBuyAt.get(k);
    if (prev === undefined || t < prev) firstBuyAt.set(k, t);
  }

  let signalsMatched = 0, candidates = 0;
  const sigCur = FomoTradeEvent.find({ ingestedAt: { $gte: since }, feedSignaledAt: { $exists: true } })
    .select('fomoId createdAt detectedAt ingestedAt feedSignaledAt inNetworkId outNetworkId latencyProbe').lean().cursor();
  for await (const ev of sigCur) {
    candidates++;
    const at = firstBuyAt.get(`feed:${ev.fomoId}`);
    if (at === undefined) continue;
    signalsMatched++;
    const created = new Date(ev.createdAt).getTime();
    const signaled = new Date(ev.feedSignaledAt).getTime();
    const detectMs = ev.detectedAt ? new Date(ev.detectedAt).getTime() - created : null;
    const isSol = Number(ev.inNetworkId) === SOLANA_NETWORK_ID && Number(ev.outNetworkId) === SOLANA_NETWORK_ID;
    const hasProbe = ev.detectedAt != null;
    const isBackfill = hasProbe && detectMs > BACKFILL_MS;
    const groups = ['TOTAL', isSol ? 'cadena:solana' : 'cadena:otra'];
    if (hasProbe) groups.push(isBackfill ? 'flujo:backfill' : 'flujo:normal');
    if (hasProbe && !isBackfill) groups.push(`capa:${(ev.latencyProbe && ev.latencyProbe.tier) || 'sin-dato'}`);
    for (const g of groups) {
      push(g, 'emit', at - signaled);
      push(g, 'signal', at - created);
    }
  }

  const stageOf = (key) => {
    const b = buckets.get(key) || { ingest: [], detect: [], consume: [], emit: [], signal: [] };
    const o = {};
    for (const k of STAGES) o[k] = stats(b[k]);
    return o;
  };

  // Peores handles en flujo normal (excluye backfill) — se calculan antes de la
  // salida para que el resumen diario (cron) también los tenga.
  const worst = [...handleStats.entries()]
    .map(([h, arr]) => ({ handle: h, ...stats(arr) }))
    .filter((x) => x.n >= 2)
    .sort((a, b) => (b.p95 || 0) - (a.p95 || 0))
    .slice(0, 10);

  if (JSON_OUT) {
    const out = {};
    for (const k of buckets.keys()) out[k] = stageOf(k);
    console.log(JSON.stringify({
      windowHours: HOURS,
      totalEvents: total,
      coverage: {
        withDetect, withProbe, withSignal, backfill, nonSolana,
        signalsMatched, feedCandidates: candidates,
        identityCacheEntries: (() => { try { return Object.keys(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fomo_scraper_identities.json'), 'utf-8'))).length; } catch (e) { return 0; } })(),
      },
      groups: out,
      worst,
    }, null, 2));
    await mongoose.disconnect();
    return;
  }

  const pct = (a) => (total ? Math.round((a / total) * 100) : 0);
  let cacheEntries = 0;
  try { cacheEntries = Object.keys(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fomo_scraper_identities.json'), 'utf-8'))).length; } catch (e) { /* aún no existe */ }

  console.log('═'.repeat(78));
  console.log(`  REPORTE DE LATENCIA END-TO-END · ventana ${HOURS} h · ${total} eventos`);
  console.log('═'.repeat(78));
  console.log(`  con detectedAt: ${withDetect} (${pct(withDetect)}%) · con capa: ${withProbe} (${pct(withProbe)}%) · con feedSignaledAt: ${withSignal} (${pct(withSignal)}%)`);
  console.log(`  backfill (>15 min tras el trade): ${backfill} (${pct(backfill)}%) · no-Solana: ${nonSolana} (${pct(nonSolana)}%)`);
  if (cacheEntries) console.log(`  caché de identidad en disco: ${cacheEntries} handle→userId`);
  console.log(`  señales canónicas enganchadas (fomofirstbuys, join por eventId): ${signalsMatched}/${candidates} eventos consumidos por el feed`);
  console.log('  (todas las cifras en segundos)');

  printGroup('TOTAL', stageOf('TOTAL'));
  printGroup('FLUJO NORMAL (sonda + detectado <15 min)', stageOf('flujo:normal'), '← esta es la cifra que importa');
  printGroup('BACKFILL (primer poll que trae historial)', stageOf('flujo:backfill'));
  printGroup('SIN SONDA (ingerido antes de instrumentar)', stageOf('flujo:sin-sonda'));
  for (const t of ['hot', 'warm', 'cold', 'baseline']) printGroup(`CAPA ${t.toUpperCase()}`, stageOf(`capa:${t}`), t === 'baseline' ? '(primer poll, sin capa previa)' : '');
  printGroup('CADENA SOLANA (la única que puede generar señal)', stageOf('cadena:solana'));

  if (worst.length > 0) {
    console.log('\n  Peores handles en flujo normal (p95 de detección → candidatos a subir de capa):');
    for (const w of worst) console.log(`    @${w.handle.padEnd(22)} n=${pad(w.n, 3)}  p50=${pad(secs(w.p50), 5)}s  p95=${pad(secs(w.p95), 5)}s  max=${pad(secs(w.max), 6)}s`);
  }

  console.log('\n  Lectura rápida:');
  const normal = stageOf('flujo:normal');
  const tot = stageOf('TOTAL');
  if (normal.detect.n > 0) {
    console.log(`   • Un trade nuevo se detecta en p50 ≈ ${secs(normal.detect.p50)}s y p95 ≈ ${secs(normal.detect.p95)}s.`);
    const gap = normal.ingest.p95 && normal.detect.p95
      ? Math.abs(normal.detect.p95 - normal.ingest.p95) / normal.detect.p95 : 1;
    if (gap < 0.1) {
      console.log(`   • detect ≈ ingest (p95 ${secs(normal.detect.p95)}s vs ${secs(normal.ingest.p95)}s): el tramo scraper→DB aporta ~0 s.`);
      console.log('     El 100% del retardo es el INTERVALO DE POLLING (no el pipeline).');
    } else {
      console.log(`   • El tramo scraper→DB aporta p95 ≈ ${secs(normal.ingest.p95)}s; el resto es intervalo de polling.`);
    }
  } else {
    console.log('   • Aún no hay eventos en flujo normal: esperá un ciclo completo con la cuenta operativa.');
  }
  if (tot.consume.n > 0) console.log(`   • Consumo del feed loop: p95 ≈ ${secs(tot.consume.p95)}s (esperado <15s por FEED_SIGNAL_POLL_MS).`);
  if (tot.emit.n > 0) console.log(`   • Convergencia (feed → señal canónica): p95 ≈ ${secs(tot.emit.p95)}s — despreciable.`);
  const e2e = normal.signal.n > 0 ? normal.signal : null;
  if (e2e) {
    console.log(`   • EXTREMO A EXTREMO (trade → señal canónica, flujo normal): p50 ≈ ${secs(e2e.p50)}s · p95 ≈ ${secs(e2e.p95)}s  (n=${e2e.n}).`);
  } else if (tot.signal.n > 0) {
    console.log(`   • Señal canónica (ventana completa, incluye backfill): p50 ≈ ${secs(tot.signal.p50)}s · p95 ≈ ${secs(tot.signal.p95)}s.`);
    console.log('     Leerlo solo junto al bloque FLUJO NORMAL: el backfill infla este número.');
  } else {
    console.log('   • Sin señales canónicas enganchadas en la ventana (ningún first-buy disparó señal todavía).');
  }

  await mongoose.disconnect();
}

main().catch(async (e) => {
  console.error('[LATENCY] error:', e.message);
  try { await mongoose.disconnect(); } catch (_) { /* noop */ }
  process.exit(1);
});
