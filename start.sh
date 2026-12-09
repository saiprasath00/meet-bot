#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
mkdir -p recordings chrome-profile

# Ensure PulseAudio is running with a virtual null sink for Meet audio capture
pulseaudio --check >/dev/null 2>&1 || pulseaudio --start --exit-idle-time=-1
if ! pactl list short sinks | grep -q "meet_sink"; then
  pactl load-module module-null-sink sink_name=meet_sink sink_properties=device.description=MeetSink >/dev/null
fi
pactl set-default-sink meet_sink

# Clean stale X11 lock if container restarted
rm -f /tmp/.X99-lock

# Virtual display + window manager + VNC + noVNC
pgrep -f "Xvfb :99" >/dev/null 2>&1 || nohup Xvfb :99 -screen 0 1280x720x24 >/tmp/xvfb.log 2>&1 &
sleep 1

pgrep -f "fluxbox" >/dev/null 2>&1 || DISPLAY=:99 nohup fluxbox >/tmp/fluxbox.log 2>&1 &
pgrep -f "x11vnc -display :99" >/dev/null 2>&1 || nohup x11vnc -display :99 -nopw -listen localhost -xkb -forever >/tmp/x11vnc.log 2>&1 &
pgrep -f "websockify.*6080" >/dev/null 2>&1 || nohup websockify --web=/usr/share/novnc/ 6080 localhost:5900 >/tmp/novnc.log 2>&1 &

# Restart bot server cleanly in background so postStartCommand does not hang
pkill -f "node server.js" >/dev/null 2>&1 || true
DISPLAY=:99 PULSE_SINK=meet_sink nohup node server.js > bot.log 2>&1 &

# Automatically set Port 3000 visibility to public in GitHub Codespaces once listening
if [ -n "${CODESPACE_NAME:-}" ] && command -v gh >/dev/null 2>&1; then
  (
    for _ in $(seq 1 30); do
      if (echo >/dev/tcp/localhost/3000) >/dev/null 2>&1; then
        if gh codespace ports visibility 3000:public -c "$CODESPACE_NAME" >/dev/null 2>&1; then
          exit 0
        fi
      fi
      sleep 2
    done
  ) >/tmp/port-visibility.log 2>&1 &
fi

echo "Meet Audio Bot started. API on :3000, noVNC on :6080"
