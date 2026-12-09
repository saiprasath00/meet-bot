#!/usr/bin/env bash
set -euo pipefail

sudo apt-get update
sudo apt-get install -y \
  xvfb \
  fluxbox \
  x11vnc \
  novnc \
  websockify \
  pulseaudio \
  ffmpeg \
  libnss3 \
  libatk1.0-0 \
  libatk-bridge2.0-0 \
  libcups2 \
  libdrm2 \
  libxkbcommon0 \
  libxcomposite1 \
  libxdamage1 \
  libxfixes3 \
  libxrandr2 \
  libgbm1 \
  libasound2

npm install
npx playwright install chromium --with-deps

mkdir -p recordings chrome-profile
chmod +x start.sh
