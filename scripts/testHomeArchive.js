const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { setImmediate: flushCallbacks } = require('node:timers/promises');
const { runInNewContext } = require('node:vm');

const source = readFileSync(path.join(__dirname, '../miniprogram/pages/home/home.js'), 'utf8');

function mountHome() {
  const calls = [];
  let definition;
  const wx = {
    showModal: ({ success }) => success({ confirm: true }),
    showToast() {},
    cloud: {
      callFunction(call) {
        return new Promise((resolve) => calls.push({ name: call.name, resolve }));
      },
    },
  };
  runInNewContext(source, {
    getApp: () => ({ globalData: {} }),
    require: () => ({
      getSession: () => ({ uid: 'student', sessionToken: 'mock-token' }),
      handleExpired: () => false,
    }),
    Page: (value) => { definition = value; },
    wx,
    console,
  });
  const page = {
    ...definition,
    data: {
      ...definition.data,
      user: { name: 'Initial' },
      invitations: [{ _id: 'invitation', status: 'pending' }],
      opportunities: [{ _id: 'job', title: 'Mock', type: '实习' }],
      wxaCodeUrl: 'mock://existing',
    },
    setData(patch) { Object.assign(this.data, patch); },
  };
  page.onLoad();
  return { page, calls };
}

function snapshot(name, invitationStatus, applicationStatus) {
  return { result: { code: 0, data: {
    user: { name },
    invitations: [{ _id: 'invitation', status: invitationStatus }],
    opportunities: [{ _id: 'job', applicationStatus }],
  } } };
}

function tap(id, action) {
  return { currentTarget: { dataset: { id, action } } };
}

async function run() {
  {
    const { page, calls } = mountHome();
    page.onShow();
    page.respondInvitation(tap('invitation', 'accepted'));
    assert.equal(calls[0].name, 'getArchive');
    assert.equal(calls[1].name, 'respondInvitation');
    calls[1].resolve({ result: { code: 0 } });
    await flushCallbacks();
    assert.equal(page.data.invitations[0].status, 'accepted');
    calls[0].resolve(snapshot('Stale', 'pending'));
    await flushCallbacks();
    assert.equal(page.data.invitations[0].status, 'accepted', 'late refresh must not undo invitation acceptance');
    assert.equal(page.data.user.name, 'Initial');
    page.retryLoad();
    calls[2].resolve(snapshot('Fresh', 'accepted'));
    await flushCallbacks();
    assert.equal(page.data.user.name, 'Fresh', 'a later refresh must still apply');
  }
  {
    const { page, calls } = mountHome();
    page.onShow();
    page.applyJob(tap('job'));
    assert.equal(calls[1].name, 'applyJob');
    calls[1].resolve({ result: { code: 0, applicationId: 'record', status: 'pending' } });
    await flushCallbacks();
    calls[0].resolve(snapshot('Stale', 'pending'));
    await flushCallbacks();
    assert.equal(page.data.opportunities[0].applicationId, 'record', 'late refresh must not undo job application');
    assert.equal(page.data.opportunities[0].applicationStatus, 'pending');
  }
  {
    const { page, calls } = mountHome();
    page.onShow();
    page.applyJob(tap('job'));
    calls[1].resolve({ result: { code: 500 } });
    await flushCallbacks();
    calls[0].resolve(snapshot('Valid', 'pending'));
    await flushCallbacks();
    assert.equal(page.data.user.name, 'Valid', 'failed writes must not discard a valid refresh');
    assert.equal(page.data.opportunities[0].applicationStatus, undefined);
  }
  for (const status of ['accepted', 'declined']) {
    const { page, calls } = mountHome();
    page.onShow();
    page.applyJob(tap('job'));
    const current = snapshot('Current', 'pending', status);
    current.result.data.opportunities[0].applicationId = 'record';
    calls[0].resolve(current);
    await flushCallbacks();
    assert.equal(page.data.opportunities[0].applicationStatus, status);
    calls[1].resolve({ result: { code: 0, applicationId: 'record', status: 'pending' } });
    await flushCallbacks();
    assert.equal(page.data.opportunities[0].applicationId, 'record');
    assert.equal(page.data.opportunities[0].applicationStatus, status, 'the late application reply must preserve the employer decision');
    assert.equal(page.data.opportunities[0].applicationClass, status);
    assert.equal(page.data.applyingJobId, '');
  }
  console.log('Home archive/write race checks passed (5 scenarios).');
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
