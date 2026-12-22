#!/bin/bash
# One-job GitHub runner for Codeup macOS releases, isolated in its own account.
#   sudo bash codeup-mac-runner.sh setup    once per Mac
# setup installs this script too:
#   /opt/codeup-runner/codeup-mac-runner.sh start         once per release, as the user who ran setup
#   sudo /opt/codeup-runner/codeup-mac-runner.sh remove   undo setup
# See docs/operations/codeup-fork.md.
set -euo pipefail

REPO=U4F5Va6c/t3code
RUNNER_LABEL=codeup-mac
RUNNER_VERSION=2.339.1
RUNNER_SHA=7858ee3f0b31047857e4d2a5ab1858ac57dc585152033cc3c806434376826962
RUST_VERSION=1.99.1
RUST_SHA=30976378b6aaefd1861ba475905c6ba22a44c981418ce52285006af26337f98c

ACCOUNT=codeup-build
ACCOUNT_ID=550
ACCOUNT_HOME=/var/codeup-build
TOOLS=/opt/codeup-runner
SERVICE=io.github.u4f5va6c.t3code.codeup-runner
PLIST=/Library/LaunchDaemons/$SERVICE.plist
SUDOERS=/etc/sudoers.d/codeup-runner

fail() {
  echo "error: $*" >&2
  exit 1
}

require_root() {
  [ "$(id -u)" = 0 ] || fail "run this with sudo"
}

fetch() {
  curl -fL --retry 3 --progress-bar -o "$3" "$1"
  echo "$2  $3" | shasum -a 256 -c - >/dev/null || fail "checksum mismatch: $1"
}

create_account() {
  if ! dscl . -read "/Groups/$ACCOUNT" >/dev/null 2>&1; then
    [ -z "$(dscl . -search /Groups PrimaryGroupID $ACCOUNT_ID)" ] || fail "group id $ACCOUNT_ID is taken"
    dscl . -create "/Groups/$ACCOUNT"
    dscl . -create "/Groups/$ACCOUNT" PrimaryGroupID $ACCOUNT_ID
  fi
  if ! dscl . -read "/Users/$ACCOUNT" >/dev/null 2>&1; then
    [ -z "$(dscl . -search /Users UniqueID $ACCOUNT_ID)" ] || fail "user id $ACCOUNT_ID is taken"
    dscl . -create "/Users/$ACCOUNT"
    dscl . -create "/Users/$ACCOUNT" UniqueID $ACCOUNT_ID
    # Never staff: macOS home folders are readable by that group.
    dscl . -create "/Users/$ACCOUNT" PrimaryGroupID $ACCOUNT_ID
    dscl . -create "/Users/$ACCOUNT" NFSHomeDirectory $ACCOUNT_HOME
    dscl . -create "/Users/$ACCOUNT" UserShell /usr/bin/false
    dscl . -create "/Users/$ACCOUNT" Password '*'
    dscl . -create "/Users/$ACCOUNT" IsHidden 1
  fi
  install -d -o $ACCOUNT -g $ACCOUNT -m 700 $ACCOUNT_HOME
}

