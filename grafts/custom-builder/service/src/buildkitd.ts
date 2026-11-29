import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildkitConfig, type RunningDaemon, type StartDaemon } from './daemon';

export interface BuildkitdOptions {
  runtimeDir: string;
  stateDir: string;
  readyTimeoutMs?: number;
}

export function socketAddr(runtimeDir: string): string {
  return `unix://${join(runtimeDir, 'buildkit', 'buildkitd.sock')}`;
}

export function buildctlBase(runtimeDir: string): string[] {
  return ['--addr', socketAddr(runtimeDir)];
}

function probe(runtimeDir: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn('buildctl', [...buildctlBase(runtimeDir), 'debug', 'workers'], {
      stdio: 'ignore'
    });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}

export function spawnBuildkitd(options: BuildkitdOptions): StartDaemon {
  return async (plainHttpHosts) => {
    await mkdir(join(options.runtimeDir, 'buildkit'), { recursive: true, mode: 0o700 });
    await mkdir(options.stateDir, { recursive: true });
    const configPath = join(options.runtimeDir, 'buildkitd.toml');
    await writeFile(configPath, buildkitConfig(plainHttpHosts));
    const child = spawn(
      'rootlesskit',
      [
        'buildkitd',
        '--config',
        configPath,
        '--oci-worker-no-process-sandbox',
        '--root',
        options.stateDir,
        '--addr',
        socketAddr(options.runtimeDir)
      ],
      {
        env: { ...process.env, XDG_RUNTIME_DIR: options.runtimeDir },
        stdio: ['ignore', 'ignore', 'pipe']
      }
    );
    let tail = '';
    child.stderr?.on('data', (chunk) => (tail = (tail + chunk).slice(-2000)));
    const listeners: (() => void)[] = [];
    let exited = false;
    const exit = new Promise<string>((resolve) =>
      child.on('close', (code) => {
        exited = true;
        listeners.forEach((listener) => listener());
        resolve(`buildkitd exited with code ${code}: ${tail.trim().slice(-400)}`);
      })
    );
    child.on('error', () => {});
    const running: RunningDaemon = {
      onExit: (listener) => {
        if (exited) listener();
        else listeners.push(listener);
      },
      stop: async () => {
        if (exited) return;
        child.kill('SIGTERM');
        await Promise.race([exit, new Promise((r) => setTimeout(r, 10_000))]);
        if (!exited) child.kill('SIGKILL');
      }
    };
    const deadline = Date.now() + (options.readyTimeoutMs ?? 30_000);
    while (Date.now() < deadline) {
      if (exited) throw new Error(await exit);
      if (await probe(options.runtimeDir)) return running;
      await new Promise((r) => setTimeout(r, 200));
    }
    await running.stop();
    throw new Error('buildkitd did not become ready in time');
  };
}
