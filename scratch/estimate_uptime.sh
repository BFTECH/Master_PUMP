#!/bin/bash
# estimate_uptime.sh — Analiza logs de pulse-workers para estimar tiempo hasta OOM
# Usa solo bash integer arithmetic (no depende de bc)
# Uso: bash scratch/estimate_uptime.sh

export PATH="$HOME/.local/bin:$PATH"

echo "══════════════════════════════════════════════════════════════════════"
echo "  ESTIMADOR DE UPTIME — pulse-workers"
echo "  Analizando crecimiento de heap desde logs PM2"
echo "══════════════════════════════════════════════════════════════════════"
echo ""

# ─── Extraer muestras ─────────────────────────────────────────────────
RAW=$(pm2 logs pulse-workers --nostream --lines 5000 2>/dev/null \
  | grep "MEMORY_MONITOR.*pulse-workers")

if [ -z "$RAW" ]; then
  echo "❌ No se encontraron muestras de MEMORY_MONITOR."
  exit 1
fi

# Guardar en temp
TMPF=$(mktemp)
echo "$RAW" > "$TMPF"

# Extraer campos
grep -oP '\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+' "$TMPF" > /tmp/est_ts.txt
grep -oP 'heapUsed: \K[0-9.]+' "$TMPF" > /tmp/est_hu.txt
grep -oP 'heapTotal: \K[0-9.]+' "$TMPF" > /tmp/est_ht.txt
grep -oP 'rss: \K[0-9.]+' "$TMPF" > /tmp/est_rs.txt
grep -oP 'activeTimers: \K[0-9]+' "$TMPF" > /tmp/est_at.txt

rm -f "$TMPF"

# Combinar y filtrar: eliminar samples con heap=0 (basura post-crash)
paste -d'|' /tmp/est_ts.txt /tmp/est_hu.txt /tmp/est_ht.txt /tmp/est_rs.txt /tmp/est_at.txt \
  | awk -F'|' '$2+0 > 0 {print}' > /tmp/est_samples.txt

SAMPLES=$(cat /tmp/est_samples.txt)
SAMPLE_COUNT=$(echo "$SAMPLES" | wc -l)

if [ "$SAMPLE_COUNT" -lt 2 ]; then
  echo "❌ Muy pocas muestras válidas (${SAMPLE_COUNT}). Necesito al menos 2."
  exit 1
fi

# ─── Cargar arrays ─────────────────────────────────────────────────────
mapfile -t TIMES  < <(cut -d'|' -f1 /tmp/est_samples.txt)
mapfile -t HEAPS  < <(cut -d'|' -f2 /tmp/est_samples.txt)
mapfile -t HTOTAL < <(cut -d'|' -f3 /tmp/est_samples.txt)
mapfile -t RSSES  < <(cut -d'|' -f4 /tmp/est_samples.txt)
mapfile -t TIMERS < <(cut -d'|' -f5 /tmp/est_samples.txt)

HEAP_LIMIT_MB=803

# ─── Tabla de muestras ─────────────────────────────────────────────────
echo "📊 MUESTRAS VÁLIDAS (${SAMPLE_COUNT} puntos, filtradas de ruido post-crash)"
echo "──────────────────────────────────────────────────────────────────────"
printf "%-19s %7s %7s %7s %7s\n" "TIMESTAMP" "HEAP" "TOTAL" "RSS" "TIMERS"
echo "──────────────────────────────────────────────────────────────────────"

for ((i=0; i<SAMPLE_COUNT; i++)); do
  TS_SHORT="${TIMES[$i]##* }"
  H="${HEAPS[$i]}"
  HT="${HTOTAL[$i]}"
  RS="${RSSES[$i]}"
  AT="${TIMERS[$i]}"
  # Redondear a entero
  H_INT=$(printf "%.0f" "$H" 2>/dev/null || echo "$H" | cut -d'.' -f1)
  HT_INT=$(printf "%.0f" "$HT" 2>/dev/null || echo "$HT" | cut -d'.' -f1)
  RS_INT=$(printf "%.0f" "$RS" 2>/dev/null || echo "$RS" | cut -d'.' -f1)
  PCT=$(( H_INT * 100 / HEAP_LIMIT_MB ))
  printf "%-19s %6sMB %4s%% %6sMB %6sMB %7s\n" "$TS_SHORT" "$H_INT" "$PCT" "$HT_INT" "$RS_INT" "$AT"
done
echo ""

# ─── Calcular tasas ────────────────────────────────────────────────────
echo "📈 CRECIMIENTO ENTRE MUESTRAS"
echo "──────────────────────────────────────────────────────────────────────"

declare -a GROWTH_RATES
TOTAL_GROWTH=0
TOTAL_SECS=0
GC_COUNT=0
GC_TOTAL=0

