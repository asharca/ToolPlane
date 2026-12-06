#!/usr/bin/env bash
# Build and install the pre-baked ToolPlane KVM desktop base image locally.
# Keeps all credentials, SSH host keys, machine-id, and cloud-init state clean.
set -euo pipefail

LIBVIRT_URI="${TOOLPLANE_LIBVIRT_URI:-qemu:///system}"
POOL="toolplane-vm"
POOL_PATH="/var/lib/libvirt/images/toolplane-vm"
SOURCE_IMAGE="ubuntu-24.04-20261017"
SOURCE_VOL="base-${SOURCE_IMAGE}.qcow2"
SOURCE_MARKER="${SOURCE_VOL}.verified"
SOURCE_URL="https://cloud-images.ubuntu.com/releases/noble/release-20261017/ubuntu-24.04-server-cloudimg-amd64.img"
SOURCE_SHA="04e8f2461a16a44e78a370284471f29616cdd9baf1893df25807b71f985b6c94"
SOURCE_BYTES=621284352

TARGET_IMAGE="ubuntu-24.04-desktop-20261017"
TARGET_VOL="base-${TARGET_IMAGE}.qcow2"
TARGET_MARKER="${TARGET_VOL}.verified"

APT_MIRROR=""
KEEP_APT_MIRROR=0
OUTPUT_PATH=""
INSTALL_POOL=1
FORCE=0

