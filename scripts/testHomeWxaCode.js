const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { runInNewContext } = require('node:vm');

const source = readFileSync(path.join(__dirname, '../miniprogram/pages/home/home.js'), 'utf8');

function mountHome() {
  const pending = [];
  const writes = [];
  const loggedErrors = [];
  const handledCodes = [];
  let home;
  const auth = {
    getSession: () => ({ uid: 'student', sessionToken: 'test-token' }),
    handleExpired(result) {
      handledCodes.push(result.code);
      return [401, 403].includes(result.code);
    },
  };
  const wx = {
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'trial' } }),
    cloud: {
      callFunction(call) {
        return new Promise((resolve, reject) => pending.push({ call, resolve, reject }));
      },
    },
  };
  runInNewContext(source, {
    getApp: () => ({ globalData: {} }),
    require: (module) => {
      assert.equal(module, '../../utils/auth');
      return auth;
    },
    Page: (definition) => { home = definition; },
    wx,
    console: { error: (...args) => loggedErrors.push(args) },
  });
  const page = {
    ...home,
    data: { ...home.data },
    setData(patch) {
      writes.push(patch);
      Object.assign(this.data, patch);
    },
  };
  page.onLoad();
  return { page, pending, writes, loggedErrors, handledCodes };
}

async function run() {
  const staleResults = [
    ['success', (request) => request.resolve({ result: { code: 0, tempURL: 'test://qr' } })],
    ['expired session', (request) => request.resolve({ result: { code: 401 } })],
    ['network failure', (request) => request.reject(new Error('offline'))],
  ];
  for (const [name, settle] of staleResults) {
    const { page, pending, writes, loggedErrors, handledCodes } = mountHome();
    page.previewCode();
    assert.equal(pending[0].call.name, 'genWxaCode');
    assert.equal(pending[0].call.data.envVersion, 'trial');
    page.onUnload();
    const beforeReply = writes.length;
    settle(pending[0]);
    await Promise.resolve();
    assert.equal(writes.length, beforeReply, 'stale ' + name + ' must not write page data');
    assert.deepEqual(handledCodes, [], 'a stale reply must not reach session handling');
    assert.deepEqual(loggedErrors, [], 'a stale failure must not log an active-page error');
  }

  const live = mountHome();
  const first = live.page.loadWxaCode();
  await live.page.loadWxaCode();
  assert.equal(live.pending.length, 1, 'an in-flight request still suppresses duplicate taps');
  live.pending[0].reject(new Error('offline'));
  await first;
  assert.equal(live.page.data.wxaCodeLoading, false);
  assert.equal(live.page.data.wxaCodeError, 'offline');
  const retry = live.page.loadWxaCode();
  live.pending[1].resolve({ result: { code: 0, tempURL: 'test://qr' } });
  await retry;
  assert.equal(live.page.data.wxaCodeUrl, 'test://qr');
  assert.equal(live.page.data.wxaCodeLoading, false);
  assert.equal(live.page.data.wxaCodeError, '');

  const expired = mountHome();
  const request = expired.page.loadWxaCode();
  expired.pending[0].resolve({ result: { code: 401 } });
  await request;
  assert.deepEqual(expired.handledCodes, [401], 'a live response must still reach session handling');

  console.log('Home QR lifecycle checks passed (5 scenarios).');
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
