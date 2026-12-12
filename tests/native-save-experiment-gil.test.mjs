import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import luaparse from 'luaparse';
import {sha} from '../src/adapter.mjs';
import {checkClientScripts, listClientScripts, listInterface, listSignals} from '../src/scene-save.mjs';
import {computeSaveChecksum, SAVE_BRIDGE_SIGNALS} from '../src/scene/native-save-bridge.mjs';
import {nativeSaveBuildMarkers} from '../src/scene/native-save-build.mjs';
import {graphSlot} from '../src/scene/native-save-graph.mjs';
import {inspectSaveConfig, validateSaveConfig} from '../src/scene/save-config.mjs';
import {clientScriptSignalHeads} from '../src/scene/signal-definitions.mjs';
import {container, fields, one} from '../src/scene/wire.mjs';
import {
  buildNativeSaveExperimentGil,
  CANDIDATE_GIL_FILENAME,
  EXPECTED_BASE_SHA256,
  EXPERIMENT_IDS,
  generateDeterministicTestVector500,
} from '../scripts/build-native-save-experiment-gil.mjs';

const utf8 = new TextDecoder('utf-8', {fatal: true});
const messages = (buf, tag) => fields(buf).filter(p => p.id === tag && p.wire === 2).map(p => p.data);
const optionalInt = (buf, tag) => {
  const hit = fields(buf).find(p => p.id === tag && p.wire === 0);
  return hit ? Number(hit.value) : 0;
};

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