setup() {
  require_root
  local owner=${SUDO_USER:-}
  [[ $owner =~ ^[a-z_][a-z0-9_-]*$ && $owner != root ]] || fail "run this with sudo from your own account"
  [ "$(uname -m)" = arm64 ] || fail "an Apple silicon Mac is required"
  /usr/bin/xcrun --find swiftc >/dev/null || fail "install the Xcode command line tools first"

  create_account
  local owner_home
  owner_home=$(dscl . -read "/Users/$owner" NFSHomeDirectory | awk '{print $2}')
  if sudo -u $ACCOUNT /bin/ls "$owner_home" >/dev/null 2>&1; then
    fail "$ACCOUNT can read $owner_home; remove access for other users first"
  fi

  install -d -o root -g wheel -m 755 $TOOLS
  install -d -o root -g $ACCOUNT -m 750 $TOOLS/job-config
  [ "$0" -ef $TOOLS/codeup-mac-runner.sh ] || install -o root -g wheel -m 755 "$0" $TOOLS/codeup-mac-runner.sh
  local tmp
  tmp=$(mktemp -d)
  trap "rm -rf '$tmp'" EXIT
  fetch "https://github.com/actions/runner/releases/download/v$RUNNER_VERSION/actions-runner-osx-arm64-$RUNNER_VERSION.tar.gz" $RUNNER_SHA "$tmp/runner.tar.gz"
  install -o root -g wheel -m 644 "$tmp/runner.tar.gz" $TOOLS/runner.tar.gz
  if [ "$($TOOLS/rust/bin/rustc --version 2>/dev/null | awk '{print $2}')" != $RUST_VERSION ]; then
    fetch "https://static.rust-lang.org/dist/rust-$RUST_VERSION-aarch64-apple-darwin.tar.xz" $RUST_SHA "$tmp/rust.tar.xz"
    tar -xJf "$tmp/rust.tar.xz" -C "$tmp"
    "$tmp/rust-$RUST_VERSION-aarch64-apple-darwin/install.sh" --prefix=$TOOLS/rust \
      --components=rustc,cargo,rust-std-aarch64-apple-darwin
  fi

  # Runs as the build account. Each job gets a new home, so nothing carries over.
  cat >"$tmp/job" <<JOB
#!/bin/bash
set -uo pipefail
job=$ACCOUNT_HOME/job
rm -rf "\$job"
mkdir -p "\$job/runner" "\$job/tmp"
cd "\$job/runner" && tar -xzf $TOOLS/runner.tar.gz || exit 1
export HOME="\$job" TMPDIR="\$job/tmp"
export ACTIONS_RUNNER_INPUT_JITCONFIG="\$(cat $TOOLS/job-config/jitconfig)"
# The alarm takes a runner that never got a job offline again.
/usr/bin/perl -e 'alarm 5400; exec @ARGV' /usr/bin/caffeinate -i ./run.sh
cd / && rm -rf "\$job"
JOB

  # The only command the owner may run as root without a password. It takes no arguments.
  cat >"$tmp/start" <<START
#!/bin/bash
set -euo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
IFS= read -r config
[[ \$config =~ ^[A-Za-z0-9+/=]+\$ && \${#config} -lt 20000 ]] || { echo "error: invalid runner configuration" >&2; exit 1; }
state=\$(launchctl print system/$SERVICE)
if [[ \$state == *'state = running'* ]]; then
  echo "error: a release runner is already active" >&2
  exit 1
fi
pkill -9 -U $ACCOUNT || true
umask 077
printf '%s' "\$config" >$TOOLS/job-config/jitconfig
chown root:$ACCOUNT $TOOLS/job-config/jitconfig
chmod 640 $TOOLS/job-config/jitconfig
launchctl kickstart system/$SERVICE
START
  install -o root -g wheel -m 755 "$tmp/job" "$tmp/start" $TOOLS/

  cat >"$tmp/plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$SERVICE</string>
  <key>UserName</key><string>$ACCOUNT</string>
  <key>GroupName</key><string>$ACCOUNT</string>
  <key>ProgramArguments</key><array><string>$TOOLS/job</string></array>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>$TOOLS/rust/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>LANG</key><string>en_US.UTF-8</string>
  </dict>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>/var/log/codeup-runner.log</string>
  <key>StandardErrorPath</key><string>/var/log/codeup-runner.log</string>
</dict></plist>
PLIST
  plutil -lint "$tmp/plist" >/dev/null
  install -o $ACCOUNT -g wheel -m 644 /dev/null /var/log/codeup-runner.log
  launchctl bootout system/$SERVICE 2>/dev/null || true
  install -o root -g wheel -m 644 "$tmp/plist" $PLIST
  launchctl bootstrap system $PLIST

  echo "$owner ALL=(root) NOPASSWD: $TOOLS/start \"\"" >"$tmp/sudoers"
  visudo -cf "$tmp/sudoers" >/dev/null
  install -o root -g wheel -m 440 "$tmp/sudoers" $SUDOERS
  echo "Ready. $ACCOUNT groups: $(id -Gn $ACCOUNT)"
}

start() {
  [ "$(id -u)" != 0 ] || fail "run start without sudo"
  local name state
  name=codeup-mac-$(date +%Y%m%d%H%M%S)
  gh api -X POST "repos/$REPO/actions/runners/generate-jitconfig" \
    -f "name=$name" -F runner_group_id=1 \
    -f "labels[]=$RUNNER_LABEL" -f work_folder=_work --jq .encoded_jit_config |
    sudo -n $TOOLS/start
  for _ in $(seq 30); do
    state=$(gh api "repos/$REPO/actions/runners" --jq ".runners[] | select(.name == \"$name\") | .status")
    if [ "$state" = online ]; then
      echo "$name is online for one job."
      return
    fi
    sleep 2
  done
  fail "$name did not come online; see /var/log/codeup-runner.log"
}

remove() {
  require_root
  launchctl bootout system/$SERVICE 2>/dev/null || true
  rm -f $PLIST $SUDOERS /var/log/codeup-runner.log
  rm -rf $TOOLS $ACCOUNT_HOME
  dscl . -delete "/Users/$ACCOUNT" 2>/dev/null || true
  dscl . -delete "/Groups/$ACCOUNT" 2>/dev/null || true
  echo "Removed."
}

case "${1:-}" in
  setup | start | remove) "$1" ;;
  *) fail "usage: codeup-mac-runner.sh setup|start|remove" ;;
esac
