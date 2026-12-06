#!/bin/zsh
# Fábrica Agêntica no macOS: serviço (LaunchAgent) + app no Dock.
#   scripts/mac.sh install     # instala/atualiza serviço, app e atalho no Dock
#   scripts/mac.sh status | restart | logs | uninstall
set -euo pipefail

ROOT="${0:A:h:h}"
LABEL="com.fabrica-agentica.server"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
APP_NAME="Fábrica Agêntica"
APP="$HOME/Applications/$APP_NAME.app"
FABRICA_HOME="${FABRICA_HOME:-$HOME/.fabrica}"
LOG_DIR="$FABRICA_HOME/logs"
UID_NUM="$(id -u)"
NODE="$(command -v node)"

say() { print -P "%F{yellow}🏭%f $*"; }

xml_escape() { sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' <<< "$1"; }

write_plist() {
  mkdir -p "$HOME/Library/LaunchAgents" "$LOG_DIR"
  local path_env="$FABRICA_HOME/bin:$HOME/.local/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml_escape "$NODE")</string>
    <string>$(xml_escape "$ROOT/server/main.ts")</string>
  </array>
  <key>WorkingDirectory</key><string>$(xml_escape "$ROOT")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$(xml_escape "$path_env")</string>
    <key>HOME</key><string>$(xml_escape "$HOME")</string>
    <key>LANG</key><string>${LANG:-en_US.UTF-8}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>ProcessType</key><string>Interactive</string>
  <!-- as sessões tmux dos agentes sobrevivem quando o serviço reinicia -->
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key><string>$(xml_escape "$LOG_DIR/server.log")</string>
  <key>StandardErrorPath</key><string>$(xml_escape "$LOG_DIR/server.log")</string>
</dict>
</plist>
EOF
  plutil -lint "$PLIST" >/dev/null
}

service_loaded() { launchctl print "gui/$UID_NUM/$LABEL" >/dev/null 2>&1; }

start_service() {
  if service_loaded; then launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true; sleep 1; fi
  launchctl bootstrap "gui/$UID_NUM" "$PLIST"
  launchctl enable "gui/$UID_NUM/$LABEL"
}

wait_ready() {
  for _ in {1..40}; do
    curl -s -o /dev/null -m 1 http://127.0.0.1:4777/api/bootstrap && return 0
    sleep 0.25
  done
  return 1
}

build_icon() {
  local work="$1"
  local chrome="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  local png="$work/icon-1024.png"
  if [[ -x "$chrome" ]]; then
    "$chrome" --headless=new --disable-gpu --hide-scrollbars --user-data-dir="$work/chrome" \
      --default-background-color=00000000 --window-size=1024,1024 \
      --screenshot="$png" "file://$ROOT/mac/app-icon.svg" >/dev/null 2>&1 || true
  fi
  [[ -s "$png" ]] || { qlmanage -t -s 1024 -o "$work" "$ROOT/mac/app-icon.svg" >/dev/null 2>&1; mv "$work/app-icon.svg.png" "$png"; }
  local set="$work/AppIcon.iconset"
  mkdir -p "$set"
  for s in 16 32 128 256 512; do
    sips -z $s $s "$png" --out "$set/icon_${s}x${s}.png" >/dev/null
    sips -z $((s * 2)) $((s * 2)) "$png" --out "$set/icon_${s}x${s}@2x.png" >/dev/null
  done
  iconutil -c icns "$set" -o "$work/AppIcon.icns"
}

build_app() {
  local work; work="$(mktemp -d /tmp/fabrica-app.XXXX)"
  say "Compilando o app nativo…"
  swiftc -O -o "$work/FabricaAgentica" "$ROOT/mac/FabricaAgentica.swift" -framework Cocoa -framework WebKit -framework UserNotifications
  build_icon "$work"
  local was_running=0
  if pgrep -x FabricaAgentica >/dev/null; then
    was_running=1
    osascript -e 'tell application id "com.fabrica-agentica.app" to quit' >/dev/null 2>&1 || true
    sleep 1
  fi
  rm -rf "$APP"
  mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
  cp "$work/FabricaAgentica" "$APP/Contents/MacOS/FabricaAgentica"
  cp "$work/AppIcon.icns" "$APP/Contents/Resources/AppIcon.icns"
  cat > "$APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>$APP_NAME</string>
  <key>CFBundleDisplayName</key><string>$APP_NAME</string>
  <key>CFBundleIdentifier</key><string>com.fabrica-agentica.app</string>
  <key>CFBundleExecutable</key><string>FabricaAgentica</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>NSAppTransportSecurity</key>
  <dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict>
</plist>
EOF
  codesign --force --deep -s - "$APP" >/dev/null 2>&1 || true
  # avisa o Finder/Dock que o ícone mudou
  touch "$APP"
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$APP" >/dev/null 2>&1 || true
  rm -rf "$work"
  if [[ $was_running == 1 ]]; then open "$APP"; fi
}

add_to_dock() {
  python3 - "$APP" "$APP_NAME" <<'PY'
import plistlib, subprocess, sys, random, pathlib, time
app, label = sys.argv[1], sys.argv[2]
d = plistlib.loads(subprocess.run(["defaults", "export", "com.apple.dock", "-"], capture_output=True).stdout)
apps = d.setdefault("persistent-apps", [])
if any("com.fabrica-agentica.app" == a.get("tile-data", {}).get("bundle-identifier") or app in str(a.get("tile-data", {}).get("file-data", {}).get("_CFURLString", "")) for a in apps):
    print("🏭 Já está no Dock."); sys.exit(0)
apps.append({
    "GUID": random.randint(1, 2**31),
    "tile-type": "file-tile",
    "tile-data": {
        "bundle-identifier": "com.fabrica-agentica.app",
        "file-label": label,
        "file-type": 1,
        "file-data": {"_CFURLString": pathlib.Path(app).as_uri() + "/", "_CFURLStringType": 15},
    },
})
subprocess.run(["defaults", "import", "com.apple.dock", "-"], input=plistlib.dumps(d), check=True)
subprocess.run(["killall", "Dock"])
print("🏭 Adicionado ao Dock.")
PY
}

remove_from_dock() {
  python3 - "$APP_NAME.app" <<'PY' || true
import plistlib, subprocess, sys
name = sys.argv[1]
raw = subprocess.run(["defaults", "export", "com.apple.dock", "-"], capture_output=True).stdout
d = plistlib.loads(raw)
apps = d.get("persistent-apps", [])
kept = [a for a in apps if name not in str(a.get("tile-data", {}).get("file-data", {}).get("_CFURLString", ""))]
if len(kept) != len(apps):
    d["persistent-apps"] = kept
    subprocess.run(["defaults", "import", "com.apple.dock", "-"], input=plistlib.dumps(d), check=True)
    subprocess.run(["killall", "Dock"])
PY
}

case "${1:-install}" in
  install)
    say "Front-end…"; (cd "$ROOT" && npm run build >/dev/null)
    say "Serviço (LaunchAgent $LABEL)…"; write_plist; start_service
    if wait_ready; then say "Serviço no ar em http://127.0.0.1:4777"; else say "O serviço não respondeu; veja $LOG_DIR/server.log"; fi
    build_app
    say "App: $APP"
    add_to_dock
    ;;
  app) build_app; add_to_dock ;;
  dock) add_to_dock ;;
  status)
    if service_loaded; then launchctl print "gui/$UID_NUM/$LABEL" | grep -E "state =|pid =|last exit" | sed 's/^\s*//'; else echo "serviço não carregado"; fi
    curl -s -o /dev/null -w "HTTP %{http_code}\n" -m 2 http://127.0.0.1:4777/api/bootstrap || echo "sem resposta"
    ;;
  restart) launchctl kickstart -k "gui/$UID_NUM/$LABEL" && wait_ready && say "Reiniciado." ;;
  logs) tail -n 80 -f "$LOG_DIR/server.log" ;;
  uninstall)
    launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
    remove_from_dock
    rm -rf "$APP"
    say "Serviço, app e atalho do Dock removidos. (Dados em $FABRICA_HOME e sessões tmux continuam.)"
    ;;
  *) echo "uso: scripts/mac.sh install|app|dock|status|restart|logs|uninstall"; exit 2 ;;
esac
