const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { setImmediate: flushCallbacks } = require('node:timers/promises');
const { runInNewContext } = require('node:vm');

const source = readFileSync(path.join(__dirname, '../miniprogram/pages/home/home.js'), 'utf8');
const cloudSources = {
  respondInvitation: readFileSync(path.join(__dirname, '../cloudfunctions/respondInvitation/index.js'), 'utf8'),
  applyJob: readFileSync(path.join(__dirname, '../cloudfunctions/applyJob/index.js'), 'utf8'),
};

function mountHome({ deferConfirmation = false } = {}) {
  const calls = [];
  const confirmations = [];
  const writes = [];
  const toasts = [];
  const handledCodes = [];
  const loggedErrors = [];
  let definition;
  const wx = {
    showModal: ({ success }) => {
      if (deferConfirmation) confirmations.push(success);
      else success({ confirm: true });
    },
    showToast: (options) => toasts.push(options),
    cloud: {
      callFunction(call) {
        return new Promise((resolve, reject) => calls.push({ ...call, resolve, reject }));
      },
    },
  };
  runInNewContext(source, {
    getApp: () => ({ globalData: {} }),
    require: () => ({
      getSession: () => ({ uid: 'student', sessionToken: 'mock-token' }),
      handleExpired(result) {
        handledCodes.push(result.code);
        return [401, 403].includes(result.code);
      },
    }),
    Page: (value) => { definition = value; },
    wx,
    console: { error: (...args) => loggedErrors.push(args) },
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
    setData(patch) {
      writes.push(patch);
      Object.assign(this.data, patch);
    },
  };
  page.onLoad();
  return { page, calls, confirmations, writes, toasts, handledCodes, loggedErrors };
}

function snapshot(name, invitationStatus, applicationStatus) {
  return { result: { code: 0, data: {
    user: { name },
    invitations: [{ _id: 'invitation', status: invitationStatus }],
    opportunities: [{ _id: 'job', applicationStatus }],
  } } };
}

function growthStages() {
  return [
    ...['学习', '认证', '作品', '企业好评'].map((stage) => ({ stage, status: 'done' })),
    { stage: '人才', status: 'pending' },
  ];
}

function mountCloudFunctions(talentPoolVisible = true) {
  const tokenHash = crypto.createHash('sha256').update('mock-token').digest('hex');
  const records = {
    sessions: { [tokenHash]: {
      uid: 'student', openid: 'mock-openid', account: 'mock-account',
      expiresAt: Date.now() + 60_000, passwordVersion: 1,
    } },
    campus_accounts: { 'mock-account': { status: 'active', passwordVersion: 1 } },
    users: { student: { talentPoolVisible } },
    invitations: { invitation: { uid: 'student', status: 'pending' } },
    stages: Object.fromEntries(growthStages().map((stage, index) => [`student-stage-${index + 1}`, stage])),
    jobs: {
      'job-0001': { status: 'open', companyId: 'mock-company', title: 'Mock', type: '实习' },
      'job-0002': { status: 'closed', companyId: 'mock-company', title: 'Closed', type: '实习' },
    },
    job_applications: {},
  };
  const writes = [];
  const db = {
    collection(name) {
      const collection = records[name];
      assert.ok(collection, `Unexpected collection ${name}`);
      return {
        doc(id) {
          return {
            async get() { return { data: collection[id] }; },
            async set({ data }) {
              writes.push(`${name}/${id}`);
              collection[id] = { ...data };
            },
            async update({ data }) {
              assert.ok(collection[id], `Missing document ${name}/${id}`);
              writes.push(`${name}/${id}`);
              Object.assign(collection[id], data);
            },
          };
        },
      };
    },
    async runTransaction(callback) { return callback(db); },
  };
  const cloud = {
    init() {},
    database: () => db,
    getWXContext: () => ({ OPENID: 'mock-openid' }),
  };
  const functions = {};
  for (const [name, code] of Object.entries(cloudSources)) {
    const api = {};
    runInNewContext(code, {
      exports: api,
      require(module) {
        if (module === 'wx-server-sdk') return cloud;
        assert.equal(module, 'crypto');
        return crypto;
      },
      console,
      setTimeout,
    });
    functions[name] = api.main;
  }
  return { invoke: ({ name, data }) => functions[name](data), records, writes };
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
  for (const talentStageCompleted of [true, false]) {
    const { page, calls } = mountHome();
    const previousArchive = snapshot('Current', 'pending');
    previousArchive.result.data.stages = growthStages();
    page.onShow();
    calls[0].resolve(previousArchive);
    await flushCallbacks();
    assert.equal(page.data.completedStageCount, 4);

    page.retryLoad();
    page.respondInvitation(tap('invitation', 'accepted'));
    assert.equal(calls[1].name, 'getArchive');
    assert.equal(calls[2].name, 'respondInvitation');
    calls[2].resolve({ result: { code: 0, status: 'accepted', talentStageCompleted } });
    await flushCallbacks();
    calls[1].resolve(previousArchive);
    await flushCallbacks();

    assert.equal(page.data.invitations[0].status, 'accepted');
    assert.equal(page.data.completedStageCount, talentStageCompleted ? 5 : 4);
    assert.equal(page.data.currentStage.stage, '人才');
    assert.equal(page.data.currentStage.status, talentStageCompleted ? 'done' : 'pending');
  }
  for (const eligible of [true, false]) {
    const { page, calls, toasts, loggedErrors } = mountHome();
    const cloud = mountCloudFunctions(eligible);
    const archive = snapshot('Current', 'pending');
    archive.result.data.stages = growthStages();
    page.onShow();
    calls[0].resolve(archive);
    await flushCallbacks();

    const event = tap('invitation', 'accepted');
    page.respondInvitation(event);
    const initial = await cloud.invoke(calls[1]);
    assert.equal(initial.code, 0);
    assert.equal(cloud.records.invitations.invitation.status, 'accepted');
    assert.equal(cloud.records.stages['student-stage-5'].status, eligible ? 'done' : 'pending');
    const committedWrites = cloud.writes.slice();
    calls[1].reject(new Error('response lost after commit'));
    await flushCallbacks();
    assert.equal(page.data.invitations[0].status, 'pending');
    assert.equal(page.data.respondingInvitationId, '');
    assert.equal(toasts[0].title, '服务暂时不可用，请重试');
    assert.equal(loggedErrors[0][1].message, 'response lost after commit');

    page.respondInvitation(event);
    calls[2].resolve({ result: await cloud.invoke(calls[2]) });
    await flushCallbacks();
    assert.deepEqual(cloud.writes, committedWrites, 'a committed retry must leave the stored invitation and stage intact');
    assert.equal(page.data.invitations[0].status, 'accepted');
    assert.equal(page.data.completedStageCount, eligible ? 5 : 4, 'a successful retry must reflect committed growth progress');
  }
  {
    const { page, calls, toasts } = mountHome();
    const cloud = mountCloudFunctions();
    const jobId = 'job-0001';
    const archive = snapshot('Current', 'pending');
    archive.result.data.opportunities = [{ _id: jobId, title: 'Mock', type: '实习' }];
    page.onShow();
    calls[0].resolve(archive);
    await flushCallbacks();

    const event = tap(jobId);
    page.applyJob(event);
    const committed = await cloud.invoke(calls[1]);
    assert.equal(committed.code, 0);
    assert.equal(cloud.records.job_applications[committed.applicationId].status, 'pending');
    const committedWrites = cloud.writes.slice();
    cloud.records.jobs[jobId].status = 'closed';
    calls[1].reject(new Error('response lost after commit'));
    await flushCallbacks();
    assert.equal(page.data.applyingJobId, '');
    assert.equal(page.data.opportunities[0].applicationStatus, undefined);

    page.applyJob(event);
    calls[2].resolve({ result: await cloud.invoke(calls[2]) });
    await flushCallbacks();
    assert.equal(page.data.opportunities[0].applicationId, committed.applicationId);
    assert.equal(page.data.opportunities[0].applicationStatus, 'pending');
    assert.equal(toasts.at(-1).title, '已经申请过了');

    const closedJob = await cloud.invoke({
      name: 'applyJob', data: { ...calls[2].data, jobId: 'job-0002' },
    });
    assert.equal(closedJob.code, 404, 'a new application for a closed job must still be rejected');
    assert.deepEqual(cloud.writes, committedWrites, 'retries and closed jobs must leave committed writes intact');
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
  {
    const { page, calls, handledCodes, toasts } = mountHome();
    page.respondInvitation(tap('invitation', 'accepted'));
    calls[0].resolve({ result: { code: 403, msg: '无权处理该邀约' } });
    await flushCallbacks();
    assert.deepEqual(handledCodes, [], 'an invitation permission error must not start password setup');
    assert.equal(toasts[0].title, '无权处理该邀约');
    assert.equal(page.data.invitations[0].status, 'pending');
    assert.equal(page.data.respondingInvitationId, '');
  }
  for (const [handler, event, busy] of [
    ['respondInvitation', tap('invitation', 'accepted'), 'respondingInvitationId'],
    ['applyJob', tap('job'), 'applyingJobId'],
  ]) {
    const leaving = mountHome();
    leaving.page[handler](event);
    leaving.page.onUnload();
    const writesBeforeReply = leaving.writes.length;
    leaving.calls[0].resolve({ result: { code: 401 } });
    await flushCallbacks();
    assert.deepEqual(leaving.handledCodes, [], 'a destroyed page cannot clear a later session');
    assert.deepEqual(leaving.toasts, []);
    assert.equal(leaving.writes.length, writesBeforeReply);

    const failing = mountHome();
    failing.page[handler](event);
    failing.page.onUnload();
    const writesBeforeFailure = failing.writes.length;
    failing.calls[0].reject(new Error('offline'));
    await flushCallbacks();
    assert.deepEqual(failing.toasts, [], 'a failed request must not warn an unrelated page');
    assert.equal(failing.writes.length, writesBeforeFailure);

    const confirming = mountHome({ deferConfirmation: true });
    confirming.page[handler](event);
    confirming.page.onUnload();
    confirming.confirmations[0]({ confirm: true });
    assert.equal(confirming.calls.length, 0, 'confirmation after unload must not send a write');
    assert.equal(confirming.page.data[busy], '');

    const active = mountHome({ deferConfirmation: true });
    active.page[handler](event);
    active.page[handler](event);
    for (const confirm of active.confirmations) confirm({ confirm: true });
    assert.equal(active.calls.length, 1, 'only one pending confirmation can send a write');
    active.calls[0].resolve({ result: { code: 401 } });
    await flushCallbacks();
    assert.deepEqual(active.handledCodes, [401], 'an active session expiry must still be handled');
    assert.equal(active.page.data[busy], '');
  }
  console.log('Home archive/write race checks passed (19 scenarios).');
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
