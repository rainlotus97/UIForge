const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function sign() {
  const state = process.env.DELIVERY_PILOT_SIGN_STATE;
  const sdk = process.env.DELIVERY_PILOT_SDK_SIGN_TOOLS;
  const password = process.env.DELIVERY_PILOT_SDK_SAMPLE_PASSWORD;
  if (!state || !sdk || !password) throw new Error('Configure the pilot SDK signing tool directory and sample signing state');
  fs.mkdirSync(state, { recursive: true });
  const directory = path.resolve(state);
  const store = path.join(directory, 'pilot.p12');
  const app = path.join(directory, 'pilot-app.pem');
  const root = path.join(directory, 'root-ca.cer');
  const sub = path.join(directory, 'sub-ca.cer');
  const profileInput = path.join(directory, 'profile.json');
  const profile = path.join(directory, 'signed-profile.p7b');
  const jar = path.join(sdk, 'hap-sign-tool.jar');
  const javaCmd = name => process.env.JAVA_HOME
    ? path.join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? `${name}.exe` : name) : name;
  const appKey = 'delivery-pilot';
  function run(command, args) {
    const result = spawnSync(javaCmd(command), args, { stdio: 'inherit', windowsHide: true });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${command} ${args[2] || args[0]} failed`);
  }
  function signer(action, params) {
    run('java', ['-jar', jar, action, '-keystoreFile', store, '-keystorePwd', password, '-keyPwd', password, ...params]);
  }
  if (!fs.existsSync(app)) {
    if (!fs.existsSync(store)) {
      fs.copyFileSync(path.join(sdk, 'OpenHarmony.p12'), store, fs.constants.COPYFILE_EXCL);
    }
    const present = spawnSync(javaCmd('keytool'), ['-list', '-alias', appKey, '-keystore', store, '-storepass', password],
      { stdio: 'ignore', windowsHide: true });
    if (present.status !== 0) signer('generate-keypair', ['-keyAlias', appKey, '-keyAlg', 'ECC', '-keySize', 'NIST-P-256']);
    for (const [alias, destination] of [['openharmony application root ca', root], ['openharmony application ca', sub]]) {
      run('keytool', ['-exportcert', '-alias', alias, '-keystore', store, '-storepass', password, '-file', destination]);
    }
    signer('generate-app-cert', ['-keyAlias', appKey, '-signAlg', 'SHA256withECDSA',
      '-issuer', 'C=CN,O=OpenHarmony,OU=OpenHarmony Team,CN=OpenHarmony Application CA',
      '-issuerKeyAlias', 'openharmony application ca', '-issuerKeyPwd', password,
      '-subject', 'C=CN,O=OpenHarmony,OU=Test,CN=Delivery Pilot', '-validity', '365',
      '-subCaCertFile', sub, '-rootCaCertFile', root, '-outFile', app]);
  }
  const leaf = fs.readFileSync(app, 'utf8').match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/)?.[0];
  if (!leaf) throw new Error('Pilot certificate is invalid');
  const template = JSON.parse(fs.readFileSync(path.join(sdk, 'UnsgnedReleasedProfileTemplate.json'), 'utf8'));
  template['bundle-info']['bundle-name'] = 'com.example.deliverypilot';
  template['bundle-info']['distribution-certificate'] = leaf.replace(/\r/g, '') + '\n';
  fs.writeFileSync(profileInput, JSON.stringify(template));
  signer('sign-profile', ['-keyAlias', 'openharmony application profile release', '-signAlg', 'SHA256withECDSA', '-mode', 'localSign',
    '-profileCertFile', path.join(sdk, 'OpenHarmonyProfileRelease.pem'), '-inFile', profileInput, '-outFile', profile]);
  const output = path.resolve('entry/build/default/outputs/default');
  signer('sign-app', ['-keyAlias', appKey, '-signAlg', 'SHA256withECDSA', '-mode', 'localSign',
    '-appCertFile', app, '-profileFile', profile, '-inFile', path.join(output, 'entry-default-unsigned.hap'),
    '-outFile', path.join(output, 'entry-default-signed.hap')]);
}

module.exports = { sign };
