import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {inflateSync} from 'node:zlib';
import {verifyAchievementCandidate} from '../../scripts/dev/verify-achievement-candidate.mjs';
import {sha} from '../../src/adapter.mjs';
import {field, wrap} from '../../src/scene/wire.mjs';

const seed = fs.readFileSync(new URL('../fixtures/editor-2026-11-18-terrain-sample.gil', import.meta.url));
const graphId = 1073741826;
const playerTemplateId = 1086324737;
const originalId = 1073742009;
const savedId = 1073742014;
const number = (tag, value) => field(tag, 0, value);
const message = (tag, ...parts) => field(tag, 2, Buffer.concat(parts));
const text = (tag, value) => field(tag, 2, Buffer.from(value));

function graphBytes(name) {
  return Buffer.concat([message(1, number(1, 10000), number(2, 20000), number(3, 21001), number(5, graphId)), text(2, name)]);
}

function level({id = originalId, enabled = true, room = false, threshold = 10, name = 'Probe',
  mountedOn = playerTemplateId, addOrdinary = [], icon} = {}) {
  const domain = message(3, number(2, 1), text(3, 'Ultimate probe'),
    message(4, number(1, 2), text(2, 'First probe'), number(6, threshold)),
    ...addOrdinary.map(serial => message(4, number(1, serial), text(2, 'Another probe'), number(6, 10))),
    ...(enabled ? [number(5, 1)] : []), ...(room ? [number(6, 1)] : []),
    ...(icon ? [text(501, icon.toString('latin1'))] : []));
  const mount = message(1, number(1, 1), number(2, graphId), number(501, 20000));
  const template = message(1, number(1, mountedOn), number(2, 1000000),
    message(7, number(1, 3), message(13, message(1, mount))));
  return wrap(seed, Buffer.concat([
    number(1, id), message(4, template), message(10, message(1, message(1, graphBytes(name)))),
    message(25, domain), message(29, text(1, 'CNRELWin7.2.0')),
  ]));
}

function setup(t, candidateOptions) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'achievement-candidate-workflow-'));
  const files = new Map();
  function write(name, bytes) {
    fs.writeFileSync(path.join(dir, name), bytes);
    files.set(name, bytes);
  }
  function input(name, options) {
    const bytes = level(options);
    const mapPath = name + '.gil';
    write(mapPath, bytes);
    return {mapPath, sourceSha256: sha(bytes), levelIdentity: String(options?.id ?? originalId)};
  }
  const manifest = {
    candidate: input('candidate', candidateOptions),
    allowRoomSettlement: false,
    ordinary: [{serial: 2, threshold: 10}],
    graph: {id: graphId, sha256: sha(graphBytes('Probe')), playerTemplateId},
  };
  function run(overrides = {}) {
    write('manifest.json', Buffer.from(JSON.stringify({...manifest, ...overrides})));
    return verifyAchievementCandidate(path.join(dir, 'manifest.json'));
  }
  t.after(() => {
    try {
      assert.deepEqual(fs.readdirSync(dir).sort(), [...files.keys()].sort());
      for (const [name, bytes] of files) assert.deepEqual(fs.readFileSync(path.join(dir, name)), bytes);
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });
  return {manifest, input, run};
}

test('pins the activated candidate and accepts an exact domain and player graph after a level ID change', t => {
  const {manifest, input, run} = setup(t);
  const candidate = run();
  assert.equal(candidate.status, 'candidate-matches');
  assert.equal(candidate.candidate.sourceSha256, manifest.candidate.sourceSha256);
  assert.deepEqual(candidate.candidate.graph, manifest.graph);

  const roundtrip = run({readback: input('saved', {id: savedId})});
  assert.equal(roundtrip.status, 'readback-matches');
  assert.equal(roundtrip.roundtrip.status, 'byte-identical');
  assert.equal(roundtrip.roundtrip.levelIdentityChanged, true);
  assert.deepEqual(roundtrip.readback.graph, manifest.graph);
  assert.equal(roundtrip.verification.officialImport, 'unknown');
  assert.equal(roundtrip.verification.achievementActivation, 'unknown');
  assert.equal(roundtrip.verification.ordinaryCompletion, 'unknown');
});

test('rejects stale evidence, absent ordinals, changed switches, and mismatched readback bytes or mount', t => {
  const {manifest, input, run} = setup(t);
  const checks = [
    [{candidate: {...manifest.candidate, sourceSha256: '0'.repeat(64)}}, /candidate GIL SHA-256/],
    [{ordinary: [{serial: 9, threshold: 10}]}, /Ordinary serial 9 is absent/],
    [{ordinary: [{serial: 2, threshold: 1}]}, /Ordinary serial 2 threshold/],
    [{candidate: input('off', {enabled: false})}, /candidate achievement switch/],
    [{allowRoomSettlement: true}, /candidate room settlement switch/],
    [{readback: {...input('readback-stale', {id: savedId}), levelIdentity: String(originalId)}}, /readback embedded level ID/],
    [{readback: input('changed-domain', {id: savedId, addOrdinary: [3]})}, /Achievement domain changed/],
    [{readback: input('changed-graph', {id: savedId, name: 'Edited'})}, /readback player graph SHA-256/],
    [{readback: input('changed-mount', {id: savedId, mountedOn: playerTemplateId + 1})}, /readback player template ID/],
  ];
  for (const [overrides, error] of checks) {
    assert.throws(() => run(overrides), error);
  }
});

test('reports five ordinary registrations and the ultimate name without asserting platform qualification or claiming', t => {
  const {run} = setup(t, {addOrdinary: [3, 4, 5, 6]});
  assert.deepEqual(run().ultimate, {
    ordinaryCount: 5, name: 'Ultimate probe', serial: null, icon: null,
    officialEligibility: 'unknown', completion: 'unknown', claim: 'unknown',
  });
});

test('pins a witnessed ultimate JPEG in the candidate and optional readback', t => {
  const icon = inflateSync(Buffer.from(
    'eJztzr0NwjAQBeA7bMdBiQhHAkRRcETEHhRISFAyEYMwDAUb0PDTsIkxdISKEul9llw8vfPZX/yDhtv1Zk3MRBwO+TutyCittTLhMsZENo1tkCVJP5VsNJJMJJ/U07yoxiLlvKxms6Zp8mm7aN2ido17PcJh1EZ2EMcDV0jhfuaPJLEmTYpb6gkrYX+i8furH2yIi2E3pZBOmLvt6N2W7/aNUsVhjxJa0mF/3u27FQAAAAAAAAAAAAAA+Hf++gTb7iSv', 'base64'));
  const {input, run} = setup(t, {icon});
  const expected = {mimeType: 'image/jpeg', sha256: sha(icon), width: 1024, height: 1024, byteLength: icon.length};
  const result = run({ultimateIconSha256: expected.sha256, readback: input('with-icon', {id: savedId, icon})});
  assert.equal(result.status, 'readback-matches');
  assert.deepEqual(result.ultimate.icon, expected);
  assert.deepEqual(result.readback.configuration.ultimate.icon, expected);
  assert.equal(result.ultimate.officialEligibility, 'unknown');
  assert.deepEqual(run().ultimate.icon, expected);
  assert.throws(() => run({ultimateIconSha256: '0'.repeat(64)}), /candidate ultimate icon SHA-256/);
  assert.throws(() => run({ultimateIconSha256: expected.sha256, readback: input('missing-icon', {id: savedId})}),
    /readback ultimate icon SHA-256/);
});
