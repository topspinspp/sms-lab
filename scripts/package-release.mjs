import { execFileSync, execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const version = String(rootPkg.version || '1.0.0');
const releaseName = `sms-lab-v${version}`;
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
  for (const required of ['shared/dist/index.js', 'backend/dist/index.js', 'frontend/dist/index.html']) {
    if (!fs.existsSync(path.join(rootDir, required))) {
      throw new Error(`Missing build artifact "${required}". Run "npm run build" first.`);
    }
  }

  console.log(`[Package] Staging release ${releaseName}...`);
  fs.rmSync(stageDir, { recursive: true, force: true });
  ensureDir(stageDir);

  // 1. Copy compiled workspaces (excluding compiled test files from backend/dist)
  ensureDir(path.join(stageDir, 'shared'));
  fs.copyFileSync(path.join(rootDir, 'shared/package.json'), path.join(stageDir, 'shared/package.json'));
  copyTreeFiltered(path.join(rootDir, 'shared/dist'), path.join(stageDir, 'shared/dist'));

  ensureDir(path.join(stageDir, 'backend'));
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
    copyTreeFiltered(path.join(rootDir, 'docs'), path.join(stageDir, 'docs'));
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

  const startShPath = path.join(stageDir, 'start.sh');
  fs.writeFileSync(
    startShPath,
    [
      '#!/usr/bin/env sh',
      'set -eu',
      'DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
      'cd "$DIR"',
      'if ! command -v node >/dev/null 2>&1; then',
      '  echo "[ERROR] Node.js 22.13+ / 24+ is required (on RHEL 7 glibc 2.17, use Docker/Podman or Node 22 glibc-217 build)." >&2',
      '  exit 1',
      'fi',
      'if ! node -e "const [maj, min] = process.versions.node.split(\'.\').map(Number); if (maj < 22 || (maj === 22 && min < 13)) process.exit(1);" 2>/dev/null; then',
      '  echo "[ERROR] Node.js >= 22.13 is required for built-in node:sqlite and worker_threads." >&2',
      '  echo "        If running on RHEL 7 (glibc 2.17), please run via Docker/Podman container or Node 22 glibc-217 unofficial build." >&2',
      '  exit 1',
      'fi',
      'ulimit -n 65535 2>/dev/null || true',
      'mkdir -p "$DIR/backend/data"',
      'export PORT="${PORT:-3100}"',
      'export SMS_LAB_STUB_WORKERS="${SMS_LAB_STUB_WORKERS:-1}"',
      'export SMS_LAB_DB_PATH="${SMS_LAB_DB_PATH:-$DIR/backend/data/sms-lab.db}"',
      'echo "[SMS-Lab] Starting server on http://127.0.0.1:${PORT} (stubWorkers=${SMS_LAB_STUB_WORKERS})"',
      'exec node backend/dist/index.js "$@"',
      '',
    ].join('\n'),
    'utf8'
  );
  const startPerfShPath = path.join(stageDir, 'start-high-perf.sh');
  fs.writeFileSync(
    startPerfShPath,
    [
      '#!/usr/bin/env sh',
      'set -eu',
      'DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
      'export SMS_LAB_STUB_WORKERS="${SMS_LAB_STUB_WORKERS:-1}"',
      'exec "$DIR/start.sh" "$@"',
      '',
    ].join('\n'),
    'utf8'
  );
  try {
    fs.chmodSync(startShPath, 0o755);
    fs.chmodSync(startPerfShPath, 0o755);
  } catch {
    // Ignore chmod errors on non-POSIX filesystems
  }

  // 6. Write release manifest
  const buildInfo = {
    name: rootPkg.name,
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
