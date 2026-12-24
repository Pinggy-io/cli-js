const fs = require('fs');
const path = require('path');
const { withTunnel, pickHttpsUrl, workDir } = require('../lib/framework.cjs');

module.exports = {
  name: 'serve',
  async run() {
    const siteDir = path.join(workDir, 'site');
    const outsideFile = path.join(workDir, 'serve-outside.txt');
    fs.mkdirSync(siteDir, { recursive: true });
    fs.writeFileSync(
      path.join(siteDir, 'index.html'),
      '<html><body><h1>Pinggy E2E Test</h1></body></html>'
    );
    fs.writeFileSync(outsideFile, 'outside-the-served-folder');

    await withTunnel(
      { name: 'serve', build: { serve: siteDir } },
      async ({ urls }) => {
        const url = pickHttpsUrl(urls);
        if (!url) throw new Error('no HTTPS url returned');
        const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
        if (res.status !== 200) throw new Error(`expected 200, got ${res.status}`);
        const body = await res.text();
        if (!body.includes('Pinggy E2E Test')) throw new Error('body missing expected content');

        const outside = await fetch(new URL('/..%2fserve-outside.txt', url), { signal: AbortSignal.timeout(30000) });
        const outsideBody = await outside.text();
        if (outside.status === 200 || outsideBody.includes('outside-the-served-folder')) {
          throw new Error(`a file outside the served folder was returned: ${outside.status}`);
        }
      }
    );
  },
};
