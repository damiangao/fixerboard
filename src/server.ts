import { FixerboardApp } from './app.ts';
import { loadConfig } from './config.ts';
import type { BoardConfig } from './config.ts';

async function main(): Promise<void> {
  let config: BoardConfig;
  try {
    config = loadConfig();
  } catch (error) {
    console.error(`[fixerboard] Configuration error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }

  let app: FixerboardApp;
  try {
    app = new FixerboardApp({ config });
  } catch (error) {
    console.error(`[fixerboard] Startup error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }

  let url: string;
  try {
    const listening = await app.listen();
    url = listening.url;
  } catch (error) {
    console.error(`[fixerboard] Failed to listen: ${error instanceof Error ? error.message : String(error)}`);
    await app.close().catch(() => undefined);
    process.exitCode = 1;
    return;
  }

  console.log(`Fixerboard listening on ${url}`);
  console.log(
    config.workspaceRoot
      ? `Context sync: enabled (workspace root: ${config.workspaceRoot})`
      : 'Context sync: disabled (set FIXERBOARD_WORKSPACE_ROOT to enable)',
  );
  if (app.adminTokenInfo.source === 'env') {
    console.log('Admin token: configured via FIXERBOARD_ADMIN_TOKEN (value is not logged).');
  } else {
    console.log(
      `Admin token: ${app.adminTokenInfo.source === 'generated' ? 'generated and stored' : 'stored'} locally at ${app.adminTokenInfo.tokenFile} (retrieve with: npm run --silent token).`,
    );
  }
  if (!app.accounts.hasAdminAccount()) {
    console.log(
      'Admin account: none yet. Open the board on this machine to create the first admin, or run: npm run --silent bootstrap-admin',
    );
  }

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await app.close();
      console.log(`Fixerboard stopped (${signal}).`);
      process.exit(0);
    } catch (error) {
      console.error(`[fixerboard] Shutdown error: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

void main();