for ((i=1; i<SAMPLE_COUNT; i++)); do
  T1_EPOCH=$(date -d "${TIMES[$((i-1))]}" +%s 2>/dev/null)
  T2_EPOCH=$(date -d "${TIMES[$i]}" +%s 2>/dev/null)
  
  if [ -z "$T1_EPOCH" ] || [ -z "$T2_EPOCH" ]; then
    continue
  fi
  
  DS=$(( T2_EPOCH - T1_EPOCH ))
  if [ "$DS" -le 0 ]; then continue; fi
  
  H1="${HEAPS[$((i-1))]%.*}"
  H2="${HEAPS[$i]%.*}"
  DH=$(( H2 - H1 ))
  
  # tasa en MB/min * 10 (fixed-point 1 decimal)
  RATE_X10=$(( DH * 600 / DS ))
  RATE_INT=$(( RATE_X10 / 10 ))
  RATE_DEC=$(( RATE_X10 < 0 ? (-RATE_X10) % 10 : RATE_X10 % 10 ))
  
  TAG="+"
  if [ "$DH" -lt -5 ]; then
    TAG="↓GC"
    GC_COUNT=$(( GC_COUNT + 1 ))
    GC_TOTAL=$(( GC_TOTAL - DH ))
  elif [ "$DH" -gt 0 ]; then
    GROWTH_RATES+=("$RATE_X10")
    TOTAL_GROWTH=$(( TOTAL_GROWTH + DH ))
    TOTAL_SECS=$(( TOTAL_SECS + DS ))
  else
    TAG="~"
  fi
  
  TS1="${TIMES[$((i-1))]##* }"
  TS2="${TIMES[$i]##* }"
  printf "  %-16s → %-16s  Δ%+4dMB  %3ds  %3d.%d MB/min %s\n" \
    "$TS1" "$TS2" "$DH" "$DS" "$RATE_INT" "$RATE_DEC" "$TAG"
done
echo ""

# ─── Estadísticas ──────────────────────────────────────────────────────
FIRST_H="${HEAPS[0]%.*}"
LAST_H="${HEAPS[$((SAMPLE_COUNT-1))]%.*}"
LAST_HT="${HTOTAL[$((SAMPLE_COUNT-1))]%.*}"
LAST_RSS="${RSSES[$((SAMPLE_COUNT-1))]%.*}"

# Tiempo total
T_first=$(date -d "${TIMES[0]}" +%s 2>/dev/null)
T_last=$(date -d "${TIMES[$((SAMPLE_COUNT-1))]}" +%s 2>/dev/null)
SPAN_SEC=$(( T_last - T_first ))
SPAN_MIN=$(( SPAN_SEC / 60 ))

# Tasa promedio
AVG_RATE_X10=0
if [ "$TOTAL_SECS" -gt 0 ]; then
  AVG_RATE_X10=$(( TOTAL_GROWTH * 600 / TOTAL_SECS ))
fi
AVG_INT=$(( AVG_RATE_X10 / 10 ))
AVG_DEC=$(( AVG_RATE_X10 < 0 ? (-AVG_RATE_X10) % 10 : AVG_RATE_X10 % 10 ))

