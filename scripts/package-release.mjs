import { execFileSync, execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const version = String(rootPkg.version || '1.0.0');
const releaseName = `sms-lab-ant-edition-v${version}`;
const releaseDir = path.join(rootDir, 'release');
const stageDir = path.join(releaseDir, releaseName);

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function copyTreeFiltered(srcDir, destDir, shouldExclude) {
  ensureDir(destDir);
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (shouldExclude && shouldExclude(srcPath, entry.name)) continue;
    if (entry.isDirectory()) {
      copyTreeFiltered(srcPath, destPath, shouldExclude);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      const real = fs.realpathSync(srcPath);
      fs.copyFileSync(real, destPath);
    }
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function main() {
  if (!/^\d+\.\d+\.\d+$/.test(version) || path.dirname(stageDir) !== releaseDir) {
    throw new Error('Expected a numeric release version');
  }
  for (const name of ['backend', 'frontend', 'shared']) {
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, name, 'package.json'), 'utf8'));
    if (pkg.version !== version) throw new Error('Version mismatch: ' + name);
  }
  for (const required of ['shared/dist/index.js', 'backend/dist/index.js', 'frontend/dist/index.html']) {
    if (!fs.existsSync(path.join(rootDir, required))) {
      throw new Error(`Missing build artifact "${required}". Run "npm run build" first.`);
    }
  }

  console.log(`[Package] Staging release ${releaseName}...`);
  fs.rmSync(stageDir, { recursive: true, force: true });
  ensureDir(stageDir);
  ensureDir(path.join(stageDir, 'scripts'));
  fs.copyFileSync(path.join(rootDir,'scripts/report-resources.mjs'),path.join(stageDir,'scripts/report-resources.mjs'));

  // 1. Copy compiled workspaces (excluding compiled test files from backend/dist)
  ensureDir(path.join(stageDir, 'shared'));
  fs.copyFileSync(path.join(rootDir, 'shared/package.json'), path.join(stageDir, 'shared/package.json'));
  copyTreeFiltered(path.join(rootDir, 'shared/dist'), path.join(stageDir, 'shared/dist'));

  ensureDir(path.join(stageDir, 'backend'));
  copyTreeFiltered(path.join(rootDir, 'backend/assets'), path.join(stageDir, 'backend/assets'));
  fs.copyFileSync(path.join(rootDir, 'backend/package.json'), path.join(stageDir, 'backend/package.json'));
  copyTreeFiltered(
    path.join(rootDir, 'backend/dist'),
    path.join(stageDir, 'backend/dist'),
    (_src, name) => name === '__tests__'
  );

  ensureDir(path.join(stageDir, 'frontend'));
  copyTreeFiltered(path.join(rootDir, 'frontend/dist'), path.join(stageDir, 'frontend/dist'));

  // 2. Clean runtime package.json (no devDependencies or build scripts needed)
  fs.writeFileSync(
    path.join(stageDir, 'package.json'),
    JSON.stringify(
      {
        name: rootPkg.name,
        version,
        private: true,
        description: rootPkg.description,
        scripts: {
          start: 'node backend/dist/index.js',
          'start:stub': 'node backend/dist/index.js --stub-only --stub-workers',
          'bench:stub': 'node backend/dist/scripts/bench-stub.js',
        },
      },
      null,
      2
    ) + '\n',
    'utf8'
  );

  // 3. Copy ONLY production runtime dependencies from npm ls --omit=dev
  // Strip parent npm_* / NODE_ENV vars so running via `npm run release` doesn't leak dev deps
  const cleanEnv = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([k]) => !k.toLowerCase().startsWith('npm_') && k.toUpperCase() !== 'NODE_ENV'
      )
    ),
    NODE_ENV: 'production',
  };
  const lsOut = execSync(
    'npm ls --omit=dev --all --parseable --workspace=@sms-lab/backend',
    { cwd: rootDir, encoding: 'utf8', env: cleanEnv }
  );
  const depPaths = lsOut
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (const absPath of depPaths) {
    const rel = path.relative(rootDir, absPath);
    const norm = rel.split(path.sep).join('/');
    if (!norm.startsWith('node_modules/')) continue;
    if (norm === 'node_modules/@sms-lab/backend') continue;
    if (norm === 'node_modules/@sms-lab/shared') {
      const sharedTarget = path.join(stageDir, 'node_modules/@sms-lab/shared');
      ensureDir(sharedTarget);
      fs.copyFileSync(path.join(rootDir, 'shared/package.json'), path.join(sharedTarget, 'package.json'));
      copyTreeFiltered(path.join(rootDir, 'shared/dist'), path.join(sharedTarget, 'dist'));
      continue;
    }
    const dest = path.join(stageDir, rel);
    copyTreeFiltered(absPath, dest, (src, name) => {
      if (src !== absPath && name === 'node_modules') return true;
      return false;
    });
  }

  // 4. Copy docs and release notes
  for (const docFile of ['README.md', 'CHANGELOG.md', 'RELEASE_NOTES.md']) {
    const src = path.join(rootDir, docFile);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(stageDir, docFile));
    }
  }
  if (fs.existsSync(path.join(rootDir, 'docs'))) {
    // Keep historical manuals in Git, but ship only this release's edition.
    copyTreeFiltered(path.join(rootDir, 'docs'), path.join(stageDir, 'docs'),
      (_, name) => name.startsWith('SMS-Lab-v') && !name.startsWith('SMS-Lab-v' + version + '-'));
  }

  // 5. Cross-platform launcher scripts (forward CLI flags like --stub-only --stub-workers)
  fs.writeFileSync(
    path.join(stageDir, 'start.bat'),
    [
      '@echo off',
      'setlocal',
      'cd /d "%~dp0"',
      'where node >nul 2>nul',
      'if errorlevel 1 (',
      '  echo [ERROR] Node.js 22.13+ / 24+ is required.',
      '  exit /b 1',
      ')',
      'if "%PORT%"=="" set PORT=3100',
      'if "%SMS_LAB_DB_PATH%"=="" set SMS_LAB_DB_PATH=%~dp0backend\\data\\sms-lab.db',
      'echo [SMS-Lab] Starting server on http://127.0.0.1:%PORT%',
      'node backend/dist/index.js %*',
      '',
    ].join('\r\n'),
    'utf8'
  );

  fs.writeFileSync(
    path.join(stageDir, 'start.ps1'),
    [
      '$ErrorActionPreference = "Stop"',
      '$Root = Split-Path -Parent $MyInvocation.MyCommand.Path',
      'Set-Location $Root',
      'if (-not $env:PORT) { $env:PORT = "3100" }',
      'if (-not $env:SMS_LAB_DB_PATH) { $env:SMS_LAB_DB_PATH = Join-Path $Root "backend\\data\\sms-lab.db" }',
      'Write-Host "[SMS-Lab] Starting server on http://127.0.0.1:$($env:PORT)" -ForegroundColor Cyan',
      'node backend/dist/index.js @args',
      '',
    ].join('\r\n'),
    'utf8'
  );

  const writeExecSh = (filename, lines) => {
    const filePath = path.join(stageDir, filename);
    fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
    try {
      fs.chmodSync(filePath, 0o755);
    } catch {
      // Ignore chmod errors on non-POSIX filesystems
    }
    return filePath;
  };

  writeExecSh('start.sh', [
    '#!/usr/bin/env sh',
    'set -eu',
    'DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
    'cd "$DIR"',
    '',
    'MODE="auto"',
    'COUNT=$#',
    'I=0',
    'while [ "$I" -lt "$COUNT" ]; do',
    '  ARG="$1"',
    '  shift',
    '  I=$((I + 1))',
    '  case "$ARG" in',
    '    -f|--foreground)',
    '      MODE="foreground"',
    '      ;;',
    '    -d|--daemon)',
    '      MODE="daemon"',
    '      ;;',
    '    -h|--help)',
    '      cat <<EOF',
    'Usage: ./start.sh [options] [-- <node args>]',
    '',
    'Options:',
    '  -d, --daemon       Start detached in the background (default in SSH/interactive shells)',
    '  -f, --foreground   Run in the foreground with exec (default under systemd/Docker)',
    '  -h, --help         Show this help message',
    '',
    'Passed through to SMS-Lab:',
    '  --stub-only        Run carrier stub mode only',
    '  --no-stub-workers  Disable per-stub worker_threads isolation',
    '',
    'Environment variables:',
    '  PORT (default: 3100), SMS_LAB_DB_PATH, SMS_LAB_STUB_WORKERS (default: 1),',
    '  SMS_LAB_PID_FILE (default: ./run/sms-lab.pid),',
    '  SMS_LAB_LOG_FILE (default: ./logs/sms-lab.log),',
    '  SMS_LAB_FOREGROUND=1 (force foreground mode)',
    'EOF',
    '      exit 0',
    '      ;;',
    '    *)',
    '      set -- "$@" "$ARG"',
    '      ;;',
    '  esac',
    'done',
    '',
    'if ! command -v node >/dev/null 2>&1; then',
    '  echo "[ERROR] Node.js 22.13+ / 24+ is required (on RHEL 7 glibc 2.17, use Docker/Podman or Node 22 glibc-217 build)." >&2',
    '  exit 1',
    'fi',
    'if ! node -e "const [maj, min] = process.versions.node.split(\'.\').map(Number); if (maj < 22 || (maj === 22 && min < 13)) process.exit(1);" 2>/dev/null; then',
    '  echo "[ERROR] Node.js >= 22.13 is required for built-in node:sqlite and worker_threads." >&2',
    '  echo "        If running on RHEL 7 (glibc 2.17), please run via Docker/Podman container or Node 22 glibc-217 unofficial build." >&2',
    '  exit 1',
    'fi',
    '',
    'ulimit -n 65535 2>/dev/null || true',
    'mkdir -p "$DIR/backend/data"',
    'export PORT="${PORT:-3100}"',
    'export SMS_LAB_STUB_WORKERS="${SMS_LAB_STUB_WORKERS:-1}"',
    'export SMS_LAB_DB_PATH="${SMS_LAB_DB_PATH:-$DIR/backend/data/sms-lab.db}"',
    'PID_FILE="${SMS_LAB_PID_FILE:-$DIR/run/sms-lab.pid}"',
    'LOG_FILE="${SMS_LAB_LOG_FILE:-$DIR/logs/sms-lab.log}"',
    'START_TIMEOUT="${SMS_LAB_START_TIMEOUT:-15}"',
    '',
    'if [ "$MODE" = "auto" ]; then',
    '  case "${SMS_LAB_FOREGROUND:-}" in',
    '    1|true|TRUE|yes|YES) MODE="foreground" ;;',
    '    *)',
    '      if [ -n "${INVOCATION_ID:-}" ] || [ -f /.dockerenv ] || [ -f /run/.containerenv ]; then',
    '        MODE="foreground"',
    '      else',
    '        MODE="daemon"',
    '      fi',
    '      ;;',
    '  esac',
    'fi',
    '',
    'if [ "$MODE" = "foreground" ]; then',
    '  echo "[SMS-Lab] Starting server in foreground on http://127.0.0.1:${PORT} (stubWorkers=${SMS_LAB_STUB_WORKERS})"',
    '  exec node "$DIR/backend/dist/index.js" "$@"',
    'fi',
    '',
    'mkdir -p "$(dirname -- "$PID_FILE")" "$(dirname -- "$LOG_FILE")"',
    '',
    'if [ -f "$PID_FILE" ]; then',
    '  OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"',
    '  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then',
    '    echo "[SMS-Lab] Server is already running (PID=${OLD_PID}, port=${PORT})."',
    '    echo "          Run ./status.sh to inspect, ./stop.sh to stop, or ./restart.sh to restart."',
    '    exit 0',
    '  fi',
    '  rm -f "$PID_FILE"',
    'fi',
    '',
    'export SMS_LAB_DAEMON=1',
    'PORT_FILE="$(dirname -- "$PID_FILE")/sms-lab.port"',
    'SPAWN_SCRIPT=\'const fs=require("node:fs");const {spawn}=require("node:child_process");const [logFile,pidFile,entry,...args]=process.argv.slice(1);const fd=fs.openSync(logFile,"a");const child=spawn(process.execPath,[entry,...args],{cwd:process.cwd(),detached:true,stdio:["ignore",fd,fd],env:{...process.env,SMS_LAB_DAEMON:"1"}});fs.writeFileSync(pidFile,String(child.pid)+"\\n","utf8");child.unref();fs.closeSync(fd);process.stdout.write(String(child.pid));\'',
    'if command -v nohup >/dev/null 2>&1; then',
    '  NEW_PID="$(nohup node -e "$SPAWN_SCRIPT" -- "$LOG_FILE" "$PID_FILE" "$DIR/backend/dist/index.js" "$@" </dev/null 2>>"$LOG_FILE")"',
    'else',
    '  NEW_PID="$(node -e "$SPAWN_SCRIPT" -- "$LOG_FILE" "$PID_FILE" "$DIR/backend/dist/index.js" "$@" </dev/null 2>>"$LOG_FILE")"',
    'fi',
    'echo "$PORT" > "$PORT_FILE"',
    '',
    'if [ -z "$NEW_PID" ]; then',
    '  echo "[ERROR] Failed to launch SMS-Lab background process. Check $LOG_FILE." >&2',
    '  exit 1',
    'fi',
    '',
    'READY=0',
    'WAITED=0',
    'while [ "$WAITED" -lt "$START_TIMEOUT" ]; do',
    '  if ! kill -0 "$NEW_PID" 2>/dev/null; then',
    '    echo "[ERROR] SMS-Lab process (PID=${NEW_PID}) exited during startup." >&2',
    '    echo "        Recent logs (${LOG_FILE}):" >&2',
    '    tail -n 30 "$LOG_FILE" 2>/dev/null >&2 || true',
    '    rm -f "$PID_FILE"',
    '    exit 1',
    '  fi',
    '  if node -e "fetch(\'http://127.0.0.1:\' + process.env.PORT + \'/api/health\').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" 2>/dev/null; then',
    '    READY=1',
    '    break',
    '  fi',
    '  sleep 1',
    '  WAITED=$((WAITED + 1))',
    'done',
    '',
    'if [ "$READY" -eq 1 ]; then',
    '  echo "[SMS-Lab] Started in background (PID=${NEW_PID}, stubWorkers=${SMS_LAB_STUB_WORKERS})"',
    '  echo "          URL   : http://127.0.0.1:${PORT}"',
    '  echo "          Log   : ${LOG_FILE}"',
    '  echo "          PID   : ${PID_FILE}"',
    '  echo "          Manage: ./status.sh | ./stop.sh | ./restart.sh | tail -f \\"${LOG_FILE}\\""',
    '  echo "          Tip   : Closing SSH will NOT stop this service. On hosts with systemd KillUserProcesses=yes, run sudo ./install-service.sh."',
    'else',
    '  echo "[SMS-Lab] Background process started (PID=${NEW_PID}), still initializing after ${START_TIMEOUT}s."',
    '  echo "          Check logs: tail -f \\"${LOG_FILE}\\""',
    'fi',
    '',
  ]);

  writeExecSh('start-high-perf.sh', [
    '#!/usr/bin/env sh',
    'set -eu',
    'DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
    'export SMS_LAB_STUB_WORKERS="${SMS_LAB_STUB_WORKERS:-1}"',
    'exec "$DIR/start.sh" "$@"',
    '',
  ]);

  writeExecSh('stop.sh', [
    '#!/usr/bin/env sh',
    'set -eu',
    'DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
    'PID_FILE="${SMS_LAB_PID_FILE:-$DIR/run/sms-lab.pid}"',
    'STOP_TIMEOUT="${SMS_LAB_STOP_TIMEOUT:-20}"',
    'FORCE=0',
    'for ARG in "$@"; do',
    '  case "$ARG" in',
    '    -f|--force|-9) FORCE=1 ;;',
    '  esac',
    'done',
    '',
    'if [ ! -f "$PID_FILE" ]; then',
    '  echo "[SMS-Lab] Not running (PID file not found: ${PID_FILE})."',
    '  exit 0',
    'fi',
    '',
    'PID="$(cat "$PID_FILE" 2>/dev/null || true)"',
    'if [ -z "$PID" ] || ! kill -0 "$PID" 2>/dev/null; then',
    '  echo "[SMS-Lab] Process is not running (removing stale PID file ${PID_FILE})."',
    '  rm -f "$PID_FILE"',
    '  exit 0',
    'fi',
    '',
    'if [ -r "/proc/${PID}/cmdline" ]; then',
    '  CMDLINE="$(tr \'\\0\' \' \' < "/proc/${PID}/cmdline" 2>/dev/null || true)"',
    '  case "$CMDLINE" in',
    '    *backend/dist/index.js*|*sms-lab*) ;;',
    '    *)',
    '      echo "[ERROR] PID ${PID} does not look like an SMS-Lab process (${CMDLINE}). Refusing to kill." >&2',
    '      exit 1',
    '      ;;',
    '  esac',
    'fi',
    '',
    'echo "[SMS-Lab] Sending SIGTERM to PID ${PID} (graceful shutdown)..."',
    'kill -TERM "$PID" 2>/dev/null || true',
    '',
    'WAITED=0',
    'while [ "$WAITED" -lt "$STOP_TIMEOUT" ]; do',
    '  if ! kill -0 "$PID" 2>/dev/null; then',
    '    rm -f "$PID_FILE"',
    '    echo "[SMS-Lab] Stopped gracefully (PID=${PID})."',
    '    exit 0',
    '  fi',
    '  sleep 1',
    '  WAITED=$((WAITED + 1))',
    'done',
    '',
    'if [ "$FORCE" -eq 1 ]; then',
    '  echo "[WARN] Process ${PID} did not exit within ${STOP_TIMEOUT}s; sending SIGKILL..." >&2',
    '  kill -KILL "$PID" 2>/dev/null || true',
    '  rm -f "$PID_FILE"',
    '  exit 0',
    'fi',
    '',
    'echo "[ERROR] Process ${PID} did not exit within ${STOP_TIMEOUT}s. Re-run ./stop.sh --force if needed." >&2',
    'exit 1',
    '',
  ]);

  writeExecSh('restart.sh', [
    '#!/usr/bin/env sh',
    'set -eu',
    'DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
    '"$DIR/stop.sh"',
    'exec "$DIR/start.sh" "$@"',
    '',
  ]);

  writeExecSh('status.sh', [
    '#!/usr/bin/env sh',
    'set -eu',
    'DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
    'PID_FILE="${SMS_LAB_PID_FILE:-$DIR/run/sms-lab.pid}"',
    'PORT_FILE="$(dirname -- "$PID_FILE")/sms-lab.port"',
    'if [ -z "${PORT:-}" ] && [ -f "$PORT_FILE" ]; then',
    '  PORT="$(cat "$PORT_FILE" 2>/dev/null || true)"',
    'fi',
    'PORT="${PORT:-3100}"',
    'LOG_FILE="${SMS_LAB_LOG_FILE:-$DIR/logs/sms-lab.log}"',
    '',
    'if [ ! -f "$PID_FILE" ]; then',
    '  echo "[SMS-Lab] Status : STOPPED (no PID file at ${PID_FILE})"',
    '  exit 3',
    'fi',
    '',
    'PID="$(cat "$PID_FILE" 2>/dev/null || true)"',
    'if [ -z "$PID" ] || ! kill -0 "$PID" 2>/dev/null; then',
    '  echo "[SMS-Lab] Status : STOPPED (stale PID=${PID:-none})"',
    '  exit 3',
    'fi',
    '',
    'echo "[SMS-Lab] Status : RUNNING (PID=${PID})"',
    'echo "          URL    : http://127.0.0.1:${PORT}"',
    'echo "          Log    : ${LOG_FILE}"',
    'if command -v node >/dev/null 2>&1; then',
    '  HEALTH="$(PORT="$PORT" node -e "fetch(\'http://127.0.0.1:\' + process.env.PORT + \'/api/health\').then(async r => { const d = await r.json(); const up = Array.isArray(d.mockGateways) ? d.mockGateways.filter(g => g.running).length + \'/\' + d.mockGateways.length : \'-\'; console.log(\'          Health : ok=\' + d.ok + \' version=\' + d.version + \' mode=\' + d.mode + \' stubs=\' + up); }).catch(() => { console.log(\'          Health : unreachable on 127.0.0.1:\' + process.env.PORT); });" 2>/dev/null || true)"',
    '  [ -n "$HEALTH" ] && echo "$HEALTH"',
    'fi',
    'exit 0',
    '',
  ]);

  writeExecSh('install-service.sh', [
    '#!/usr/bin/env sh',
    'set -eu',
    'DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
    'SERVICE_NAME="${SERVICE_NAME:-sms-lab}"',
    'UNIT_PATH="/etc/systemd/system/${SERVICE_NAME}.service"',
    '',
    'if [ "$(id -u)" -ne 0 ]; then',
    '  echo "[ERROR] Please run with sudo or root: sudo ./install-service.sh" >&2',
    '  exit 1',
    'fi',
    'if ! command -v systemctl >/dev/null 2>&1; then',
    '  echo "[ERROR] systemctl not found. Use ./start.sh (background daemon) or Docker instead." >&2',
    '  exit 1',
    'fi',
    '',
    'if [ "${1:-}" = "--uninstall" ] || [ "${1:-}" = "uninstall" ]; then',
    '  systemctl stop "${SERVICE_NAME}" 2>/dev/null || true',
    '  systemctl disable "${SERVICE_NAME}" 2>/dev/null || true',
    '  rm -f "$UNIT_PATH"',
    '  systemctl daemon-reload',
    '  echo "[SMS-Lab] Removed systemd service ${SERVICE_NAME}."',
    '  exit 0',
    'fi',
    '',
    'NODE_BIN="$(command -v node 2>/dev/null || true)"',
    'if [ -z "$NODE_BIN" ]; then',
    '  echo "[ERROR] node not found in PATH. Pass PATH with Node.js >= 22.13, e.g. sudo env \"PATH=$PATH\" ./install-service.sh" >&2',
    '  exit 1',
    'fi',
    'NODE_DIR="$(dirname -- "$NODE_BIN")"',
    'RUN_USER="${RUN_USER:-${SUDO_USER:-root}}"',
    'RUN_GROUP="${RUN_GROUP:-$(id -gn "$RUN_USER" 2>/dev/null || echo "$RUN_USER")}"',
    'PORT="${PORT:-3100}"',
    'SMS_LAB_STUB_WORKERS="${SMS_LAB_STUB_WORKERS:-1}"',
    'SMS_LAB_DB_PATH="${SMS_LAB_DB_PATH:-$DIR/backend/data/sms-lab.db}"',
    '',
    'EXTRA_ARGS=""',
    'for ARG in "$@"; do',
    '  EXTRA_ARGS="${EXTRA_ARGS} ${ARG}"',
    'done',
    '',
    '# Stop any standalone daemon started from this directory before handing off to systemd',
    'if [ -f "$DIR/run/sms-lab.pid" ]; then',
    '  "$DIR/stop.sh" || true',
    'fi',
    '',
    'mkdir -p "$DIR/backend/data" "$DIR/logs" "$DIR/run"',
    'chown -R "${RUN_USER}:${RUN_GROUP}" "$DIR/backend/data" "$DIR/logs" "$DIR/run" 2>/dev/null || true',
    '',
    '{',
    '  cat <<EOF',
    '[Unit]',
    'Description=SMS-Lab Ant Edition - SMS Protocol Load Testing & Carrier Stub Platform',
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    'User=${RUN_USER}',
    'Group=${RUN_GROUP}',
    'WorkingDirectory=${DIR}',
    'Environment="NODE_ENV=production"',
    'Environment="PATH=${NODE_DIR}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"',
    'Environment="PORT=${PORT}"',
    'Environment="SMS_LAB_STUB_WORKERS=${SMS_LAB_STUB_WORKERS}"',
    'Environment="SMS_LAB_DB_PATH=${SMS_LAB_DB_PATH}"',
    'EOF',
    '  [ -n "${SMS_LAB_MODE:-}" ] && printf \'Environment="SMS_LAB_MODE=%s"\\n\' "$SMS_LAB_MODE"',
    '  [ -n "${SMS_LAB_AUTH_TOKEN:-}" ] && printf \'Environment="SMS_LAB_AUTH_TOKEN=%s"\\n\' "$SMS_LAB_AUTH_TOKEN"',
    '  [ -n "${SMS_LAB_MOCK_HOST:-}" ] && printf \'Environment="SMS_LAB_MOCK_HOST=%s"\\n\' "$SMS_LAB_MOCK_HOST"',
    '  cat <<EOF',
    'ExecStart=${DIR}/start.sh --foreground${EXTRA_ARGS}',
    'Restart=always',
    'RestartSec=3',
    'KillSignal=SIGTERM',
    'TimeoutStopSec=25',
    'LimitNOFILE=65535',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    'EOF',
    '} > "$UNIT_PATH"',
    'if [ -n "${SMS_LAB_AUTH_TOKEN:-}" ]; then',
    '  chmod 600 "$UNIT_PATH"',
    'else',
    '  chmod 644 "$UNIT_PATH"',
    'fi',
    '',
    'systemctl daemon-reload',
    'systemctl enable --now "${SERVICE_NAME}"',
    'echo "[SMS-Lab] Installed and started systemd service: ${SERVICE_NAME}"',
    'echo "          Unit  : ${UNIT_PATH}"',
    'echo "          Status: sudo systemctl status ${SERVICE_NAME}"',
    'echo "          Logs  : sudo journalctl -u ${SERVICE_NAME} -f"',
    'echo "          Remove: sudo ./install-service.sh --uninstall"',
    '',
  ]);

  // 6. Write release manifest
  const buildInfo = {
    name: rootPkg.name,
    edition: 'Ant Edition',
    version,
    builtAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    entrypoint: 'backend/dist/index.js',
  };
  fs.writeFileSync(
    path.join(stageDir, 'BUILD_INFO.json'),
    JSON.stringify(buildInfo, null, 2) + '\n',
    'utf8'
  );

  // 7. Create .tar.gz and .zip archives + SHA256SUMS.txt
  const tgzName = `${releaseName}.tar.gz`;
  const zipName = `${releaseName}.zip`;
  const tgzPath = path.join(releaseDir, tgzName);
  const zipPath = path.join(releaseDir, zipName);
  fs.rmSync(tgzPath, { force: true });
  fs.rmSync(zipPath, { force: true });

  execFileSync('tar', ['-czf', tgzName, '-C', releaseDir, releaseName], { cwd: releaseDir });
  if (process.platform === 'win32') {
    execFileSync('tar', ['-a', '-cf', zipName, '-C', releaseDir, releaseName], { cwd: releaseDir });
  } else {
    try {
      execFileSync('zip', ['-rq', zipName, releaseName], { cwd: releaseDir });
    } catch {
      execFileSync(
        'python3',
        [
          '-c',
          'import os, sys, zipfile; root, out = sys.argv[1], sys.argv[2]; z = zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED); [z.write(os.path.join(dp, f)) for dp, _, fs in os.walk(root) for f in fs]; z.close()',
          releaseName,
          zipName,
        ],
        { cwd: releaseDir }
      );
    }
  }

  const tgzSum = sha256File(tgzPath);
  const zipSum = sha256File(zipPath);
  const sumsContent = `${tgzSum}  ${tgzName}\n${zipSum}  ${zipName}\n`;
  fs.writeFileSync(path.join(releaseDir, 'SHA256SUMS.txt'), sumsContent, 'utf8');

  const tgzMb = (fs.statSync(tgzPath).size / (1024 * 1024)).toFixed(2);
  const zipMb = (fs.statSync(zipPath).size / (1024 * 1024)).toFixed(2);
  console.log(`[Package] Created ${tgzName} (${tgzMb} MB) sha256=${tgzSum}`);
  console.log(`[Package] Created ${zipName} (${zipMb} MB) sha256=${zipSum}`);
  console.log(`[Package] Checksums saved to release/SHA256SUMS.txt`);
}

main();
