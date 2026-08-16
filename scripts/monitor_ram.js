#!/usr/bin/env node
/**
 * Monitor de RAM + restarts de los procesos PM2 del proyecto.
 *
 * Ejecutado por cron (cada 15 min). Hace una snapshot de memoria (RSS) y del
 * contador de restarts de cada proceso. Si detecta que un proceso reinició
 * (crash o max_memory_restart) o que no está online, envía una alerta por
 * Telegram al LOG_GROUP_ID.
 *
 * Log:      /var/log/master_pump_ram.log
 * Estado:   /var/log/master_pump_ram_state.json
 */

'use strict';

const fs = require('fs');
const { execSync, execFileSync } = require('child_process');

const STATE_FILE = '/var/log/master_pump_ram_state.json';
const LOG_FILE = '/var/log/master_pump_ram.log';
const ENV_FILE = '/root/workspace/master_pump/.env';

function loadEnv() {
  const env = {};
  try {
    const content = fs.readFileSync(ENV_FILE, 'utf8');
    for (const line of content.split('\n')) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch (e) {
    /* .env ausente -> sin alertas, solo log */
  }
  return env;
}

function getPm2State() {
  const raw = execSync('pm2 jlist', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  // pm2 jlist a veces emite NaN/Infinity (JSON inválido). Sanitizar antes de parsear.
  const sanitized = raw.replace(/-Infinity/g, 'null').replace(/Infinity/g, 'null').replace(/NaN/g, 'null');
  const list = JSON.parse(sanitized);
  const out = {};
  for (const p of list) {
    out[p.name] = {
      restarts: p.pm2_env.restart_time || 0,
      memMb: Math.round((p.monit && p.monit.memory || 0) / 1048576),
      status: p.pm2_env.status,
    };
  }
  return out;
}

function sendTelegram(token, chatId, text) {
  if (!token || !chatId) return false;
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const payload = JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true });
  try {
    execFileSync('curl', ['-s', '-m', '15', '-X', 'POST', url, '-H', 'Content-Type: application/json', '-d', payload], { stdio: 'ignore' });
    return true;
  } catch (e) {
    return false;
  }
}

function main() {
  const env = loadEnv();
  const token = env.TELEGRAM_TOKEN;
  const chatId = env.LOG_GROUP_ID || env.PULSE_ALERT_CHAT_ID;

  let cur;
  try {
    cur = getPm2State();
  } catch (e) {
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ERROR pm2 jlist: ${e.message}\n`);
    return;
  }

  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { /* primera ejecución */ }

  const alerts = [];
  const snapshot = [];
  const names = Object.keys(cur).sort();
  for (const name of names) {
    const s = cur[name];
    snapshot.push(`${name}=${s.memMb}MB r${s.restarts} ${s.status}`);
    const p = prev[name];
    if (p && s.restarts > p.restarts) {
      alerts.push(`🔄 ${name}: +${s.restarts - p.restarts} restart(s) (total ${s.restarts}) — ${s.memMb}MB`);
    } else if (p && s.restarts < p.restarts) {
      // Counter went backwards: the process was deleted + recreated (deploy),
      // which resets PM2's restart counter to 0. Report the reset explicitly so
      // the group never reads "0 reinicios" when the process has restarted many
      // times before (e.g. fomo-scraper: 34 → 0 tras recreación).
      alerts.push(`🔄 ${name}: contador de reinicios RESETEADO por recreación (${p.restarts} → ${s.restarts}) — ${s.memMb}MB`);
    } else if (!p) {
      // New process in PM2 (first snapshot after creation).
      alerts.push(`🆕 ${name}: nuevo en PM2 (r${s.restarts}) — ${s.memMb}MB`);
    }
    if (s.status !== 'online') {
      alerts.push(`⚠️ ${name}: estado ${s.status}`);
    }
  }
  // Processes that were in the previous snapshot but no longer exist (deleted).
  for (const name of Object.keys(prev)) {
    if (!cur[name]) {
      alerts.push(`🗑️ ${name}: eliminado de PM2`);
    }
  }

  fs.appendFileSync(LOG_FILE, `${new Date().toISOString()}  ${snapshot.join(' | ')}\n`);

  if (alerts.length > 0) {
    const text = `📊 RAM monitor ${new Date().toISOString().slice(0, 19)}\n` + alerts.join('\n');
    sendTelegram(token, chatId, text);
  }

  fs.writeFileSync(STATE_FILE, JSON.stringify(cur, null, 2));
}

main();
