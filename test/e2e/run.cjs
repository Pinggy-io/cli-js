const fs = require('fs');
const path = require('path');
const { setBinary, runCase, getResults, workDir } = require('./lib/framework.cjs');

const binary = process.argv[2];
if (!binary) {
  console.error('Usage: node run.cjs <path-to-pinggy-binary> [case-name ...]');
  process.exit(2);
}
// Optional case names after the binary. None means the full suite.
const selectedNames = process.argv.slice(3);
const binaryPath = path.resolve(binary);
if (!fs.existsSync(binaryPath)) {
  console.error(`Binary not found: ${binaryPath}`);
  process.exit(2);
}
setBinary(binaryPath);

const cases = [
  // Daemon lifecycle
  require('./cases/daemon-start-stop.cjs'),
  require('./cases/daemon-status.cjs'),
  require('./cases/daemon-stale-pid.cjs'),
  require('./cases/daemon-ipc-mismatch.cjs'),

  require('./cases/daemon-version-notice.cjs'),
  require('./cases/daemon-previous-release.cjs'),

  // Updates (local fake release server, no network)
  require('./cases/update-check.cjs'),
  require('./cases/update-background.cjs'),
  require('./cases/update-self.cjs'),

  // Config CRUD
  require('./cases/config-save-list.cjs'),
  require('./cases/config-save-full.cjs'),
  require('./cases/config-update.cjs'),
  require('./cases/config-delete.cjs'),
  require('./cases/config-name-validation.cjs'),
  require('./cases/config-auto-toggle.cjs'),

  // IPC direct 
  require('./cases/ipc-http.cjs'),
  require('./cases/ipc-loglevel.cjs'),

  // Log commands (no daemon, no network)
  require('./cases/logs-libpinggy.cjs'),

  // Legacy single-tunnel flag behaviors (network)
  require('./cases/serve.cjs'),
  require('./cases/headers.cjs'),
  require('./cases/basic-auth.cjs'),
  require('./cases/bearer-auth.cjs'),
  require('./cases/whitelist-allow.cjs'),
  require('./cases/whitelist-deny.cjs'),
  require('./cases/https-only.cjs'),
  require('./cases/tcp.cjs'),
  require('./cases/udp.cjs'),
  require('./cases/haproxy-tcp.cjs'),
  require('./cases/haproxy-non-tcp.cjs'),
  require('./cases/config-roundtrip.cjs'),
  require('./cases/debugger-ws.cjs'),
  require('./cases/http-options.cjs'),

  // Pinggy Devices agent (local fake dashboard, no network)
  require('./cases/device-agent-metrics.cjs'),
  require('./cases/device-agent-revoked.cjs'),
  require('./cases/device-agent-terminal.cjs'),
  require('./cases/device-agent-file-list.cjs'),
  require('./cases/device-agent-file-stat.cjs'),
  require('./cases/device-agent-file-delete.cjs'),
  require('./cases/device-agent-file-mkdir.cjs'),
  require('./cases/device-agent-file-copy.cjs'),
  require('./cases/device-agent-file-move.cjs'),
  require('./cases/device-agent-file-queue.cjs'),
  require('./cases/device-agent-file-transfer.cjs'),

  // Subcommand-driven tunnel behaviors (network, via daemon)
  require('./cases/start-background.cjs'),
  require('./cases/ps-output.cjs'),
  require('./cases/stop-resolution.cjs'),
  require('./cases/restart.cjs'),
  require('./cases/reconnect-limit.cjs'),
  require('./cases/libpinggy-log.cjs'),
  require('./cases/daemon-restart.cjs'),
  require('./cases/detached-lifecycle.cjs'),
  require('./cases/detached-pair.cjs'),

  // Foreground/detached lifecycle (network, via daemon)
  require('./cases/foreground-grace-stops.cjs'),
  require('./cases/detached-survives-cli-exit.cjs'),

  // Crash recovery and clean shutdown (network)
  require('./cases/clean-shutdown-clears-state.cjs'),
  require('./cases/crash-recovery-detached.cjs'),
];

// A case with no `suite` runs in both suites. `ci` runs the combined cases, and `full` runs the
// separate case for each behavior instead. Naming a case runs it whatever its suite.
const SUITES = ['full', 'ci'];
const suite = process.env.PINGGY_E2E_SUITE || 'full';
if (!SUITES.includes(suite)) {
  console.error(`Unknown PINGGY_E2E_SUITE "${suite}". Valid: ${SUITES.join(', ')}`);
  process.exit(2);
}

function selectCases() {
  if (selectedNames.length === 0) return cases.filter((c) => !c.suite || c.suite === suite);
  const byName = new Map(cases.map((c) => [c.name, c]));
  const unknown = selectedNames.filter((n) => !byName.has(n));
  if (unknown.length) {
    console.error(`Unknown case name(s): ${unknown.join(', ')}`);
    console.error(`Available: ${cases.map((c) => c.name).join(', ')}`);
    process.exit(2);
  }
  // Suite order, not argument order, so dependencies between cases hold.
  return cases.filter((c) => selectedNames.includes(c.name));
}

async function main() {
  const selected = selectCases();
  process.stdout.write(`Pinggy E2E suite\n`);
  process.stdout.write(`  binary: ${binaryPath}\n`);
  process.stdout.write(`  workdir: ${workDir}\n`);
  process.stdout.write(`  platform: ${process.platform} ${process.arch}\n`);
  process.stdout.write(`  cases: ${selectedNames.length ? selected.map((c) => c.name).join(', ') : `${suite} suite (${selected.length})`}\n`);

  let failed = false;
  for (const c of selected) {
    try {
      await runCase(c.name, c.run);
    } catch {
      failed = true;
      break;
    }
  }

  process.stdout.write(`\n=== summary ===\n`);
  for (const r of getResults()) {
    process.stdout.write(`  ${r.status}  ${r.name}\n`);
  }
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('runner crashed:', err);
  process.exit(1);
});
