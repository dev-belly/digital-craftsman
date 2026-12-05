const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { setImmediate: flushCallbacks } = require('node:timers/promises');
const { runInNewContext } = require('node:vm');

const source = readFileSync(path.join(__dirname, '../miniprogram/pages/home/home.js'), 'utf8');

function mountHome() {
  const pending = [];
  const writes = [];
  const loggedErrors = [];
  const handledCodes = [];
  const previews = [];
  const toasts = [];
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
    previewImage: (request) => previews.push(request),
    showToast: (request) => toasts.push(request),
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
  return { page, pending, writes, loggedErrors, handledCodes, previews, toasts };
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

  const returning = mountHome();
  const previousCode = returning.page.loadWxaCode();
  returning.page.onHide?.();
  returning.page.onShow();
  assert.equal(returning.pending[1].call.name, 'getArchive');
  returning.pending[1].resolve({ result: { code: 0, data: { user: {} } } });
  await flushCallbacks();
  assert.equal(returning.pending[2]?.call.name, 'genWxaCode', 'returning home must start a new QR request');
  returning.pending[0].resolve({ result: { code: 401 } });
  await previousCode;
  assert.deepEqual(returning.handledCodes, [0], 'the hidden request must not expire the active session');
  assert.equal(returning.page.data.wxaCodeLoading, true);
  returning.pending[2].resolve({ result: { code: 0, tempURL: 'test://after-return' } });
  await flushCallbacks();
  assert.equal(returning.page.data.wxaCodeUrl, 'test://after-return');
  assert.equal(returning.page.data.wxaCodeLoading, false);

  const hidden = mountHome();
  hidden.page.onShow();
  hidden.page.onHide?.();
  hidden.pending[0].resolve({ result: { code: 0, data: { user: {} } } });
  await flushCallbacks();
  assert.equal(hidden.page.data.user, null, 'a late archive must not update the hidden page');
  assert.equal(hidden.pending.length, 1, 'a late archive must not start QR generation');

  const preview = mountHome();
  const original = preview.page.loadWxaCode();
  preview.pending[0].resolve({ result: { code: 0, tempURL: 'test://expired' } });
  await original;
  const oldImage = { currentTarget: { dataset: {
    codeRevision: preview.page.data.wxaCodeImageRevision,
  } } };
  preview.page.previewCode();
  assert.equal(preview.previews[0].current, 'test://expired');
  preview.previews[0].fail();
  assert.equal(preview.page.data.wxaCodeUrl, '', 'failed preview must expose the regenerate control');
  assert.ok(preview.page.data.wxaCodeError);
  const regenerate = preview.page.loadWxaCode();
  preview.page.handleWxaCodeError(oldImage);
  assert.equal(preview.page.data.wxaCodeLoading, true, 'a stale image error must leave the retry in flight');
  preview.pending[1].resolve({ result: { code: 0, tempURL: 'test://regenerated' } });
  await regenerate;
  assert.equal(preview.page.data.wxaCodeUrl, 'test://regenerated');
  preview.page.handleWxaCodeError(oldImage);
  assert.equal(preview.page.data.wxaCodeUrl, 'test://regenerated', 'a stale image error must keep the current QR');

  preview.page.previewCode();
  preview.page.onHide();
  preview.previews[1].fail();
  assert.equal(preview.page.data.wxaCodeUrl, 'test://regenerated', 'a preview failure from the hidden tab is stale');
  assert.deepEqual(preview.toasts, []);

  const cached = mountHome();
  const cachedUrl = 'test://cached';
  const firstImage = cached.page.loadWxaCode();
  cached.pending[0].resolve({ result: { code: 0, tempURL: cachedUrl } });
  await firstImage;
  const failedImage = { currentTarget: { dataset: {
    codeRevision: String(cached.page.data.wxaCodeImageRevision),
  } } };
  cached.page.handleWxaCodeError(failedImage);
  assert.equal(cached.page.data.wxaCodeUrl, '', 'an error on the displayed image must expose retry');
  const replacement = cached.page.loadWxaCode();
  cached.pending[1].resolve({ result: { code: 0, tempURL: cachedUrl } });
  await replacement;
  cached.page.handleWxaCodeError(failedImage);
  assert.equal(cached.page.data.wxaCodeUrl, cachedUrl, 'a late error must leave a new image at the same URL in place');
  assert.equal(cached.page.data.wxaCodeError, '');

  console.log('Home QR lifecycle checks passed (10 scenarios).');
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
