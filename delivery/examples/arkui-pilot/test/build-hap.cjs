const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const wrapper = process.env.DELIVERY_HVIGOR_JS;
const sdk = process.env.DELIVERY_OHOS_SDK;
if (!wrapper || !sdk) throw new Error('Set DELIVERY_HVIGOR_JS and DELIVERY_OHOS_SDK for the pilot');
if (!fs.existsSync('local.properties')) fs.writeFileSync('local.properties', `sdk.dir=${sdk.replaceAll(path.sep, '/')}\n`);
const result = spawnSync(process.execPath, [wrapper, '--mode', 'module', '-p', 'product=default',
  '-p', 'module=entry@default', 'assembleHap', '--no-daemon'], { stdio: 'inherit', windowsHide: true });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
if (process.exitCode === 0 && process.env.DELIVERY_PILOT_SIGN_STATE) {
  require('./sign-pilot.cjs').sign();
}