usage() {
  cat <<'EOF'
Usage: scripts/build-vm-desktop-image.sh [options]

Options:
  --apt-mirror <url>   Rewrite Ubuntu APT URIs during build (e.g. https://mirrors.tuna.tsinghua.edu.cn/ubuntu)
  --keep-apt-mirror    Keep the custom APT mirror in the final image (default restores Ubuntu official URIs)
  --output <path>      Also write the compressed qcow2 image to this path
  --no-install         Do not upload into libvirt pool (requires --output)
  --force              Overwrite existing verified target volume if no VM overlays depend on it
  -h, --help           Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --apt-mirror)
      [[ $# -ge 2 ]] || { echo "Missing value for --apt-mirror" >&2; exit 2; }
      APT_MIRROR="${2%/}"
      shift 2
      ;;
    --keep-apt-mirror)
      KEEP_APT_MIRROR=1
      shift
      ;;
    --output)
      [[ $# -ge 2 ]] || { echo "Missing value for --output" >&2; exit 2; }
      OUTPUT_PATH="$2"
      shift 2
      ;;
    --no-install)
      INSTALL_POOL=0
      shift
      ;;
    --force)
      FORCE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -n "$APT_MIRROR" && ! "$APT_MIRROR" =~ ^https?://[a-zA-Z0-9._:/-]+$ ]]; then
  echo "Invalid --apt-mirror URL: $APT_MIRROR" >&2
  exit 2
fi
if [[ "$INSTALL_POOL" -eq 0 && -z "$OUTPUT_PATH" ]]; then
  echo "--no-install requires --output <path>" >&2
  exit 2
fi

for cmd in qemu-system-x86_64 qemu-img cloud-localds sha256sum base64; do
  command -v "$cmd" >/dev/null || { echo "Missing required tool: $cmd" >&2; exit 1; }
done
if [[ ! -r /dev/kvm || ! -w /dev/kvm ]]; then
  echo "/dev/kvm is not accessible for the current user" >&2
  exit 1
fi
if [[ "$INSTALL_POOL" -eq 1 ]]; then
  command -v virsh >/dev/null || { echo "Missing required tool: virsh" >&2; exit 1; }
fi

v() {
  LC_ALL=C virsh --connect "$LIBVIRT_URI" "$@"
}

pool_exists() {
  v pool-list --all --name | awk 'NF { print $1 }' | grep -qx "$POOL"
}

pool_active() {
  v pool-list --name | awk 'NF { print $1 }' | grep -qx "$POOL"
}

pool_volumes() {
  v vol-list "$POOL" | awk 'NR > 2 && NF > 0 { print $1 }'
}

if [[ "$INSTALL_POOL" -eq 1 ]]; then
  v version >/dev/null
  if pool_exists; then
    if ! pool_active; then
      v pool-start "$POOL" >/dev/null
    fi
    EXISTING_VOLS="$(pool_volumes)"
    if grep -qxF "$TARGET_VOL" <<<"$EXISTING_VOLS" && grep -qxF "$TARGET_MARKER" <<<"$EXISTING_VOLS"; then
      if [[ "$FORCE" -ne 1 ]]; then
        echo "Verified volume $TARGET_VOL already exists in pool $POOL (pass --force to rebuild)."
        exit 0
      fi
      while IFS= read -r vol; do
        [[ "$vol" == *.qcow2 ]] || continue
        [[ "$vol" == "$TARGET_VOL" || "$vol" == "$SOURCE_VOL" ]] && continue
        if v vol-dumpxml "$vol" --pool "$POOL" | grep -qF "${POOL_PATH}/${TARGET_VOL}"; then
          echo "Refusing --force: volume $vol still uses $TARGET_VOL as backingStore." >&2
          exit 1
        fi
      done <<<"$EXISTING_VOLS"
    fi
  fi
fi

WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/toolplane-vm-desktop-build-XXXXXX")"
trap 'rm -rf "$WORKDIR"' EXIT

fetch_source() {
  if command -v virsh >/dev/null && pool_active 2>/dev/null; then
    local vols
    vols="$(pool_volumes)"
    if grep -qxF "$SOURCE_VOL" <<<"$vols" && grep -qxF "$SOURCE_MARKER" <<<"$vols"; then
      echo "Copying verified base image $SOURCE_VOL from libvirt pool $POOL..."
      v vol-download --pool "$POOL" "$SOURCE_VOL" "$WORKDIR/source.qcow2"
      return 0
    fi
  fi
  command -v curl >/dev/null || { echo "Missing required tool: curl" >&2; exit 1; }
  echo "Downloading base Ubuntu image from $SOURCE_URL..."
  curl -fsSL "$SOURCE_URL" -o "$WORKDIR/source.qcow2"
}

fetch_source
ACTUAL_BYTES="$(wc -c < "$WORKDIR/source.qcow2" | tr -d ' ')"
ACTUAL_SHA="$(sha256sum "$WORKDIR/source.qcow2" | awk '{print $1}')"
if [[ "$ACTUAL_BYTES" -ne "$SOURCE_BYTES" || "$ACTUAL_SHA" != "$SOURCE_SHA" ]]; then
  echo "Source image checksum/size mismatch (bytes=$ACTUAL_BYTES sha256=$ACTUAL_SHA)" >&2
  exit 1
fi

cp "$WORKDIR/source.qcow2" "$WORKDIR/work.qcow2"
qemu-img resize "$WORKDIR/work.qcow2" 10G >/dev/null

cat > "$WORKDIR/guest-build.sh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
exec >> /dev/ttyS1 2>&1
export DEBIAN_FRONTEND=noninteractive
APT_MIRROR=$(printf '%q' "$APT_MIRROR")
KEEP_APT_MIRROR=$(printf '%q' "$KEEP_APT_MIRROR")

on_error() {
  local rc=\$?
  printf '\nTOOLPLANE_VM_DESKTOP_BUILD_FAILED rc=%s line=%s\n' "\$rc" "\${BASH_LINENO[0]:-?}" > /dev/ttyS1 || true
  sync || true
  systemctl poweroff || poweroff -f || true
}
trap on_error ERR

if [[ -n "\$APT_MIRROR" && -f /etc/apt/sources.list.d/ubuntu.sources ]]; then
  cp /etc/apt/sources.list.d/ubuntu.sources /run/ubuntu.sources.orig
  sed -i -E "s#https?://(archive|security)\\.ubuntu\\.com/ubuntu/?#\${APT_MIRROR}/#g" /etc/apt/sources.list.d/ubuntu.sources
fi

apt_retry() {
  apt-get -o DPkg::Lock::Timeout=300 -o APT::Update::Error-Mode=any -o Acquire::Retries=3 "\$@"
}

apt_retry update
apt_retry install -y --no-install-recommends \\
  xfce4 tigervnc-standalone-server dbus-x11 xfce4-terminal x11-utils \\
  xfonts-base fonts-noto-cjk xdotool imagemagick ca-certificates curl

install -d -m 0755 /etc/apt/keyrings
key=\$(mktemp)
curl -fsSL https://packages.mozilla.org/apt/repo-signing-key.gpg -o "\$key"
install -m 0644 "\$key" /etc/apt/keyrings/packages.mozilla.org.asc
rm -f "\$key"
echo 'deb [signed-by=/etc/apt/keyrings/packages.mozilla.org.asc] https://packages.mozilla.org/apt mozilla main' > /etc/apt/sources.list.d/mozilla.list
# Unattended upgrades ignore the origin pin, so Ubuntu's snap package is never a candidate.
printf 'Package: *\nPin: origin packages.mozilla.org\nPin-Priority: 1000\n\nPackage: firefox*\nPin: release o=Ubuntu\nPin-Priority: -1\n' > /etc/apt/preferences.d/mozilla
apt_retry update
apt_retry install -y --no-install-recommends firefox

install -d -m 0755 /etc/firefox/policies
cat > /etc/firefox/policies/policies.json <<'POLICIES'
{"policies":{"SkipTermsOfUse":true,"DisableTelemetry":true,"DontCheckDefaultBrowser":true,"OverrideFirstRunPage":"","OverridePostUpdatePage":"","UserMessaging":{"SkipOnboarding":true,"MoreFromMozilla":false,"FeatureRecommendations":false,"Locked":false}}}
POLICIES

install -d -m 0755 /etc/xdg/xfce4
cat > /etc/xdg/xfce4/helpers.rc <<'HELPERS'
WebBrowser=firefox
HELPERS

install -d -m 0755 /usr/local/libexec
cat > /usr/local/libexec/toolplane-desktop <<'DESKTOP'
#!/bin/bash
set -eu
export DISPLAY=:1
/usr/bin/Xtigervnc :1 -localhost yes -rfbport 5901 -SecurityTypes None -geometry 1600x900 -depth 24 -nolisten tcp &
vnc=\$!
trap 'kill "\$vnc" 2>/dev/null || true' EXIT
for ((i=0; i<100; i++)); do
  kill -0 "\$vnc"
  xdpyinfo -display :1 >/dev/null 2>&1 && break
  sleep 0.1
done
xdpyinfo -display :1 >/dev/null
dbus-run-session -- startxfce4
DESKTOP
chmod 0755 /usr/local/libexec/toolplane-desktop

cat > /etc/systemd/system/toolplane-desktop.service <<'UNIT'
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

systemctl daemon-reload
systemctl enable toolplane-desktop.service

for bin in Xtigervnc startxfce4 xdotool import; do
  command -v "\$bin" >/dev/null
done
test -x /usr/lib/firefox/firefox
systemctl is-enabled --quiet toolplane-desktop.service

if [[ "\$KEEP_APT_MIRROR" -eq 0 && -f /run/ubuntu.sources.orig ]]; then
  mv /run/ubuntu.sources.orig /etc/apt/sources.list.d/ubuntu.sources
fi

apt-get autoremove -y
apt-get clean
rm -rf /var/lib/apt/lists/* /tmp/* /var/tmp/* /etc/ssh/ssh_host_* /run/build-desktop.sh
cloud-init clean --logs --seed
rm -rf /var/lib/cloud/instances /var/lib/cloud/instance /var/lib/cloud/data /var/lib/cloud/sem /var/log/cloud-init*.log
truncate -s 0 /etc/machine-id
if [[ -d /var/lib/dbus ]]; then
  ln -sf /etc/machine-id /var/lib/dbus/machine-id
fi
sync
fstrim -av || true
sync
printf '\nTOOLPLANE_VM_DESKTOP_BUILD_OK\n' > /dev/ttyS1
systemctl poweroff
sleep 60
EOF

SCRIPT_B64="$(base64 -w0 "$WORKDIR/guest-build.sh")"
cat > "$WORKDIR/user-data" <<EOF
#cloud-config
write_files:
  - path: /run/build-desktop.sh
    permissions: "0700"
    encoding: b64
    content: $SCRIPT_B64
runcmd:
  - ["/bin/bash", "/run/build-desktop.sh"]
EOF
cat > "$WORKDIR/meta-data" <<EOF
{"instance-id":"build-desktop-$(date +%s)","local-hostname":"toolplane-desktop-build"}
EOF
cloud-localds "$WORKDIR/seed.iso" "$WORKDIR/user-data" "$WORKDIR/meta-data"

echo "Booting temporary KVM builder to install desktop environment..."
timeout 1800 qemu-system-x86_64 \
  -enable-kvm -cpu host -smp 4 -m 4096 \
  -display none \
  -serial "file:$WORKDIR/console.log" \
  -serial "file:$WORKDIR/build.log" \
  -monitor none -no-reboot \
  -drive "file=$WORKDIR/work.qcow2,if=virtio,format=qcow2,discard=unmap" \
  -drive "file=$WORKDIR/seed.iso,media=cdrom,readonly=on" \
  -nic user,model=virtio-net-pci

if ! grep -q "TOOLPLANE_VM_DESKTOP_BUILD_OK" "$WORKDIR/build.log" 2>/dev/null; then
  echo "Desktop image build failed inside guest. Last 80 lines of build log:" >&2
  tail -n 80 "$WORKDIR/build.log" >&2 || true
  echo "Last 40 lines of console log:" >&2
  tail -n 40 "$WORKDIR/console.log" >&2 || true
  exit 1
fi

echo "Compressing and verifying qcow2 image..."
qemu-img convert -f qcow2 -O qcow2 -c "$WORKDIR/work.qcow2" "$WORKDIR/desktop.qcow2"
qemu-img check "$WORKDIR/desktop.qcow2"

FINAL_BYTES="$(wc -c < "$WORKDIR/desktop.qcow2" | tr -d ' ')"
FINAL_SHA="$(sha256sum "$WORKDIR/desktop.qcow2" | awk '{print $1}')"

if [[ -n "$OUTPUT_PATH" ]]; then
  mkdir -p "$(dirname "$OUTPUT_PATH")"
  TMP_OUT="${OUTPUT_PATH}.tmp.$$"
  cp "$WORKDIR/desktop.qcow2" "$TMP_OUT"
  mv "$TMP_OUT" "$OUTPUT_PATH"
  echo "Wrote desktop base image to $OUTPUT_PATH"
fi

if [[ "$INSTALL_POOL" -eq 1 ]]; then
  if ! pool_exists; then
    v pool-define-as "$POOL" dir --target "$POOL_PATH" >/dev/null
  fi
  if ! pool_active; then
    v pool-build "$POOL" >/dev/null || true
    v pool-start "$POOL" >/dev/null
  fi
  v pool-autostart "$POOL" >/dev/null

  EXISTING_VOLS="$(pool_volumes)"
  if grep -qxF "$TARGET_MARKER" <<<"$EXISTING_VOLS"; then
    v vol-delete "$TARGET_MARKER" --pool "$POOL" >/dev/null
  fi
  if grep -qxF "$TARGET_VOL" <<<"$EXISTING_VOLS"; then
    v vol-delete "$TARGET_VOL" --pool "$POOL" >/dev/null
  fi

  echo "Uploading $TARGET_VOL ($FINAL_BYTES bytes) to libvirt pool $POOL..."
  v vol-create-as "$POOL" "$TARGET_VOL" "$FINAL_BYTES" --format qcow2 >/dev/null
  v vol-upload "$TARGET_VOL" "$WORKDIR/desktop.qcow2" --pool "$POOL"
  v pool-refresh "$POOL" >/dev/null
  v vol-create-as "$POOL" "$TARGET_MARKER" 1 --format raw >/dev/null
  echo "Installed $TARGET_VOL into pool $POOL."
fi

echo "Done: image=$TARGET_IMAGE bytes=$FINAL_BYTES sha256=$FINAL_SHA"
