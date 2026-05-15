#!/bin/bash

# RELLENA EL NOMBRE DEL REPOSITORIO (ej: usuario/repositorio)
REPO="richardvzla888/Master_Pump"

if [ -z "$REPO" ]; then
    echo "Error: Por favor, edita este script y pon el nombre de tu repositorio en la variable REPO."
    exit 1
fi

GH_TOKEN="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"
PRIVATE_KEY_PATH="/root/.ssh/id_rsa_github"
VPS_HOST="3.236.84.175"
VPS_USER="root"
VPS_SSH_PORT="22"

echo "Configurando secretos en GitHub para $REPO..."

# Función para setear secreto
set_secret() {
    echo "$2" | gh secret set "$1" --repo "$REPO"
}

export GH_TOKEN=$GH_TOKEN

# Secretos de Infraestructura
set_secret "SSH_PRIVATE_KEY" "$(cat $PRIVATE_KEY_PATH)"
set_secret "VPS_HOST" "$VPS_HOST"
set_secret "VPS_USER" "$VPS_USER"
set_secret "VPS_SSH_PORT" "$VPS_SSH_PORT"

# Secretos de Aplicación (Valores por defecto o placeholders)
set_secret "MONGO_URI" "mongodb://127.0.0.1:27017/master_pump"
# Estos deben ser proporcionados por el usuario o extraídos de un .env
# set_secret "TELEGRAM_TOKEN" "TU_TOKEN_AQUI"
# set_secret "ADMIN_ID" "TU_ID_AQUI"
# set_secret "DB_ENCRYPTION_KEY" "TU_LLAVE_AQUI"
# set_secret "SOLANA_RPC_URL" "TU_RPC_URL_AQUI"

echo "✅ Configuración de infraestructura completada."
echo "⚠️  RECUERDA: Debes añadir manualmente los secretos de la aplicación (TELEGRAM_TOKEN, etc.) en GitHub UI o editar este script."
