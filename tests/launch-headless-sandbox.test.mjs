// launchHeadless keeps Chromium's sandbox on in its fallback launches: the
// bundled-browser path used whenever no system Chrome is picked (for one, when
// PLAYWRIGHT_BROWSERS_PATH is set). Playwright adds --no-sandbox when
// chromiumSandbox is absent, so a third-party page would run unsandboxed.
import { pass, fail } from './helpers.mjs';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { launchHeadless } from '../lib/chromium-launch-error.mjs';

const root = mkdtempSync(join(tmpdir(), 'launch-headless-'));
// No configured browser, no system Chrome: the fallback path. Not Linux, so the
// sandbox status needs no namespace probe.
const probe = { platform: 'win32', browsersPath: join(root, 'browsers'), pathExists: () => false, projectRoot: root, processEnv: {} };
const missing = Object.assign(new Error("browserType.launch: Executable doesn't exist at C:\\x\\chrome.exe"), {});

try {
  const calls = [];
  await launchHeadless({ launch: async (o) => { calls.push(o); return 'browser'; } }, {}, probe);
  if (calls.length === 1 && calls[0].channel === 'chromium' && calls[0].chromiumSandbox === true && calls[0].headless === true) {
    pass('the channel fallback launches with the sandbox on');
  } else fail(`the channel fallback dropped the sandbox: ${JSON.stringify(calls)}`);

  const second = [];
  await launchHeadless({ launch: async (o) => { second.push(o); if (second.length === 1) throw missing; return 'browser'; } }, {}, probe);
  if (second.length === 2 && second[1].chromiumSandbox === true && !('channel' in second[1])) {
    pass('the headless-shell fallback launches with the sandbox on');
  } else fail(`the headless-shell fallback dropped the sandbox: ${JSON.stringify(second)}`);

  const off = [];
  await launchHeadless({ launch: async (o) => { off.push(o); return 'browser'; } }, {}, { ...probe, processEnv: { CAREER_OPS_BROWSER_SANDBOX: 'off' } });
  if (off[0]?.chromiumSandbox === false) pass('CAREER_OPS_BROWSER_SANDBOX=off still turns it off');
  else fail(`the sandbox opt-out was not honoured: ${JSON.stringify(off)}`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
