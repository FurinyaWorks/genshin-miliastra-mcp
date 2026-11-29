import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {Service} from '../src/core.mjs';
import {copyAchievementActivation} from '../src/scene/achievement-activation-transfer.mjs';
import {container, field, fields, one, replace} from '../src/scene/wire.mjs';
import {invokeTool, toolRegistry} from '../src/tool-registry.mjs';
import {writeIssuedFixture} from './fixtures/issued-achievement-transfer.mjs';

const message = (id, ...rows) => field(id, 2, Buffer.concat(rows));
const int = (id, value) => field(id, 0, value);
const string = (id, text) => field(id, 2, Buffer.from(text));
const pair = id => message(1, int(1, id), int(2, 7));
const achievement = message(4, int(1, 2), string(2, '默认成就'), int(3, 1), int(6, 10));
const domain = (active = false) => Buffer.concat([
  int(2, 1), string(3, '默认极致成就'), achievement, ...(active ? [int(5, 1)] : []),
]);
const metadata = active => field(1, 2, Buffer.from(active ? [23, 83] : [23]));
const achievementDomain = root => one(one(root, 25), 3);
const editDomain = (root, bytes) => replace(root, 25, 2, replace(one(root, 25), 3, 2, bytes));
const rawExcept = (payload, ...tags) => fields(payload).filter(row => !tags.includes(row.id)).map(row => row.raw);
const identity = row => ({mapPath: row.mapPath, sha256: row.sha256});

function setup(t) {
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'achievement-activation-')));
  t.after(() => {
    assert.equal(path.dirname(workspace), fs.realpathSync(os.tmpdir()));
    fs.rmSync(workspace, {recursive: true, force: true});
  });
  const root = active => Buffer.concat([
    int(1, 1073742015), string(2, 'isolated activation fixture'), message(10, int(8, 19)),
    message(21, metadata(active)), message(25, message(2, int(2, 17)), field(3, 2, domain(active)), message(4, int(4, 9))),
    message(29, string(1, 'CNRELWin7.2.0')),
    message(46, pair(active ? 8 : 7), pair(6), pair(5), pair(4), pair(3)),
  ]);
  const before = writeIssuedFixture(workspace, 'before', root(false));
  const after = writeIssuedFixture(workspace, 'after', root(true));
  const args = {mapPath: before.mapPath, sourceSha256: before.sha256, levelIdentity: '1073742015',
    witnessBefore: identity(before), witnessAfter: identity(after), testCopyConfirmed: true};
  const derive = (source, name, transform) => writeIssuedFixture(workspace, name, transform(container(source.bytes)));
  return {workspace, args, before, after, derive};
}

test('replays the witnessed same-level activation while retaining opaque target bytes and supports retries', t => {
  const {workspace, args, before, after, derive} = setup(t);
  const target = derive(before, 'independent-target', root => replace(
    replace(root, 10, 2, int(8, 20)), 25, 2, replace(one(root, 25), 2, 2, int(2, 23))));
  const result = copyAchievementActivation({...args, mapPath: target.mapPath, sourceSha256: target.sha256}, workspace);
  const copied = container(fs.readFileSync(result.mapPath));
  const original = container(target.bytes);
  assert.equal(result.verification.officialImport, 'unknown');
  assert.equal(result.configuration.enabled, true);
  assert.equal(result.configuration.allowRoomSettlement, false);
  assert.deepEqual(result.verification.changedRootFields, [21, 25]);
  assert.deepEqual(one(copied, 21), one(container(after.bytes), 21));
  assert.deepEqual(achievementDomain(copied), achievementDomain(container(after.bytes)));
  assert.deepEqual(rawExcept(copied, 21, 25), rawExcept(original, 21, 25));
  assert.deepEqual(rawExcept(one(copied, 25), 3), rawExcept(one(original, 25), 3));
  assert.equal(copyAchievementActivation({...args, mapPath: target.mapPath, sourceSha256: target.sha256}, workspace).mapPath, result.mapPath);
  const replay = copyAchievementActivation({...args, mapPath: result.mapPath, sourceSha256: result.outputSha256, outputName: 'unchanged'}, workspace);
  assert.deepEqual(replay.verification.changedRootFields, []);
  assert.equal(replay.outputSha256, result.outputSha256);
  assert.deepEqual(fs.readFileSync(before.mapPath), before.bytes);
  assert.deepEqual(fs.readFileSync(after.mapPath), after.bytes);
});

