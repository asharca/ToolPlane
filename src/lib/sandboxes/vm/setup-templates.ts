import { z } from "zod";
import { SETUP_TEMPLATE_IDS, type SetupTemplate } from "./computer-contract";

export const setupTemplateSelection = z
  .array(z.enum(SETUP_TEMPLATE_IDS))
  .max(SETUP_TEMPLATE_IDS.length)
  .refine((ids) => new Set(ids).size === ids.length)
  .optional();

const apt = `set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt_install() {
  local listing status deadline=$((SECONDS + 300))
  while true; do
    if listing=$(sudo -n --preserve-env=http_proxy,https_proxy,no_proxy,DEBIAN_FRONTEND env LC_ALL=C apt-get -o DPkg::Lock::Timeout=300 -o APT::Update::Error-Mode=any -o Acquire::Retries=3 "$@" 2>&1); then
      printf '%s\\n' "$listing"
      return 0
    else
      status=$?
    fi
    printf '%s\\n' "$listing" >&2
    [[ "$listing" == *'Could not get lock'* && $SECONDS -lt $deadline ]] || return "$status"
    sleep 3
  done
}
apt_install update`;

export const setupTemplates: SetupTemplate[] = [
  {
    id: "desktop",
    check:
      "systemctl is-active --quiet toolplane-desktop && command -v xdotool >/dev/null && command -v import >/dev/null && test -x /usr/lib/firefox/firefox && grep -q 'o=Ubuntu' /etc/apt/preferences.d/mozilla",
    setup: `${apt}
apt_install install -y --no-install-recommends xfce4 tigervnc-standalone-server dbus-x11 xfce4-terminal x11-utils xfonts-base fonts-noto-cjk xdotool imagemagick ca-certificates curl
# Ubuntu's own firefox package only installs the snap; use Mozilla's APT repository.
# Unattended upgrades ignore the origin pin, so Ubuntu's package is never a candidate.
sudo -n install -d -m 0755 /etc/apt/keyrings
key=$(mktemp)
trap 'rm -f "$key"' EXIT
curl -fsSL https://packages.mozilla.org/apt/repo-signing-key.gpg -o "$key"
sudo -n install -m 0644 "$key" /etc/apt/keyrings/packages.mozilla.org.asc
echo 'deb [signed-by=/etc/apt/keyrings/packages.mozilla.org.asc] https://packages.mozilla.org/apt mozilla main' | sudo -n tee /etc/apt/sources.list.d/mozilla.list >/dev/null
printf 'Package: *\\nPin: origin packages.mozilla.org\\nPin-Priority: 1000\\n\\nPackage: firefox*\\nPin: release o=Ubuntu\\nPin-Priority: -1\\n' | sudo -n tee /etc/apt/preferences.d/mozilla >/dev/null
apt_install update
apt_install install -y --no-install-recommends --allow-downgrades firefox
# Skip the first-run terms and onboarding so people and the computer tool land on the page.
sudo -n install -d /etc/firefox/policies
sudo -n tee /etc/firefox/policies/policies.json >/dev/null <<'POLICIES'
{"policies":{"SkipTermsOfUse":true,"DisableTelemetry":true,"DontCheckDefaultBrowser":true,"OverrideFirstRunPage":"","OverridePostUpdatePage":"","UserMessaging":{"SkipOnboarding":true,"MoreFromMozilla":false,"FeatureRecommendations":false,"Locked":false}}}
POLICIES
# The panel's Web Browser launcher (exo-open) opens Firefox.
sudo -n install -d -m 0755 /etc/xdg/xfce4
sudo -n tee /etc/xdg/xfce4/helpers.rc >/dev/null <<'HELPERS'
WebBrowser=firefox
HELPERS
mkdir -p ~/.config/xfce4
touch ~/.config/xfce4/helpers.rc
sed -i '/^WebBrowser=/d;/^WebBrowserDismissed=/d' ~/.config/xfce4/helpers.rc
echo 'WebBrowser=firefox' >> ~/.config/xfce4/helpers.rc
sudo -n install -d /usr/local/libexec
sudo -n tee /usr/local/libexec/toolplane-desktop >/dev/null <<'DESKTOP'
#!/bin/bash
set -eu
export DISPLAY=:1
/usr/bin/Xtigervnc :1 -localhost yes -rfbport 5901 -SecurityTypes None -geometry 1600x900 -depth 24 -nolisten tcp &
vnc=$!
trap 'kill "$vnc" 2>/dev/null || true' EXIT
for ((i=0; i<100; i++)); do
  kill -0 "$vnc"
  xdpyinfo -display :1 >/dev/null 2>&1 && break
  sleep 0.1
done
xdpyinfo -display :1 >/dev/null
dbus-run-session -- startxfce4
DESKTOP
sudo -n chmod 0755 /usr/local/libexec/toolplane-desktop
sudo -n tee /etc/systemd/system/toolplane-desktop.service >/dev/null <<'UNIT'
[Unit]
Description=ToolPlane XFCE desktop
After=network.target local-fs.target cloud-init.service
ConditionPathIsDirectory=/home/toolplane
[Service]
User=toolplane
WorkingDirectory=/home/toolplane
RuntimeDirectory=toolplane-desktop
RuntimeDirectoryMode=0700
Environment=XDG_RUNTIME_DIR=/run/toolplane-desktop
ExecStart=/usr/local/libexec/toolplane-desktop
Restart=on-failure
RestartSec=2
[Install]
WantedBy=multi-user.target
UNIT
sudo -n systemctl daemon-reload
sudo -n systemctl enable --now toolplane-desktop.service`,
  },
  {
    id: "node",
    check: `node -e 'process.exit(process.release.lts && +process.versions.node.split(".")[0] >= 24 ? 0 : 1)' && npm --version`,
    setup: `${apt}
apt_install install -y --no-install-recommends ca-certificates curl gnupg
sudo -n install -d -m 0755 /etc/apt/keyrings
key=$(mktemp)
trap 'rm -f "$key"' EXIT
curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --batch --dearmor > "$key"
sudo -n install -m 0644 "$key" /etc/apt/keyrings/nodesource.gpg
echo 'deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main' | sudo -n tee /etc/apt/sources.list.d/nodesource.list >/dev/null
apt_install update
apt_install install -y --no-install-recommends nodejs`,
  },
  {
    id: "python",
    check:
      "dpkg -s python3-venv python3-pip pipx >/dev/null 2>&1 && /usr/local/bin/uv --version",
    setup: `${apt}
apt_install install -y --no-install-recommends python3-venv python3-pip pipx
sudo -n --preserve-env=http_proxy,https_proxy,no_proxy env PIPX_HOME=/opt/toolplane-pipx PIPX_BIN_DIR=/usr/local/bin pipx install uv`,
  },
  {
    id: "docker",
    check:
      "command -v docker && id -nG toolplane | tr ' ' '\\n' | grep -qx docker && systemctl is-active --quiet docker",
    setup: `${apt}
apt_install install -y --no-install-recommends docker.io
sudo -n usermod -aG docker toolplane
sudo -n systemctl enable --now docker`,
  },
];
