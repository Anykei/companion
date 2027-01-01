import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const desktop = join(root, 'desktop');
const requireDesktop = createRequire(join(desktop, 'package.json'));
const toolchain = process.env.RUSTUP_TOOLCHAIN || '1.94.1-x86_64-pc-windows-msvc';
const env = { ...process.env, RUSTUP_TOOLCHAIN: toolchain };
env.COMPANION_DATA_DIR ||= join(root, 'artifacts', 'debug', 'data');

let active;
let stopping = false;
let forced = false;

function run(command, args, { cwd = root, quiet = false, application = false } = {}) {
  const child = spawn(command, args, {
    cwd,
    env: application ? { ...env, COMPANION_DEBUG_STOP_ON_STDIN: '1' } : env,
    detached: true,
    windowsHide: true,
    stdio: [application ? 'pipe' : 'ignore', quiet ? 'ignore' : 'inherit', quiet ? 'ignore' : 'inherit'],
  });
  child.stdin?.on('error', () => {
    // The Rust process may already be closing when Ctrl+C arrives.
  });
  active = { child, application };
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolve(code ?? 1));
  }).finally(() => {
    if (active?.child === child) active = undefined;
  });
}

function killTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const kill = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
    windowsHide: true, stdio: 'ignore',
  });
  kill.on('error', (error) => console.error(`Could not stop the debug process tree: ${error.message}`));
}

function stop() {
  if (stopping) return;
  stopping = true;
  console.log('\nStopping Companion Lab...');
  if (!active) return;
  const { child, application } = active;
  if (!application) {
    killTree(child);
    return;
  }
  child.stdin.end();
  const timeout = setTimeout(() => {
    forced = true;
    console.error('The debug process did not stop in time. Closing its process tree.');
    killTree(child);
  }, 30_000);
  child.once('exit', () => clearTimeout(timeout));
}

const npm = (...args) => run('cmd.exe', ['/d', '/c', 'npm.cmd', ...args], { cwd: desktop });

async function prepare() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || major === 22 && minor < 18) throw new Error('Companion Lab needs Node.js 22.18 or newer.');
  const rust = await run('rustup.exe', ['run', toolchain, 'rustc', '--version'], { quiet: true }).catch(() => 1);
  if (stopping) return;
  if (rust) throw new Error(`Install Rust with rustup and run: rustup toolchain install "${toolchain}"`);
  console.log(`Debug profile: "${env.COMPANION_DATA_DIR}"`);
  const python = await run('uv.exe', ['sync', '--locked', '--python', '3.12', '--inexact']).catch((error) => {
    if (error.code === 'ENOENT') throw new Error('Install uv and add it to PATH.');
    throw error;
  });
  if (stopping) return;
  if (python) throw new Error('Python dependencies could not be installed.');
  const dependencyStatus = await run('cmd.exe', ['/d', '/c', 'npm.cmd', 'ls', '--depth=0', '--silent'], {
    cwd: desktop, quiet: true,
  });
  if (stopping) return;
  if (dependencyStatus) {
    const installed = await npm('ci', '--no-audit', '--no-fund');
    if (!stopping && installed) throw new Error('Install npm with Node.js or inspect the dependency installation output above.');
  }
  if (stopping) return;
  const assetStatus = await npm('run', 'assets:restore');
  if (!stopping && assetStatus) throw new Error('Atelier assets could not be restored.');
}

async function main() {
  if (process.platform !== 'win32') throw new Error('This debug launcher is for Windows.');
  await prepare();
  if (stopping) return 0;
  const { createServer } = await import(pathToFileURL(requireDesktop.resolve('vite')).href);
  const server = await createServer({ root: desktop, configLoader: 'native' });
  try {
    if (stopping) return 0;
    await server.listen();
    if (stopping) return 0;
    server.printUrls();
    console.log('Press Ctrl+C to stop the debug session.');
    const code = await run(process.execPath, [
      join(desktop, 'node_modules', '@tauri-apps', 'cli', 'tauri.js'),
      'dev', '--config', 'src-tauri/tauri.debug.conf.json',
      '--config', JSON.stringify({ build: { beforeDevCommand: null } }),
      '--', '--locked',
    ], { cwd: desktop, application: true });
    return forced ? 1 : code;
  } finally {
    await server.close();
  }
}

process.on('SIGINT', stop);
process.on('SIGBREAK', stop);
try {
  process.exitCode = await main();
} catch (error) {
  console.error(`Debug launch failed. ${error.message}`);
  process.exitCode = 1;
}
if (process.exitCode && !stopping && process.argv.includes('--keep-open-on-error')) {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await input.question('Press Enter to close this window.');
  } finally {
    input.close();
  }
}
