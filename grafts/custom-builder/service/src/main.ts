import { spawnBuildkitd } from './buildkitd';
import { BuildkitDaemon } from './daemon';
import { createService } from './server';
import { BuildctlRunner } from './stage';
import { WorkspaceStore, hashContext } from './workspace';

const token = process.env.AUTH_TOKEN ?? '';
if (!token) {
  console.error('[custom-builder-service] AUTH_TOKEN is required');
  process.exit(1);
}

const port = Number(process.env.PORT) || 8080;
const runtimeDir = process.env.RUNTIME_DIR || '/tmp/orchard-run';
const stateDir = process.env.STATE_DIR || '/home/user/.local/share/buildkit';
const workDir = process.env.WORK_DIR || '/work';
const concurrency = Math.max(1, Math.min(32, Number(process.env.CONCURRENCY) || 4));
const sessionMaxAgeMs = (Number(process.env.SESSION_MAX_AGE_SECONDS) || 7200) * 1000;

const daemon = new BuildkitDaemon(spawnBuildkitd({ runtimeDir, stateDir }));
const workspaces = new WorkspaceStore(workDir);
const server = createService({
  token,
  workspaces,
  daemon,
  runner: new BuildctlRunner(runtimeDir),
  concurrency,
  hashContext
});

daemon.ensure();
const sweeper = setInterval(() => {
  workspaces.sweep(sessionMaxAgeMs).catch(() => {});
}, 60_000);
sweeper.unref();

server.listen(port, () => console.log(`[custom-builder-service] listening on ${port}`));

const shutdown = () => {
  clearInterval(sweeper);
  server.close();
  daemon.stop().finally(() => process.exit(0));
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
