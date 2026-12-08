#!/bin/bash
# Abre el túnel a la base de copia (`echronometer_test`), igual que api_eauction_v2/scripts/tunnel.sh. Déjalo corriendo en
# su propia terminal; se cierra con Ctrl+C. Es el mismo MySQL del droplet que usa eAuction: si su túnel ya está abierto en
# 33306, sirve para los dos.
set -euo pipefail
cd "$(dirname "$0")/.."
HOST=$(grep -E '^DROPLET_HOST=' .env | cut -d= -f2-)
[ -n "$HOST" ] || { echo "Falta DROPLET_HOST en .env"; exit 1; }
echo "Túnel abierto en 127.0.0.1:33306. Ctrl+C para cerrar."
# `ControlPath=none`: conexión propia. Si usara la compartida del Mac, el túnel no se cerraría con Ctrl+C.
exec ssh -o ControlPath=none -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -N -L 33306:127.0.0.1:3306 "lescalona@$HOST"