test('refuses a changed, empty or ambiguous OFF→ON witness', t => {
  const {workspace, args, before, after, derive} = setup(t);
  for (const [label, source, transform] of [
    ['root-change', after, root => replace(root, 10, 2, int(8, 23))],
    ['opaque-metadata-change', after, root => replace(root, 21, 2, field(1, 2, Buffer.from([24, 83])))],
    ['empty-before-metadata', before, root => replace(root, 21, 2, Buffer.alloc(0))],
    ['changed-peripheral', after, root => replace(root, 25, 2, replace(one(root, 25), 2, 2, int(2, 99)))],
    ['room-active', after, root => editDomain(root, Buffer.concat([domain(true), int(6, 1)]))],
    ['empty-registered-records', before, root => editDomain(root, Buffer.concat([int(2, 1), string(3, '默认极致成就')]))],
    ['unrelated-f46-pair', after, root => replace(root, 46, 2, Buffer.concat([pair(8), pair(9), pair(5), pair(4), pair(3)]))],
    ['unchanged-f46-first', after, root => replace(root, 46, 2, one(container(before.bytes), 46))],
  ]) {
    const altered = derive(source, label, transform);
    const witness = source === before ? {witnessBefore: identity(altered)} : {witnessAfter: identity(altered)};
    assert.throws(() => copyAchievementActivation({...args, ...witness}, workspace),
      {code: 'ACHIEVEMENT_ACTIVATION_WITNESS_UNSUPPORTED'}, label);
  }
  assert.equal(fs.existsSync(path.join(workspace, 'scenes')), false);
});

test('rejects stale hashes, target identities, unsupported target context and equal-output hard links', t => {
  const {workspace, args, before, after, derive} = setup(t);
  assert.throws(() => copyAchievementActivation({...args, sourceSha256: '0'.repeat(64)}, workspace), {code: 'ACHIEVEMENT_ACTIVATION_HASH_MISMATCH'});
  assert.throws(() => copyAchievementActivation({...args, levelIdentity: '1073742014'}, workspace), {code: 'ACHIEVEMENT_ACTIVATION_IDENTITY_MISMATCH'});
  const reject = (label, transform, code) => {
    const altered = derive(before, label, transform);
    assert.throws(() => copyAchievementActivation({...args, mapPath: altered.mapPath, sourceSha256: altered.sha256}, workspace), {code}, label);
  };
  reject('changed-title', root => replace(root, 2, 2, Buffer.from('renamed')), 'ACHIEVEMENT_ACTIVATION_IDENTITY_MISMATCH');
  reject('unknown-f46', root => replace(root, 46, 2, Buffer.concat([pair(10), pair(6), pair(5), pair(4), pair(3)])), 'ACHIEVEMENT_ACTIVATION_TARGET_UNSUPPORTED');
  reject('mixed-metadata', root => replace(root, 21, 2, metadata(true)), 'ACHIEVEMENT_ACTIVATION_TARGET_UNSUPPORTED');
  reject('changed-room-switch', root => editDomain(root, Buffer.concat([domain(false), int(6, 1)])), 'ACHIEVEMENT_ACTIVATION_TARGET_UNSUPPORTED');
  reject('changed-ordinary', root => {
    const original = achievementDomain(root);
    return editDomain(root, replace(original, 4, 2, replace(one(original, 4), 6, 0, 9)));
  }, 'ACHIEVEMENT_ACTIVATION_TARGET_UNSUPPORTED');
  assert.equal(fs.existsSync(path.join(workspace, 'scenes')), false);
  const saves = path.join(workspace, 'scenes', 'saves');
  fs.mkdirSync(saves, {recursive: true});
  fs.linkSync(after.mapPath, path.join(saves, 'same-after.gil'));
  const replay = {...args, mapPath: after.mapPath, sourceSha256: after.sha256, outputName: 'same-after'};
  assert.throws(() => copyAchievementActivation(replay, workspace), {code: 'ACHIEVEMENT_ACTIVATION_OUTPUT_CONFLICT'});
  assert.deepEqual(fs.readFileSync(after.mapPath), after.bytes);
});

test('dispatches through MCP with strict arguments and workspace/path guards', async t => {
  const {workspace, args} = setup(t);
  const service = new Service({workspace, saveRoots: [], allowLive: false});
  const tool = toolRegistry(service).find(tool => tool.name === 'scene_copy_achievement_activation');
  assert.equal(tool.readOnly, false);
  assert(service.capabilities().supported.includes(tool.name));
  assert.equal(tool.schema.safeParse({...args, serials: [2]}).success, false);
  assert.equal(tool.schema.safeParse({...args, testCopyConfirmed: false}).success, false);
  const outside = fileURLToPath(new URL('./fixtures/editor-2026-11-18-terrain-sample.gil', import.meta.url));
  for (const invalid of [{mapPath: outside}, {witnessBefore: {...args.witnessBefore, mapPath: outside}},
    {witnessAfter: {...args.witnessAfter, mapPath: outside}}]) {
    const rejected = await invokeTool(tool, {...args, ...invalid});
    assert.equal(rejected.structuredContent.error.code, 'PATH_OUTSIDE_ROOTS');
  }
  const blocked = new Service({workspace: path.join(workspace, 'BeyondLocal'), saveRoots: [workspace], allowLive: true});
  assert.throws(() => blocked.copyAchievementActivation(args), {code: 'INVALID_WORKSPACE'});
  const reply = await invokeTool(tool, args);
  assert.equal(reply.isError, undefined, JSON.stringify(reply.structuredContent));
  assert.deepEqual(reply.structuredContent.verification.changedRootFields, [21, 25]);
});
