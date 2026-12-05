const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { setImmediate: flushCallbacks } = require('node:timers/promises');
const { runInNewContext } = require('node:vm');

const uid = 'stu-offline-scan';
const sessionToken = 'offline-session';
const codeImage = Buffer.from('offline image');
const fileID = 'cloud://offline/code';
const tempURL = 'test://trial-code';

function readSource(file) {
  return readFileSync(path.join(__dirname, '..', file), 'utf8');
}

function makeCloud() {
  const account = 'mock-account';
  const tokenHash = crypto.createHash('sha256').update(sessionToken).digest('hex');
  const user = { _id: uid, name: '扫码档案', profilePublic: true };
  const qrCodes = [];
  const codeRequests = [];
  const documents = {
    users: { [uid]: user },
    sessions: { [tokenHash]: {
      uid, account, openid: 'student', expiresAt: Date.now() + 60_000, passwordVersion: 1,
    } },
    campus_accounts: { [account]: { status: 'active', passwordVersion: 1 } },
  };
  const db = {
    command: { inc: (amount) => amount },
    collection(name) {
      return {
        doc(id) {
          assert.ok(Object.hasOwn(documents, name), `Unexpected document collection ${name}`);
          return { async get() { return { data: documents[name][id] }; } };
        },
        where(filter) {
          assert.ok(['qrcodes', 'works', 'certifications', 'evaluations', 'stages'].includes(name));
          const matchingCodes = () => qrCodes.filter((code) => code.uid === filter.uid);
          return {
            orderBy() { return this; },
            limit() { return this; },
            async get() { return { data: name === 'qrcodes' ? matchingCodes() : [] }; },
            async update({ data }) {
              assert.equal(name, 'qrcodes');
              for (const code of matchingCodes()) code.scanCount += data.scanCount;
            },
          };
        },
        async add({ data }) {
          assert.equal(name, 'qrcodes');
          qrCodes.push(data);
        },
      };
    },
  };
  const sdk = {
    init() {},
    database: () => db,
    openapi: { wxacode: {
      async getUnlimited(input) {
        codeRequests.push(input);
        return { buffer: codeImage };
      },
    } },
    async uploadFile({ cloudPath, fileContent }) {
      assert.equal(cloudPath, `wxacode/trial/${uid}.jpg`);
      assert.equal(fileContent, codeImage);
      return { fileID };
    },
    async getTempFileURL({ fileList }) {
      assert.equal(fileList.length, 1);
      assert.equal(fileList[0], fileID);
      return { fileList: [{ status: 0, tempFileURL: tempURL }] };
    },
  };
  function loadCloudFunction(name, openid) {
    const exports = {};
    runInNewContext(readSource(`cloudfunctions/${name}/index.js`), {
      exports,
      require(module) {
        if (module === 'wx-server-sdk') return { ...sdk, getWXContext: () => ({ OPENID: openid }) };
        assert.equal(module, 'crypto');
        return crypto;
      },
      console,
    });
    return exports.main;
  }
  return { loadCloudFunction, user, qrCodes, codeRequests };
}

async function openArchive(route, options, getArchive) {
  let definition;
  const requests = [];
  runInNewContext(readSource(`miniprogram/${route}.js`), {
    Page: (page) => { definition = page; },
    require(module) {
      assert.equal(module, '../../utils/auth');
      return {
        getSession() { assert.fail('The public archive must open for a guest'); },
      };
    },
    wx: { cloud: {
      async callFunction(request) {
        requests.push(request);
        return { result: await getArchive(request.data) };
      },
    } },
    console,
  });
  const page = {
    ...definition,
    data: { ...definition.data },
    setData(patch) { Object.assign(this.data, patch); },
  };
  page.onLoad(options);
  await flushCallbacks();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].name, 'getArchive');
  assert.equal(requests[0].data.uid, uid);
  assert.equal(requests[0].data.privateView, false);
  assert.equal(requests[0].data.trackScan, true);
  assert.equal(Object.hasOwn(requests[0].data, 'sessionToken'), false);
  return page.data;
}

async function run() {
  const cloud = makeCloud();
  const generate = cloud.loadCloudFunction('genWxaCode', 'student');
  const code = await generate({ uid, sessionToken, envVersion: 'trial' });
  assert.equal(code.code, 0);
  assert.equal(code.tempURL, tempURL);
  assert.equal(cloud.codeRequests.length, 1);
  const { page: route, scene, envVersion } = cloud.codeRequests[0];
  assert.equal(route, 'pages/archive/archive');
  assert.equal(scene, uid);
  assert.equal(envVersion, 'trial');

  const getArchive = cloud.loadCloudFunction('getArchive', 'visitor');
  for (const options of [{ scene }, { scene: encodeURIComponent(`uid=${uid}`) }, { uid }]) {
    const archive = await openArchive(route, options, getArchive);
    assert.equal(archive.loading, false);
    assert.equal(archive.error, false);
    assert.equal(archive.user.name, cloud.user.name);
  }
  assert.equal(cloud.qrCodes[0].scanCount, 3);

  cloud.user.profilePublic = false;
  const paused = await openArchive(route, { scene }, getArchive);
  assert.equal(paused.loading, false);
  assert.equal(paused.user, null);
  assert.equal(paused.errorMessage, '档案主人已暂停公开分享');
  assert.equal(cloud.qrCodes[0].scanCount, 3);
  console.log('Archive scan checks passed (trial generation, three guest entries and paused sharing).');
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