test('buildNativeSaveExperimentGil produces protocol-complete CN 7.2 5x100 int_list GIL, evidence files, Lua HUD, and verified wire schema', async t => {
  const outDir = tempDir(t, 'miliastra-ns-exp-test-');
  const result = await buildNativeSaveExperimentGil({outDir});

  // 1) All deliverables exist and SHA256SUMS matches candidate bytes.
  assert.equal(path.basename(result.candidatePath), CANDIDATE_GIL_FILENAME);
  for (const file of [result.candidatePath, result.sha256SumsPath, result.manifestPath, result.runbookPath]) {
    assert.ok(fs.existsSync(file), `Expected output file ${file}`);
  }
  const candidateBuf = fs.readFileSync(result.candidatePath);
  const actualSha = sha(candidateBuf);
  assert.equal(actualSha, result.manifest.candidateSha256);
  assert.equal(candidateBuf.length, result.manifest.byteLength);
  assert.equal(
    fs.readFileSync(result.sha256SumsPath, 'utf8').trim(),
    `${actualSha}  ${CANDIDATE_GIL_FILENAME}`,
  );

  // 2) manifest.json and RUNBOOK.md honesty & metadata checks.
  const manifest = JSON.parse(fs.readFileSync(result.manifestPath, 'utf8'));
  const expectedChecksum = computeSaveChecksum(generateDeterministicTestVector500());
  assert.equal(manifest.baseSha256, EXPECTED_BASE_SHA256);
  assert.equal(manifest.runtimeVerified, false);
  assert.equal(manifest.wireSource, 'protocol-synthesized-on-official-cn72-base');
  assert.equal(manifest.expectedTestVector500Checksum, expectedChecksum);
  assert.equal(manifest.candidateSha256, actualSha);

  const runbook = fs.readFileSync(result.runbookPath, 'utf8');
  for (const token of [CANDIDATE_GIL_FILENAME, actualSha, '1_chip_1', '500', String(expectedChecksum), 'Session 1', 'Session 2', 'Session 3', 'DoD-4']) {
    assert.ok(runbook.includes(token), `RUNBOOK.md should mention ${token}`);
  }

  // 3) inspectSaveConfig & validateSaveConfig readback.
  const cfg = inspectSaveConfig({mapPath: result.candidatePath});
  assert.equal(cfg.issues.length, 0);
  assert.equal(cfg.templates.length, 1);
  assert.equal(cfg.templates[0].slotKey, '1_chip_1');
  assert.equal(cfg.templates[0].enabled, true);
  assert.equal(cfg.templates[0].entries[0].outerLength, 5);
  assert.equal(cfg.templates[0].totalIntCapacity, 500);
  assert.equal(cfg.structures.length, 1);
  assert.equal(cfg.structures[0].name, 'RunSave');
  assert.equal(cfg.structures[0].fields[0].name, 'data');
  assert.equal(cfg.structures[0].fields[0].typeId, 8);
  assert.equal(cfg.structures[0].fields[0].encodedDefaultLength, 100);

  const validated = validateSaveConfig({
    mapPath: result.candidatePath,
    expected: {
      structures: [{
        name: 'RunSave',
        structId: EXPERIMENT_IDS.structId,
        internalId: EXPERIMENT_IDS.internalId,
        fields: [{name: 'data', memberId: 1, type: '整数列表', default: Array(100).fill(0)}],
      }],
      template: {
        name: 'RunSaveTemplate',
        templateId: EXPERIMENT_IDS.templateId,
        enabled: true,
        entries: [{structure: 'RunSave', structId: EXPERIMENT_IDS.structId, outerLength: 5}],
      },
    },
  });
  assert.equal(validated.status, 'verified');

  // 4) Zero synthetic stub bytes or leaked markers anywhere in the GIL.
  assert.equal(candidateBuf.includes(Buffer.from('opaque synthetic schema')), false);
  for (const marker of Object.values(nativeSaveBuildMarkers)) {
    assert.equal(candidateBuf.includes(Buffer.from(marker)), false, `Leaked marker ${marker}`);
  }
  const root = container(candidateBuf);
  assert.equal(fields(root).some(p => p.id === 1000), false, 'Must not contain synthetic tag 1000');

  // 5) Exact f10.f2 9 structure role definitions (server 8/25 + client 4/22) and 22 sequential f8 pin serials.
  const f10 = one(root, 10);
  const roleDefs = messages(f10, 2)
    .map(r => one(r, 1))
    .filter(def => {
      const link = fields(one(def, 107)).find(p => p.wire === 2);
      return link && [104, 105, 106].includes(link.id);
    });
  assert.equal(roleDefs.length, 9);

  const seenContexts = new Set();
  const seenSerials = [];
  for (const def of roleDefs) {
    const heads = one(def, 4);
    const primary = one(heads, 1);
    const alt = one(heads, 2);
    const gt = Number(one(primary, 2, 0));
    const link = fields(one(def, 107)).find(p => p.wire === 2);
    const role = link.id;
    seenContexts.add(`${gt}/${role}`);

    const label = utf8.decode(one(def, 200));
    assert.equal(label, {104: '拼装结构体', 105: '拆分结构体', 106: '修改结构体'}[role]);

    const pins = fields(def).filter(p => p.wire === 2 && p.id >= 100 && p.id <= 106);
    for (const p of pins) seenSerials.push(Number(one(p.data, 8, 0)));

    if (gt === 20000) {
      assert.ok(primary.equals(alt), 'gt=20000 alternate head must equal primary head');
      if (role === 106) {
        assert.equal(messages(def, 100).length, 1);
        assert.equal(messages(def, 101).length, 1);
        const inputs = messages(def, 102);
        assert.equal(inputs.length, 4);
        assert.deepEqual(inputs.map(p => utf8.decode(one(p, 1))), ['RunSave', '修改对象', 'data', '是否设置_data']);
        assert.equal(Number(one(one(inputs[0], 4), 3, 0)), 25);
        assert.equal(Number(one(one(inputs[2], 4), 3, 0)), 8);
      } else {
        const listPin = role === 104 ? one(def, 102) : one(def, 103);
        const structPin = role === 104 ? one(def, 103) : one(def, 102);
        assert.equal(utf8.decode(one(structPin, 1)), 'RunSave');
        assert.equal(Number(one(one(listPin, 4), 3, 0)), 8);
        assert.equal(Number(one(one(structPin, 4), 3, 0)), 25);
      }
    } else {
      assert.equal(Number(one(alt, 3, 0)), 22000);
      assert.equal(Number(one(alt, 5, 0)), role === 104 ? 1060 : 1061);
      const listPin = role === 104 ? one(def, 102) : one(def, 103);
      const structPin = role === 104 ? one(def, 103) : one(def, 102);
      assert.equal(utf8.decode(one(structPin, 1)), 'RunSave');
      assert.equal(Number(one(one(listPin, 4), 3, 0)), 4, `Client gt=${gt} int_list must use ClientTypeId 4`);
      assert.equal(Number(one(one(structPin, 4), 3, 0)), 22, `Client gt=${gt} struct must use ClientTypeId 22`);
    }
  }
  assert.deepEqual([...seenContexts].sort(), [
    '20000/104', '20000/105', '20000/106',
    '20001/104', '20001/105',
    '20002/104', '20002/105',
    '20007/104', '20007/105',
  ]);
  assert.deepEqual([...seenSerials].sort((a, b) => a - b), Array.from({length: 22}, (_, i) => i + 1));

  // Global uniqueness and CompositeDef pin invariants across ALL 29 f10.f2 definitions (9 struct roles + 20 signal defs):
  // - zero collisions across definition nodeIds and all f8 pin serials
  // - every indexed pin (carrying f3 NodePin.Index) MUST carry f2=1 (regression guard against omitted f2=0)
  // - every f100/f101 flow pin MUST carry f4 (empty or description)
  const allDefs = messages(f10, 2).flatMap(r => messages(r, 1));
  assert.equal(allDefs.length, 29);
  const allDefNodeIds = allDefs.map(def => Number(one(one(one(def, 4), 1), 5, 0)));
  assert.equal(new Set(allDefNodeIds).size, allDefNodeIds.length, 'All 29 f10.f2 definition nodeIds must be globally unique');
  const allDefPinSerials = [];
  for (const def of allDefs) {
    const defId = Number(one(one(one(def, 4), 1), 5, 0));
    const pins = fields(def).filter(p => p.wire === 2 && p.id >= 100 && p.id <= 106);
    for (const p of pins) {
      allDefPinSerials.push(Number(one(p.data, 8, 0)));
      const pf = fields(p.data);
      const hasIndex = pf.some(x => x.id === 3 && x.wire === 2);
      const hasVisible = pf.some(x => x.id === 2 && x.wire === 0 && x.value === 1n);
      assert.equal(
        hasVisible,
        hasIndex,
        `CompositeDef ${defId} pin tag=${p.id} must have f2=1 iff f3 NodePin.Index is present`,
      );
      if (p.id === 100 || p.id === 101) {
        assert.ok(
          pf.some(x => x.id === 4 && x.wire === 2),
          `CompositeDef ${defId} flow pin tag=${p.id} must carry f4`,
        );
      }
    }
  }
  assert.ok(allDefPinSerials.length > 22);
  assert.equal(new Set(allDefPinSerials).size, allDefPinSerials.length, 'All f8 pin serials across f10.f2 must be globally unique');

  // 6) Exact f10.f6 RunSave mirror structure.
  const structRec = one(f10, 6);
  assert.equal(Number(one(structRec, 3, 0)), EXPERIMENT_IDS.internalId);
  assert.equal(Number(one(structRec, 4, 0)), 1);
  assert.equal(Number(one(structRec, 5, 0)), 1);
  assert.ok(one(structRec, 1).equals(one(structRec, 2)));
  assert.equal(Number(one(one(structRec, 1), 502, 0)), 1);

  // 7) Player graph raw wire checks: f7 affiliations (zero stub tags), 1_chip_1, 169 3:0 === 5, pin.f7, 5 patched signals, NS_LAST_REQ_ID untouched.
  const graphBytes = graphSlot(root, manifest.ids.playerGraphId).bytes;
  const affiliations = messages(graphBytes, 7);
  assert.equal(affiliations.length, 5);
  const affByFamily = new Map();
  for (const aff of affiliations) {
    const info = one(aff, 1);
    const fam = Number(one(one(info, 1), 5, 0));
    const affType = Number(one(one(aff, 2), 1, 0));
    const f3 = one(aff, 3);
    assert.equal(fields(f3).some(p => p.id === 2000), false, `Affiliation ${fam} must not contain tag 2000`);
    affByFamily.set(fam, {affType, f3});
  }
  assert.deepEqual(
    [...affByFamily.entries()].map(([fam, v]) => [fam, v.affType]).sort((a, b) => a[0] - b[0]),
    [[22, 27], [50, 23], [128, 73], [142, 79], [169, 47]],
  );
  // 22 has f100/f101 flow pins; 169 has 101 input pins (3:0..3:100) + 1 output pin (4:0).
  assert.equal(messages(affByFamily.get(22).f3, 100).length, 1);
  assert.equal(messages(affByFamily.get(22).f3, 101).length, 1);
  assert.equal(messages(affByFamily.get(169).f3, 102).length, 101);
  assert.equal(messages(affByFamily.get(169).f3, 103).length, 1);

  const graphNodes = messages(graphBytes, 3);
  const list169Counts = new Set();
  const patchedIds = new Set();
  let nativeGetCount = 0;
  let nativeSetCount = 0;
  let ordinaryLastReqGet = 0;
  let ordinaryLastReqSet = 0;
  let assembleWithF7 = 0;
  let splitWithF7 = 0;

  for (const node of graphNodes) {
    const generic = one(node, 2);
    const genericKind = optionalInt(generic, 3);
    const genericId = optionalInt(generic, 5);
    const concrete = messages(node, 3)[0] ?? null;
    const concreteId = concrete ? optionalInt(concrete, 5) : null;
    assert.notEqual(genericId, 300000);
    assert.notEqual(genericId, 300001);
    assert.notEqual(concreteId, 300000);
    assert.notEqual(concreteId, 300001);
    if (genericKind === 22001) patchedIds.add(genericId);

    const pins = messages(node, 4);
    const affiliated = messages(node, 10).length > 0;
    if (affiliated) {
      for (const pin of pins) {
        const pt = optionalInt(pin, 4);
        if (pt === 25 || pt === 26) {
          const val = one(pin, 3);
          assert.equal(fields(val).some(p => p.id === 4), false, 'Affiliated pin.f3 must not have outer f4');
          assert.ok(one(one(val, 110), 5).length > 0, 'Affiliated pin.f3 must carry f110.f5 descriptor');
        }
      }
    }

    if (genericId === 50 || genericId === 22) {
      const namePin = pins.find(p => Number(one(one(p, 1), 1, 0)) === 3 && optionalInt(one(p, 1), 2) === 1);
      const varName = namePin ? utf8.decode(one(one(one(namePin, 3), 105), 1)) : null;
      if (affiliated && !concrete) {
        assert.equal(varName, '1_chip_1');
        const nameVal = one(namePin, 3);
        assert.equal(optionalInt(nameVal, 2), 1, 'Native Get/Set slotKey pin.f3 must set alreadySetVal (f2=1)');
        assert.equal(Number(one(one(one(nameVal, 4), 100), 1, 0)), 6, 'Native Get/Set slotKey pin.f3 must carry Server/String ItemType');
        if (genericId === 50) nativeGetCount++;
        else nativeSetCount++;
      } else if (varName === 'NS_LAST_REQ_ID') {
        assert.ok(concrete && !affiliated);
        if (genericId === 50) ordinaryLastReqGet++;
        else ordinaryLastReqSet++;
      }
    }

    if (genericId === 169 && affiliated) {
      const countPin = pins.find(p => Number(one(one(p, 1), 1, 0)) === 3 && optionalInt(one(p, 1), 2) === 0);
      assert.ok(countPin, 'Native 169 node must have pin 3:0 count');
      list169Counts.add(optionalInt(one(one(countPin, 3), 102), 1));
    }
    if (genericKind === 22001 && genericId === EXPERIMENT_IDS.roleNodeIds[0]) {
      assert.equal(optionalInt(pins[0], 7), EXPERIMENT_IDS.assembleInputPinSerial);
      assembleWithF7++;
    }
    if (genericKind === 22001 && genericId === EXPERIMENT_IDS.roleNodeIds[1]) {
      assert.equal(optionalInt(pins[0], 7), EXPERIMENT_IDS.splitInputPinSerial);
      splitWithF7++;
    }
  }

  assert.ok(nativeGetCount >= 3);
  assert.ok(nativeSetCount >= 2);
  assert.ok(ordinaryLastReqGet >= 1);
  assert.ok(ordinaryLastReqSet >= 1);
  assert.deepEqual([...list169Counts].sort((a, b) => a - b), [1, 2, 3, 4, 5]);
  assert.ok(assembleWithF7 >= 15);
  assert.ok(splitWithF7 >= 10);

  // All 5 bridge signals registered & patched in player graph.
  const listedSignals = listSignals({mapPath: result.candidatePath});
  assert.deepEqual(listedSignals.signals, SAVE_BRIDGE_SIGNALS.map(s => s.name));
  const clientHeads = clientScriptSignalHeads(candidateBuf);
  assert.ok(patchedIds.has(clientHeads.get('NS_SAVE_ACK').nodeId));
  assert.ok(patchedIds.has(clientHeads.get('NS_LOAD_ACK').nodeId));

  // 8) Lua scripts & client UI verification.
  const clientCheck = checkClientScripts({mapPath: result.candidatePath});
  assert.equal(clientCheck.ok, true);
  assert.equal(clientCheck.errors, 0);
  assert.equal(clientCheck.warnings, 0, `Unexpected clientCheck warnings: ${JSON.stringify(clientCheck.problems)}`);

  const scripts = listClientScripts({mapPath: result.candidatePath, includeSource: true}).scripts;
  assert.deepEqual(scripts.map(s => s.name).sort(), ['NS_TestDriver', 'SaveBridge']);
  for (const s of scripts) {
    const ast = luaparse.parse(s.source, {luaVersion: '5.3', locations: true, comments: false});
    assert.equal(ast.type, 'Chunk');
  }
  const driver = scripts.find(s => s.name === 'NS_TestDriver');
  for (const token of [
    'SaveBridge.bind(script)',
    'SaveBridge.save',
    'SaveBridge.load',
    'SaveBridge.clear',
    'beforeStatus',
    'beforeLen',
    'beforeChecksum',
    'beforeStatus == SaveBridge.STATUS.ERR_READ_FAILED',
    'beforeStatus == SaveBridge.STATUS.OK_DATA',
    'beforeStatus == SaveBridge.STATUS.OK_EMPTY',
    'over501_srv',
    'lenMismatch',
    'badChecksum',
    'staleReqId',
    'mismatchCount',
  ]) {
    assert.ok(driver.source.includes(token), `NS_TestDriver.lua must include ${token}`);
  }
  const bridge = scripts.find(s => s.name === 'SaveBridge');
  for (const token of [
    'if hostScript ~= nil and hostScript ~= boundScript then',
    'boundScript = hostScript',
    'handlersRegistered = false',
  ]) {
    assert.ok(bridge.source.includes(token), `SaveBridge.lua must include ${token}`);
  }

  const iface = listInterface({mapPath: result.candidatePath});
  const hud = iface.clientInterfaces.find(c => c.name === 'NS_TestHud');
  assert.ok(hud, 'Expected NS_TestHud client interface');
  const childNames = (hud.root?.children ?? []).map(c => c.name);
  for (const name of ['panel', 'statusLamp', 'titleText', 'statusText', 'btnSave', 'btnLoad', 'btnClear', 'btnGuard']) {
    assert.ok(childNames.includes(name), `Expected HUD control ${name}`);
  }
});
