#!/usr/bin/env bash
set -euo pipefail
APP_DIR=/opt/azul/backend
cd "$APP_DIR"
if [ ! -f .env ]; then echo "Missing $APP_DIR/.env" >&2; exit 1; fi
npm ci --omit=dev
pm install -g pm2 >/dev/null 2>&1 || true
pm run start --if-present
