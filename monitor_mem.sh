#!/usr/bin/env bash
# Memory monitor for pulse-workers — checks PM2 status and logs memory trends
# Usage: bash monitor_mem.sh [interval_sec] [max_iterations]
#   Default: 1800s (30 min), infinite

INTERVAL=${1:-1800}
MAX_ITER=${2:-9999}
LOG_FILE="/root/.pm2/logs/mem_monitor.log"

echo "=== MEMORY MONITOR STARTED $(date) ===" | tee -a "$LOG_FILE"
echo "Interval: ${INTERVAL}s | Max iterations: ${MAX_ITER} | Log: $LOG_FILE" | tee -a "$LOG_FILE"

PREV_MEM=0
ITER=0

while [ $ITER -lt $MAX_ITER ]; do
  ITER=$((ITER + 1))
  NOW=$(date '+%Y-%m-%d %H:%M:%S')
  
  # Extract memory from pm2 status
  STATUS=$(pm2 jlist 2>/dev/null | node -e "
    const d=JSON.parse(require('fs').readFileSync('/dev/stdin','utf8'));
    for(const s of d) {
      if(s.name==='pulse-workers') console.log(s.pm2_env.status,s.monit.memory/1048576,s.pm2_env.restart_time);
    }
  " 2>/dev/null)
  
  STATUS_PULSE=$(echo "$STATUS" | awk '{print $1}')
  MEM_MB=$(echo "$STATUS" | awk '{printf "%.0f", $2}')
  RESTARTS=$(pm2 list 2>/dev/null | grep pulse-workers | awk '{print $12}')
  
  DELTA=""
  if [ "$PREV_MEM" != "0" ] && [ -n "$MEM_MB" ]; then
    D=$((MEM_MB - PREV_MEM))
    if [ $D -gt 0 ]; then DELTA="+${D}MB ⬆️"; elif [ $D -lt 0 ]; then DELTA="${D}MB ⬇️"; else DELTA="0MB ➡️"; fi
  fi
  
  LINE="[$NOW] #${ITER} | pulse-workers: ${STATUS_PULSE} ${MEM_MB}MB ${DELTA} | restarts: ${RESTARTS}"
  echo "$LINE" | tee -a "$LOG_FILE"
  
  # Alert if memory exceeds thresholds
  if [ -n "$MEM_MB" ]; then
    if [ "$MEM_MB" -gt 380 ]; then
      echo "⚠️  WARNING: pulse-workers approaching 400MB limit (${MEM_MB}MB)!" | tee -a "$LOG_FILE"
    fi
  fi
  
  PREV_MEM=$MEM_MB
  sleep "$INTERVAL"
done
