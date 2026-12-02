#!/usr/bin/env node
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const deployRoot = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(deployRoot, '../..');
const read = path => readFileSync(resolve(repoRoot, path), 'utf8');
const failures = [];
const requireText = (value, pattern, label) => {
  if (!pattern.test(value)) failures.push(`Missing: ${label}`);
};
const rejectText = (value, pattern, label) => {
  if (pattern.test(value)) failures.push(`Forbidden: ${label}`);
};
const serviceBlock = (compose, name, nextName) => {
  const start = compose.indexOf(`  ${name}:`);
  const end = nextName ? compose.indexOf(`  ${nextName}:`, start + name.length + 3) : compose.length;
  if (start < 0 || end < 0) {
    failures.push(`Could not isolate Compose service ${name}`);
    return '';
  }
  return compose.slice(start, end);
};

const compose = read('deploy/vps/docker-compose.yml');
const runtimeEnvExample = read('deploy/vps/env/edgebook.env.example');
const rehearsalComposeFixture = read('deploy/vps/env/rehearsal-compose.env.example');
rejectText(compose, /^\s*env_file\s*:/m, 'broad Compose env_file injection');
requireText(read('.github/workflows/edgebook-ci.yml'), /Verify deployment script executable modes[\s\S]*?\[\[ ! -x "\$script" \]\]/, 'CI executable-mode release gate');
requireText(compose, /-\s*["']127\.0\.0\.1:3210:3210["']/, 'loopback-only API port 3210');
rejectText(compose, /0\.0\.0\.0:3210:3210|8787:8787/, 'public/conflicting host port');
requireText(compose, /fetch\('http:\/\/127\.0\.0\.1:3210\/readyz'\)/, 'API healthcheck requires database schema and writable uploads');
rejectText(compose, /fetch\('http:\/\/127\.0\.0\.1:3210\/healthz'\)/, 'liveness-only Docker healthcheck');
requireText(compose, /\.\/deploy\/vps\/postgres\/init\/001-bootstrap\.sh:\/docker-entrypoint-initdb\.d\/001-bootstrap\.sh:ro/, 'bootstrap path is relative to the documented project directory');
const buildContexts = [...compose.matchAll(/^\s+context:\s*(\S+)\s*$/gm)].map(match => match[1]);
if (buildContexts.length !== 2 || buildContexts.some(context => context !== '.')) failures.push('Build contexts must resolve from the documented project directory');

const api = serviceBlock(compose, 'api', 'worker');
for (const secret of ['MIGRATION_DATABASE_URL', 'POSTGRES_SUPERUSER_PASSWORD', 'EDGEBOOK_DB_OWNER_PASSWORD']) {
  rejectText(api, new RegExp(secret), `API receives ${secret}`);
}
requireText(api, /SCHEDULER_ENABLED:\s*["']false["']/, 'web process scheduler disabled');
for (const variable of ['CTRADER_CLIENT_ID', 'CTRADER_CLIENT_SECRET', 'CTRADER_REDIRECT_URI', 'CTRADER_ENCRYPTION_KEYS', 'CTRADER_ACTIVE_KEY_VERSION']) {
  requireText(api, new RegExp(`${variable}:\\s*\\$\\{${variable}:-\\}`), `API permits credentialless staging for ${variable}`);
  requireText(runtimeEnvExample, new RegExp(`^${variable}=$`, 'm'), `example leaves ${variable} blank for credentialless staging`);
  requireText(rehearsalComposeFixture, new RegExp(`^${variable}=$`, 'm'), `Compose rehearsal fixture leaves ${variable} blank`);
}
requireText(api, /CTRADER_MCP_ENABLED:\s*\$\{CTRADER_MCP_ENABLED:-false\}/, 'API receives explicit MCP compatibility flag');
requireText(runtimeEnvExample, /^CTRADER_MCP_ENABLED=false$/m, 'MCP compatibility is opt-in in production example');
requireText(rehearsalComposeFixture, /^CTRADER_MCP_ENABLED=false$/m, 'MCP compatibility is disabled in rehearsal fixture');
requireText(runtimeEnvExample, /^# https:\/\/edgebook\.trade\/api\/auth\/ctrader\/callback$/m, 'canonical cTrader callback documented without creating a partial example');
requireText(runtimeEnvExample, /^# CTRADER_ENCRYPTION_KEYS='\{"1":"<43-character-base64url-key>"\}'$/m, 'single-quoted cTrader keyring example');

const worker = serviceBlock(compose, 'worker', 'zerodha-worker');
requireText(worker, /profiles:\s*\[["']writer["']\]/, 'writer profile gate');
requireText(worker, /command:\s*\[["']node["'],\s*["']dist\/ctrader\/worker\.js["']\]/, 'dedicated cTrader worker');
rejectText(worker, /MIGRATION_DATABASE_URL|POSTGRES_SUPERUSER_PASSWORD|EDGEBOOK_DB_OWNER_PASSWORD/, 'worker receives database administration secret');
for (const variable of ['CTRADER_CLIENT_ID', 'CTRADER_CLIENT_SECRET', 'CTRADER_REDIRECT_URI', 'CTRADER_ENCRYPTION_KEYS', 'CTRADER_ACTIVE_KEY_VERSION']) {
  requireText(worker, new RegExp(`${variable}:\\s*\\$\\{${variable}:-\\}`), `inactive worker interpolation is blank-safe for ${variable}`);
}
requireText(worker, /CTRADER_MCP_ENABLED:\s*\$\{CTRADER_MCP_ENABLED:-false\}/, 'worker receives explicit MCP compatibility flag');
const kiteWorker = serviceBlock(compose, 'zerodha-worker', 'migrate');
requireText(kiteWorker, /profiles:\s*\["zerodha"\]/, 'Zerodha worker profile gate');
requireText(kiteWorker, /command:\s*\["node",\s*"dist\/zerodha\/worker\.js"\]/, 'independent Zerodha worker entrypoint');
requireText(kiteWorker, /^\s+UPLOAD_ROOT: \/tmp$/m, 'Zerodha worker satisfies shared config without mounting private uploads');
for (const service of [api, kiteWorker]) {
  requireText(service, /ZERODHA_ENABLED:\s*\$\{ZERODHA_ENABLED:-false\}/, 'Zerodha requires explicit activation');
}
rejectText(kiteWorker, /MIGRATION_DATABASE_URL|POSTGRES_SUPERUSER_PASSWORD|EDGEBOOK_DB_OWNER_PASSWORD|CTRADER_CLIENT_ID|CTRADER_CLIENT_SECRET|ports:/, 'Zerodha worker receives unrelated secrets or host ports');
requireText(read('server/src/ctrader/worker.ts'), /if \(!config\.cTrader\.available\)\s*\{?\s*throw new Error\(/, 'activated worker fails closed without an enabled cTrader connection mode');
const renderedWorkerGate = read('deploy/vps/scripts/verify-rendered-worker-env.mjs');
for (const requirement of ['CTRADER_MCP_ENABLED', 'CTRADER_ENCRYPTION_KEYS', 'CTRADER_ACTIVE_KEY_VERSION', 'SCHEDULER_ENABLED']) {
  requireText(renderedWorkerGate, new RegExp(requirement), `rendered worker gate checks ${requirement}`);
}
rejectText(renderedWorkerGate, /JSON\.stringify\s*\(\s*(?:model|environment)|console\.log\s*\(\s*(?:model|environment)|process\.stdout\.write\s*\(\s*(?:model|environment)/, 'rendered worker gate logs secret-bearing model');

const migrator = serviceBlock(compose, 'migrate', 'migration-tools');
requireText(migrator, /DATABASE_URL:\s*\$\{MIGRATION_DATABASE_URL:-\}/, 'inactive migrator interpolation is blank-safe and owner URL remains restricted to migrator');
rejectText(migrator, /GOOGLE_CLIENT_ID|SESSION_PEPPER|CTRADER_|POSTGRES_SUPERUSER_PASSWORD|EDGEBOOK_DB_OWNER_PASSWORD/, 'migrator receives unrelated secret');
requireText(rehearsalComposeFixture, /^COMPOSE_PROFILES=$/m, 'Compose rehearsal fixture has no active profiles');
requireText(rehearsalComposeFixture, /^MIGRATION_DATABASE_URL=$/m, 'Compose rehearsal fixture leaves inactive migrator URL blank');

const migrationTools = serviceBlock(compose, 'migration-tools', 'cleanup');
requireText(migrationTools, /profiles:\s*\[["']migration["']\]/, 'Firebase migration tool profile gate');
requireText(migrationTools, /dockerfile:\s*deploy\/vps\/Dockerfile\.migration/, 'isolated migration tool image');
requireText(migrationTools, /MIGRATION_DATABASE_URL:\s*\$\{MIGRATION_DATABASE_URL:-\}/, 'migration tools receive owner URL only when configured');
requireText(migrationTools, /TARGET_DATABASE_URL:\s*\$\{MIGRATION_DATABASE_URL:-\}/, 'snapshot target URL remains inside migration tools');
requireText(migrationTools, /\/srv\/edgebook-migration\/input:\/migration-input:ro/, 'migration input is read-only');
requireText(migrationTools, /\/srv\/edgebook-migration\/output:\/migration-output(?:\s|$)/m, 'migration output is separately writable');
requireText(migrationTools, /\/srv\/edgebook-data\/uploads:\/srv\/edgebook-data\/uploads(?:\s|$)/m, 'migration upload scope is explicit');
rejectText(migrationTools, /GOOGLE_CLIENT_ID|SESSION_PEPPER|CTRADER_|POSTGRES_SUPERUSER_PASSWORD|EDGEBOOK_DB_OWNER_PASSWORD|ports:/, 'migration tools receive unrelated secrets or host ports');
requireText(read('deploy/vps/Dockerfile.migration'), /USER 12001:12001[\s\S]*ENTRYPOINT \["node"\]/, 'non-root migration tool entrypoint');
const moneyDigitsMigration = read('server/migrations/009_ctrader_message_local_money_digits.sql');
requireText(moneyDigitsMigration, /SET LOCAL lock_timeout\s*=\s*'30s';/, '009 moneyDigits migration has bounded lock timeout');
requireText(moneyDigitsMigration, /SET LOCAL statement_timeout\s*=\s*'15min';/, '009 moneyDigits migration has bounded statement timeout');
const requiredMigrationSource = read('server/src/modules/system/routes.ts');
const migration008Index = requiredMigrationSource.indexOf('008_ctrader_account_cash_flows.sql');
const migration009Index = requiredMigrationSource.indexOf('009_ctrader_message_local_money_digits.sql');
const migration010Index = requiredMigrationSource.indexOf('010_zerodha_sync.sql');
const migration900Index = requiredMigrationSource.indexOf('900_legacy_firebase_archive.sql');
if (migration008Index < 0 || migration009Index <= migration008Index || migration010Index <= migration009Index || migration900Index <= migration010Index) failures.push('Readiness migration list must include 008, 009 and 010 before 900');
requireText(read('server/src/db/migrate.ts'), /readdir\(migrationsDirectory\)[\s\S]*\.sort\(\(left, right\) => left\.localeCompare\(right\)\)/, 'migration runner applies numbered SQL files in deterministic order');

const cleanup = serviceBlock(compose, 'cleanup', null);
requireText(cleanup, /profiles:\s*\[["']jobs["']\]/, 'cleanup profile gate');
requireText(cleanup, /dist\/uploads\/cleanup\.js/, 'dedicated screenshot cleanup job');
rejectText(cleanup, /MIGRATION_DATABASE_URL|POSTGRES_|CTRADER_|GOOGLE_CLIENT_ID|SESSION_PEPPER/, 'cleanup receives unrelated secret');

const backupScript = read('deploy/vps/scripts/backup-edgebook.sh');
const stackUnit = read('deploy/vps/systemd/edgebook-stack.service');
const backupUnit = read('deploy/vps/systemd/edgebook-backup.service');
const cleanupUnit = read('deploy/vps/systemd/edgebook-cleanup.service');
const tmpfiles = read('deploy/vps/tmpfiles.d/edgebook.conf');
for (const [value, label] of [[backupScript, 'backup script'], [cleanupUnit, 'cleanup unit']]) {
  requireText(value, /\/run\/edgebook\/maintenance\.lock/, `${label} shared maintenance lock`);
  rejectText(value, /\/run\/lock\/edgebook-maintenance\.lock/, `${label} unprovisioned legacy lock`);
}
requireText(backupUnit, /ReadWritePaths=[^\n]*\/run\/edgebook/, 'backup unit writable lock directory');
requireText(cleanupUnit, /ReadWritePaths=[^\n]*\/run\/edgebook/, 'cleanup unit writable lock directory');
requireText(tmpfiles, /^d \/run\/edgebook 0750 root root -$/m, 'volatile maintenance lock directory provisioning');
for (const directory of ['input', 'output']) {
  requireText(tmpfiles, new RegExp(`^d \/srv\/edgebook-migration\/${directory} 0700 12001 12001 -$`, 'm'), `private migration ${directory} directory`);
}
requireText(stackUnit, /^ExecStop=.*--profile writer --profile zerodha stop --timeout 30 worker zerodha-worker api postgres$/m, 'stack stop includes both broker workers');
requireText(backupScript, /for service in api worker zerodha-worker;/, 'backup freezes both broker workers');

const nginx = read('deploy/vps/nginx/edgebook.conf');
requireText(nginx, /server_name\s+www\.edgebook\.trade;/, 'www canonical redirect server');
requireText(nginx, /location = \/api\/events\s*\{[\s\S]*?proxy_buffering off;[\s\S]*?proxy_read_timeout 1h;/, 'unbuffered long-lived SSE proxy');
requireText(nginx, /~\^\/api\/\s+"private, no-store";/, 'API response no-store cache map');
requireText(nginx, /\/api\/events\s+"private, no-store, no-transform";/, 'SSE no-store/no-transform cache map');
requireText(nginx, /location = \/api\/auth\/ctrader\/callback\s*\{[\s\S]*?access_log off;/, 'OAuth callback access logging disabled');
const kiteCallbackBlocks = [...nginx.matchAll(/location = \/api\/auth\/zerodha\/callback\s*\{([^}]*)\}/g)];
if (kiteCallbackBlocks.length !== 3 || kiteCallbackBlocks.some(match => !match[1].includes('access_log off;'))) failures.push('Zerodha callback must suppress access logging on every site origin');
const legacyKiteCallbacks = [...nginx.matchAll(/location = \/zerodha-callback\s*\{([^}]*)\}/g)].map(match => match[1]);
if (legacyKiteCallbacks.length !== 3 || legacyKiteCallbacks.some(block => !block.includes('access_log off;')) ||
    legacyKiteCallbacks.filter(block => block.includes('return 404;')).length !== 2 ||
    legacyKiteCallbacks.filter(block => block.includes('rewrite ^ /api/auth/zerodha/callback last;')).length !== 1) {
  failures.push('Legacy Kite callback must route privately on the canonical HTTPS origin');
}
requireText(nginx, /proxy_set_header X-Forwarded-For \$remote_addr;/, 'unspoofable forwarded client IP');
requireText(nginx, /proxy_set_header Host edgebook\.trade;/, 'canonical upstream Host');
requireText(nginx, /proxy_set_header X-Forwarded-Proto https;/, 'fixed HTTPS forwarded protocol');
rejectText(nginx, /proxy_set_header Host \$host;|proxy_set_header X-Forwarded-Proto \$scheme;/, 'client-derived canonical upstream origin');
requireText(nginx, /Content-Security-Policy/, 'production CSP');
requireText(nginx, /Permissions-Policy\s+"camera=\(\), microphone=\(self\), geolocation=\(\)"/, 'first-party-only microphone permission for journal dictation');
requireText(nginx, /script-src[^;]*https:\/\/cdn\.jsdelivr\.net/, 'pinned on-device Whisper runtime permitted by CSP');
requireText(nginx, /script-src[^;]*'wasm-unsafe-eval'[^;]*blob:/, 'WebGPU/WASM inference modules permitted by CSP');
requireText(nginx, /connect-src[^;]*https:\/\/huggingface\.co[^;]*https:\/\/\*\.xethub\.hf\.co/, 'on-device Whisper model downloads permitted by CSP');
requireText(nginx, /worker-src[^;]*'self'[^;]*blob:[^;]*https:\/\/cdn\.jsdelivr\.net/, 'module-worker runtime import permitted by CSP');
rejectText(nginx, /cloudfunctions\.net|firebaseio\.com|firebasestorage|www\.gstatic\.com\/firebasejs/, 'Firebase/Cloud Functions origin in production proxy policy');

const build = read('deploy/vps/scripts/build-public.sh');
for (const publicFile of ['client/api-client.js', 'client/auth-adapter.js', 'client/data-adapter.js', 'client/on-device-dictation.js', 'client/on-device-whisper-worker.js', 'client/xlsx-export.js']) {
  requireText(build, new RegExp(publicFile.replace(/[./]/g, '\\$&')), `allowlisted public file ${publicFile}`);
}
requireText(build, /worker_hash="\$\(sha256sum "\$destination\/client\/on-device-whisper-worker\.js"\)"[\s\S]*controller_hash="\$\(sha256sum "\$destination\/client\/on-device-dictation\.js"\)"/, 'worker then controller content-derived cache versions');
requireText(build, /sed -i [^\n]*on-device-whisper-worker\.js\?v=\$worker_hash[^\n]*on-device-dictation\.js/, 'controller receives immutable worker URL');
requireText(build, /sed -i [^\n]*on-device-dictation\.js\?v=\$controller_hash[^\n]*app\.html/, 'app receives immutable dictation controller URL');
requireText(build, /xlsx_hash="\$\(sha256sum "\$destination\/client\/xlsx-export\.js"\)"[\s\S]*sed -i [^\n]*xlsx-export\.js\?v=\$xlsx_hash[^\n]*app\.html/, 'app receives immutable XLSX writer URL');
requireText(build, /--mode rehearsal\|cutover/, 'separate rehearsal/cutover artifacts');
requireText(build, /firebaseDependency["']?:false/, 'VPS-only artifact marker');
requireText(build, /sha256sum "\$destination\/client\/\$asset\.js"/, 'content-derived client adapter cache version');
requireText(build, /sed -i [^\n]*client\/\$asset\.js\?v=\$asset_hash/, 'versioned module imports in every public page');
requireText(build, /! -e "\$destination\/client\/firebase-fallback\.js"/, 'Firebase fallback module absence gate');
rejectText(build, /install[^\n]*firebase-fallback\.js/, 'Firebase fallback module copied into VPS artifact');
rejectText(build, /sed[^\n]*enableFirebaseFallback/, 'artifact-only fallback flag rewrite');
for (const contract of [
  /brokerData\?\.quantityProjection/,
  /base units from cTrader; lot conversion unavailable/,
  /const excluded=open\.filter\(t=>readCTraderQuantityProjection\(t\)\?\.unit===['"]base_units['"]\)/,
  /const measurable=open\.filter\(t=>readCTraderQuantityProjection\(t\)\?\.unit!==['"]base_units['"]\)/,
  /excluded from exposure: size is available in base units/,
]) {
  requireText(build, contract, 'public builder cTrader base-unit compatibility gate');
}
requireText(build, /tradeQuantityCompatibility["']?:["']ctrader-quantity-projection-base-units-v1["']/, 'public base-unit compatibility marker');
const buildCompatibilityGate = build.indexOf('base_unit_contracts=(');
const buildCompatibilityMarker = build.indexOf('tradeQuantityCompatibility');
if (buildCompatibilityGate < 0 || buildCompatibilityMarker < 0 || buildCompatibilityGate >= buildCompatibilityMarker) {
  failures.push('Public compatibility marker must be written only after source contract gates');
}

const migrationHelper = read('deploy/vps/scripts/migrate-release.sh');
requireText(migrationHelper, /--release-dir \/opt\/edgebook\/releases\/<release-id> --env-file \/etc\/edgebook\/edgebook\.env --image-tag <immutable-tag>/, 'migration helper requires explicit release/env/tag');
requireText(migrationHelper, /\/run\/edgebook\/maintenance\.lock/, 'migration helper shared maintenance lock');
requireText(migrationHelper, /flock -n 9/, 'migration helper nonblocking lock acquisition');
requireText(migrationHelper, /\^\/opt\/edgebook\/releases\//, 'migration helper fixed release root');
requireText(migrationHelper, /env_file["']? == \/etc\/edgebook\/edgebook\.env/, 'migration helper fixed secret env file');
requireText(migrationHelper, /image_tag["']? != latest[\s\S]*image_tag["']? != local/, 'migration helper rejects mutable image tags');
requireText(migrationHelper, /seven-character lowercase Git commit prefix/, 'migration helper requires Git-bound image tag');
requireText(migrationHelper, /com\.docker\.compose\.project=edgebook[\s\S]*api\|worker\|zerodha-worker\)/, 'migration helper refuses running API or worker containers across releases');
requireText(migrationHelper, /\$postgres_health["']? == healthy/, 'migration helper requires healthy PostgreSQL');
requireText(migrationHelper, /export COMPOSE_PROJECT_NAME=edgebook/, 'migration helper pins Compose project identity');
requireText(migrationHelper, /export EDGEBOOK_IMAGE_TAG="\$image_tag"/, 'migration helper pins rendered image tag');
requireText(migrationHelper, /config --format json[\s\S]*?jq -er '\.services\.migrate\.image/, 'migration helper validates the migrate service image without dependency-image ambiguity');
rejectText(migrationHelper, /config --images migrate/, 'migration helper must not treat dependency images as the migrate service image');
requireText(migrationHelper, /run --rm --no-deps --pull never migrate/, 'migration helper runs only the no-dependency migrator without pulling');
rejectText(migrationHelper, /"\$\{compose\[@\]\}"\s+(?:up|stop|restart)\b/, 'migration helper changes application service state');
rejectText(migrationHelper, /\bsource\s+"?\$?env_file|\bcat\s+"?\$?env_file/, 'migration helper reads secret env contents into the host shell or output');

const rollbackGate = read('deploy/vps/scripts/verify-rollback-candidate.sh');
requireText(rollbackGate, /\^\/opt\/edgebook\/releases\//, 'rollback verifier fixed release root');
requireText(rollbackGate, /tradeQuantityCompatibility["']?:["']ctrader-quantity-projection-base-units-v1["']/, 'rollback verifier requires base-unit marker');
requireText(rollbackGate, /ROLLBACK REJECTED: candidate UI predates canonical cTrader base-unit quantities/, 'rollback verifier fail-closed old-UI message');
for (const contract of [
  /brokerData\?\.quantityProjection/,
  /base units from cTrader; lot conversion unavailable/,
  /excluded from exposure: size is available in base units/,
]) {
  requireText(rollbackGate, contract, 'rollback verifier checks marker against candidate UI source');
}

const deployReadme = read('deploy/vps/README.md');
const preflight = read('deploy/vps/scripts/preflight.sh');
requireText(preflight, /EDGEBOOK_MIN_FREE_BYTES="\$\{EDGEBOOK_MIN_FREE_BYTES:-5368709120\}"/, 'absolute 5 GiB deployment disk floor');
requireText(preflight, /EDGEBOOK_WARN_FREE_BYTES="\$\{EDGEBOOK_WARN_FREE_BYTES:-16106127360\}"/, '15 GiB cleanup warning threshold');
requireText(preflight, /if \(\( available < EDGEBOOK_MIN_FREE_BYTES \)\)/, 'deployment blocks only on the absolute byte floor');
rejectText(preflight, /EDGEBOOK_MIN_FREE_PERCENT|free_percent\s*</, 'percentage-based deployment rejection');
requireText(preflight, /VPS storage limit reached/, 'explicit VPS capacity preflight error');
requireText(compose, /MIN_DISK_FREE_BYTES:\s*\$\{MIN_DISK_FREE_BYTES:-5368709120\}/, 'runtime screenshot writes use the 5 GiB VPS floor');
requireText(read('server/src/app.ts'), /code: "VPS_STORAGE_LIMIT"[\s\S]*VPS storage limit reached\. Your changes were not saved/, 'runtime save failure identifies VPS storage');
requireText(deployReadme, /percentage free is informational and never blocks a deployment/, 'absolute-only disk policy documentation');
requireText(deployReadme, /migrate-release\.sh[\s\S]*--release-dir[\s\S]*--env-file[\s\S]*--image-tag/, 'documented guarded migration invocation');
requireText(deployReadme, /verify-rollback-candidate\.sh[\s\S]*--candidate/, 'documented rollback compatibility invocation');
requireText(deployReadme, /5039ae4/, 'known incompatible rollback release warning');
const ci = read('.github/workflows/edgebook-ci.yml');
requireText(ci, /Exercise release compatibility gates[\s\S]*build-public\.sh[\s\S]*verify-rollback-candidate\.sh[\s\S]*tradeQuantityCompatibility/, 'CI exercises the built public compatibility marker and rollback verifier');
requireText(ci, /Render credentialless rehearsal Compose model[\s\S]*--profile writer[\s\S]*--profile tools[\s\S]*config --format json/, 'CI renders targeted writer and tools profiles for credentialless checks');
requireText(ci, /expectedServices\s*=\s*\[['"]api['"],\s*['"]migrate['"],\s*['"]postgres['"],\s*['"]worker['"],\s*['"]zerodha-worker['"]\]/, 'CI fails clearly when targeted rehearsal services are omitted');

for (const page of ['app.html', 'index.html', 'landing.html']) {
  rejectText(read(page), /enableFirebaseFallback|firebase-fallback|www\.gstatic\.com\/firebasejs/, `${page} Firebase runtime dependency`);
}
rejectText(read('404.html'), /Firebase Command-Line Interface|Firebase Hosting/i, 'Firebase-branded production 404 page');
requireText(read('404.html'), /Edgebook/i, 'Edgebook-branded production 404 page');
if (existsSync(resolve(repoRoot, 'client', 'firebase-fallback.js'))) failures.push('Firebase fallback runtime module must be removed from source');
rejectText(read('app.html'), /https:\/\/[^'"\s]*cloudfunctions\.net/, 'active Cloud Functions endpoint in app');

const firebase = JSON.parse(read('firebase.json'));
if (Object.keys(firebase).length !== 0) failures.push('firebase.json must remain fail-closed with no deploy targets');
if (['index.js', 'package.json', 'package-lock.json'].some(file => existsSync(resolve(repoRoot, 'functions', file)))) {
  failures.push('active root functions/ runtime must remain tag-archived, not deployable');
}

if (failures.length) {
  process.stderr.write(`Deployment verification failed:\n${failures.map(item => `- ${item}`).join('\n')}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write('Deployment verification passed.\n');
}