# Tasa mediana
MED_STR="N/A"
if [ ${#GROWTH_RATES[@]} -gt 0 ]; then
  SORTED=($(printf '%s\n' "${GROWTH_RATES[@]}" | sort -n))
  MID=$(( ${#SORTED[@]} / 2 ))
  MED_X10="${SORTED[$MID]}"
  MED_INT=$(( MED_X10 / 10 ))
  MED_DEC=$(( MED_X10 < 0 ? (-MED_X10) % 10 : MED_X10 % 10 ))
  MED_STR="${MED_INT}.${MED_DEC}"
fi

# Max rate
MAX_X10=0
if [ ${#GROWTH_RATES[@]} -gt 0 ]; then
  MAX_X10=$(printf '%s\n' "${GROWTH_RATES[@]}" | sort -n | tail -1)
fi
MAX_INT=$(( MAX_X10 / 10 ))
MAX_DEC=$(( MAX_X10 < 0 ? (-MAX_X10) % 10 : MAX_X10 % 10 ))

echo "══════════════════════════════════════════════════════════════════════"
echo "  📊 RESUMEN ESTADÍSTICO"
echo "══════════════════════════════════════════════════════════════════════"
printf "  %-30s %s\n" "Muestras:" "$SAMPLE_COUNT"
printf "  %-30s %s min\n" "Período:" "$SPAN_MIN"
printf "  %-30s %dMB → %dMB (Δ%+dMB)\n" "Heap:" "$FIRST_H" "$LAST_H" "$((LAST_H - FIRST_H))"
printf "  %-30s %dMB\n" "Heap actual total/V8:" "$LAST_HT"
printf "  %-30s %dMB\n" "RSS actual:" "$LAST_RSS"
printf "  %-30s %d.%d MB/min\n" "Tasa avg (solo subidas):" "$AVG_INT" "$AVG_DEC"
printf "  %-30s %s MB/min\n" "Tasa mediana:" "$MED_STR"
printf "  %-30s %d.%d MB/min\n" "Tasa máxima:" "$MAX_INT" "$MAX_DEC"
printf "  %-30s %d eventos, %dMB liberado\n" "GC naturales:" "$GC_COUNT" "$GC_TOTAL"
echo ""

# ─── Proyección ────────────────────────────────────────────────────────
echo "══════════════════════════════════════════════════════════════════════"
echo "  ⏱ PROYECCIÓN DE UPTIME (límite: ${HEAP_LIMIT_MB}MB)"
echo "══════════════════════════════════════════════════════════════════════"

if [ "$AVG_RATE_X10" -le 0 ]; then
  echo "  ✅ El heap no está creciendo. Sin riesgo inminente de OOM."
else
  HEADROOM=$(( HEAP_LIMIT_MB - LAST_H ))
  
  # Escenario promedio
  MIN_AVG=$(( HEADROOM * 10 / AVG_RATE_X10 ))
  HRS_AVG=$(( MIN_AVG / 60 ))
  MIN_REM=$(( MIN_AVG % 60 ))
  
  # Escenario pesimista (tasa max)
  MIN_MAX=0
  if [ "$MAX_X10" -gt 0 ]; then
    MIN_MAX=$(( HEADROOM * 10 / MAX_X10 ))
  fi
  HRS_MAX=$(( MIN_MAX / 60 ))
  MINM_MAX=$(( MIN_MAX % 60 ))
  
  # Hasta GC forzado (75% = 602MB)
  GC_LIMIT=602
  HEADROOM_GC=$(( GC_LIMIT - LAST_H ))
  MIN_GC=0
  if [ "$HEADROOM_GC" -gt 0 ] && [ "$AVG_RATE_X10" -gt 0 ]; then
    MIN_GC=$(( HEADROOM_GC * 10 / AVG_RATE_X10 ))
  fi
  HRS_GC=$(( MIN_GC / 60 ))
  MINM_GC=$(( MIN_GC % 60 ))
  
  echo "  Heap actual: ${LAST_H}MB | Margen hasta OOM: ${HEADROOM}MB"
  echo ""
  echo "  📈 Promedio (${AVG_INT}.${AVG_DEC} MB/min):"
  echo "     ⏱ ${MIN_AVG} min (${HRS_AVG}h ${MIN_REM}m)"
  echo ""
  echo "  🔴 Pesimista (${MAX_INT}.${MAX_DEC} MB/min):"
  echo "     ⏱ ${MIN_MAX} min (${HRS_MAX}h ${MINM_MAX}m)"
  echo ""
  
  if [ "$HEADROOM_GC" -gt 0 ]; then
    echo "  🟡 Hasta GC forzado al 75% (${GC_LIMIT}MB):"
    echo "     Margen: ${HEADROOM_GC}MB → ~${MIN_GC} min (${HRS_GC}h ${MINM_GC}m)"
  else
    echo "  🟡 GC forzado: YA debería haberse disparado (heap > 602MB)"
  fi
  echo ""
fi

# ─── Recomendación ─────────────────────────────────────────────────────
echo "══════════════════════════════════════════════════════════════════════"
echo "  💡 RECOMENDACIÓN"
echo "══════════════════════════════════════════════════════════════════════"

if [ "$AVG_RATE_X10" -le 0 ]; then
  echo "  ✅ Heap estable. No se requiere acción."
elif [ "$MIN_AVG" -lt 30 ]; then
  echo "  🔴 CRÍTICO: <30 min de uptime. Reducir concurrencia YA."
  echo "     Parche: pm2 set pulse-workers cron_restart '0 */2 * * *'"
elif [ "$MIN_AVG" -lt 120 ]; then
  echo "  🟠 ALERTA: 30-120 min. Reinicio programado recomendado."
elif [ "$MIN_AVG" -lt 480 ]; then
  echo "  🟡 PRECAUCIÓN: 2-8h. El GC forzado debería aguantar."
else
  echo "  🟢 ESTABLE: >8h. El GC forzado está funcionando."
fi
echo ""

rm -f /tmp/est_ts.txt /tmp/est_hu.txt /tmp/est_ht.txt /tmp/est_rs.txt /tmp/est_at.txt /tmp/est_samples.txt
