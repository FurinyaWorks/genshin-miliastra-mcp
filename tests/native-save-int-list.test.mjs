import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {sha} from '../src/adapter.mjs';
import {Service} from '../src/core.mjs';
import * as saveConfig from '../src/scene/save-config.mjs';
import {copyNativeSaveRegistration} from '../src/scene/native-save-registration.mjs';
import {copyNativeSaveGraph, graphSlot} from '../src/scene/native-save-graph.mjs';
import {buildNativeSaveGraph, nativeSaveBuildMarkers} from '../src/scene/native-save-build.mjs';
import {container, fields, one, replace, wrap} from '../src/scene/wire.mjs';
import {stockSaveBuild, syntheticSaveBuild, ids as singleIntIds} from './fixtures/native-save-build.mjs';
import {nativeSaveConfigFixture} from './fixtures/native-save-config.mjs';
import {
  nativeSaveRegistrationTarget,
  nativeSaveRegistrationWitness,
  nativeSaveRegistrationWitnessIdentity,
} from './fixtures/native-save-registration.mjs';
import {
  createNativeSaveBundle,
  crossLevelIntListSaveBuild,
  intListIds,
  nativeSaveGraphPair,
  nativeSaveIntListConfigFixture,
  nativeSaveIntListRegistrationWitness,
  runSaveCreateTsCode,
  stockIntListSaveBuild,
  syntheticIntListSaveBuild,
  terrainSamplePath,
  unregisteredTargetWithSignals,
} from './fixtures/native-save-int-list.mjs';

const utf8 = new TextDecoder('utf-8', {fatal: true});
const messages = (bytes, tag) => fields(bytes).filter(part => part.id === tag && part.wire === 2).map(part => part.data);
const optionalInt = (bytes, tag) => {
  const part = fields(bytes).find(entry => entry.id === tag && entry.wire === 0);
  return part ? Number(part.value) : 0;
};

// Classifies Get(50)/Set(22) nodes into native-save vs ordinary custom variable nodes using wire markers
// (absent f3, present f10 usingStruct, StructList pin type 26) and extracts pin 3:1 string names.
function inspectCustomVarNodes(graphBytes) {
  const native = [];
  const ordinary = [];
  for (const node of messages(graphBytes, 3)) {
    const generic = one(node, 2);
    const family = Number(one(generic, 5, 0));
    if (family !== 50 && family !== 22) continue;
    const hasConcrete = messages(node, 3).length > 0;
    const hasUsingStruct = messages(node, 10).length > 0;
    const pins = messages(node, 4);
    const hasStructListPin = pins.some(pin => optionalInt(pin, 4) === 26);
    const namePin = pins.find(pin => {
      const idx = one(pin, 1);
      return Number(one(idx, 1, 0)) === 3 && optionalInt(idx, 2) === 1;
    });
    const varName = namePin ? utf8.decode(one(one(one(namePin, 3), 105), 1)) : null;
    const entry = {family, varName, hasConcrete, hasUsingStruct, hasStructListPin};
    if (!hasConcrete && hasUsingStruct && hasStructListPin) native.push(entry);
    else ordinary.push(entry);
  }
  const byKey = (a, b) => a.family - b.family || String(a.varName).localeCompare(String(b.varName));
  return {native: native.sort(byKey), ordinary: ordinary.sort(byKey)};
}

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

// ============================================================================
// 1. save-config.mjs (SSOT slotKey '1_chip_1' + RunSave { data: int[100] } + outerLength 1..200)
// ============================================================================

test('save-config exposes slotKey SSOT and inspects/validates RunSave { data: int[100] } with outerLength 1 and 5', t => {
  assert.equal(saveConfig.nativeSaveSlotKey, '1_chip_1');

  const dir = tempDir(t, 'miliastra-int-list-cfg-');
  const map5 = path.join(dir, 'run-save-5.gil');
  const bytes5 = nativeSaveIntListConfigFixture({outerLength: 5, innerLength: 100});
  fs.writeFileSync(map5, bytes5);

  const inspected5 = saveConfig.inspectSaveConfig({mapPath: map5});
  assert.equal(inspected5.structureStatus, 'observed');
  assert.equal(inspected5.templateStatus, 'observed');
  assert.deepEqual(inspected5.issues, []);
  assert.equal(inspected5.enabledTemplateId, intListIds.template);
  assert.equal(inspected5.structures.length, 1);
  assert.equal(inspected5.structures[0].name, 'RunSave');
  assert.equal(inspected5.structures[0].fields.length, 1);
  assert.equal(inspected5.structures[0].fields[0].name, 'data');
  assert.equal(inspected5.structures[0].fields[0].typeId, 8);
  assert.equal(inspected5.structures[0].fields[0].type, '整数列表');
  assert.equal(inspected5.structures[0].fields[0].defaultStatus, 'observed');
  assert.equal(inspected5.structures[0].fields[0].encodedDefaultLength, 100);
  assert.deepEqual(inspected5.structures[0].fields[0].default, Array(100).fill(0));
  assert.equal(inspected5.templates[0].slotKey, '1_chip_1');
  assert.deepEqual(inspected5.templates[0].entries, [{
    structure: 'RunSave',
    structId: intListIds.structure,
    outerLength: 5,
  }]);
  assert.equal(inspected5.templates[0].totalIntCapacity, 500);

  const validated = saveConfig.validateSaveConfig({
    mapPath: map5,
    expected: {
      structures: [{name: 'RunSave', fields: [{name: 'data', type: '整数列表', default: Array(100).fill(0)}]}],
      template: {name: 'RunSaveTemplate', enabled: true, entries: [{structure: 'RunSave', outerLength: 5}]},
    },
  });
  assert.equal(validated.status, 'verified');
  assert.equal(validated.templates[0].slotKey, '1_chip_1');
  assert.equal(validated.templates[0].totalIntCapacity, 500);

  const map1 = path.join(dir, 'run-save-1.gil');
  fs.writeFileSync(map1, nativeSaveIntListConfigFixture({outerLength: 1, innerLength: 100}));
  const inspected1 = saveConfig.inspectSaveConfig({mapPath: map1});
  assert.equal(inspected1.templates[0].slotKey, '1_chip_1');
  assert.equal(inspected1.templates[0].entries[0].outerLength, 1);
  assert.equal(inspected1.templates[0].totalIntCapacity, 100);

  // Backward compatibility: single-int token: int = 0 still works and reports slotKey SSOT.
  const singlePath = path.join(dir, 'single-int.gil');
  fs.writeFileSync(singlePath, nativeSaveConfigFixture({
    editorVersion: 'CNRELWin7.2.0', readableTemplate: true, integerStructure: true, boundTemplate: true, outerLength: 2,
  }));
  const singleInspected = saveConfig.inspectSaveConfig({mapPath: singlePath});
  assert.equal(singleInspected.templates[0].slotKey, '1_chip_1');
  assert.deepEqual(singleInspected.templates[0].entries, [{structure: 'TestRow', structId: 1077936131, outerLength: 2}]);
});

test('save-config applySaveConfig binds and resizes RunSave { data: int[100] } between outerLength 1 and 5', t => {
  const dir = tempDir(t, 'miliastra-int-list-apply-');
  const mapPath = path.join(dir, 'unbound.gil');
  fs.writeFileSync(mapPath, nativeSaveIntListConfigFixture({boundTemplate: false, outerLength: 1, templateEnabled: false}));
  const before = saveConfig.inspectSaveConfig({mapPath});
  assert.equal(before.templates[0].slotKey, '1_chip_1');
  assert.deepEqual(before.templates[0].entries, []);

  const bound5 = saveConfig.applySaveConfig({
    mapPath,
    testCopyConfirmed: true,
    mapping: {sourceSha256: before.evidence.fileSha256, levelIdentity: before.mapId},
    template: {templateId: intListIds.template, enabled: true, entry: {structId: intListIds.structure, outerLength: 5}},
  }, dir);
  assert.equal(bound5.templates[0].enabled, true);
  assert.equal(bound5.templates[0].slotKey, '1_chip_1');
  assert.deepEqual(bound5.templates[0].entries, [{structure: 'RunSave', structId: intListIds.structure, outerLength: 5}]);
  assert.equal(bound5.templates[0].totalIntCapacity, 500);

  const shrunk1 = saveConfig.applySaveConfig({
    mapPath: bound5.mapPath,
    testCopyConfirmed: true,
    mapping: bound5.mapping,
    template: {templateId: intListIds.template, entry: {structId: intListIds.structure, outerLength: 1}},
    outputName: 'shrunk-1',
  }, dir);
  assert.equal(shrunk1.templates[0].entries[0].outerLength, 1);
  assert.equal(shrunk1.templates[0].totalIntCapacity, 100);
});

test('save-config rejects outerLength > 200, innerLength > 100, and unsupported member types', t => {
  const dir = tempDir(t, 'miliastra-int-list-reject-');

  // outerLength = 201 exceeds platform limit 200.
  const overOuter = path.join(dir, 'over-outer.gil');
  fs.writeFileSync(overOuter, nativeSaveIntListConfigFixture({outerLength: 201, innerLength: 100}));
  const inspectedOverOuter = saveConfig.inspectSaveConfig({mapPath: overOuter});
  assert.equal(inspectedOverOuter.templates[0].entries, null);
  assert.equal(inspectedOverOuter.configurationLimits.outerLength.status, 'exceeds-limit');

  // Applying outerLength = 201 on a valid bound RunSave fails validation.
  const validPath = path.join(dir, 'valid.gil');
  fs.writeFileSync(validPath, nativeSaveIntListConfigFixture({outerLength: 5, innerLength: 100}));
  const valid = saveConfig.inspectSaveConfig({mapPath: validPath});
  assert.throws(() => saveConfig.applySaveConfig({
    mapPath: validPath,
    testCopyConfirmed: true,
    mapping: {sourceSha256: valid.evidence.fileSha256, levelIdentity: valid.mapId},
    template: {templateId: intListIds.template, entry: {structId: intListIds.structure, outerLength: 201}},
  }, dir), {code: 'INVALID_SAVE_CONFIG'});

  // innerLength / encodedDefaultLength = 101 exceeds max 100.
  const overInner = path.join(dir, 'over-inner.gil');
  fs.writeFileSync(overInner, nativeSaveIntListConfigFixture({outerLength: 5, innerLength: 101}));
  assert.equal(saveConfig.inspectSaveConfig({mapPath: overInner}).templates[0].entries, null);

  const overInnerUnbound = path.join(dir, 'over-inner-unbound.gil');
  fs.writeFileSync(overInnerUnbound, nativeSaveIntListConfigFixture({boundTemplate: false, outerLength: 1, innerLength: 101}));
  const overInnerMeta = saveConfig.inspectSaveConfig({mapPath: overInnerUnbound});
  assert.throws(() => saveConfig.applySaveConfig({
    mapPath: overInnerUnbound,
    testCopyConfirmed: true,
    mapping: {sourceSha256: overInnerMeta.evidence.fileSha256, levelIdentity: overInnerMeta.mapId},
    template: {templateId: intListIds.template, entry: {structId: intListIds.structure, outerLength: 5}},
  }, dir), {code: 'SAVE_CONFIG_STRUCTURE_UNSUPPORTED'});

  // validateSaveConfig schema rejects declared innerLength > 100.
  assert.throws(() => saveConfig.validateSaveConfig({
    mapPath: validPath,
    expected: {structures: [{name: 'RunSave', fields: [{name: 'data', type: '整数列表', innerLength: 101}]}]},
  }), {code: 'INVALID_SAVE_CONFIG'});

  // Unsupported single-member type (string, typeId 6) cannot be bound as int or int_list save struct.
  const badTypePath = path.join(dir, 'bad-type.gil');
  fs.writeFileSync(badTypePath, nativeSaveIntListConfigFixture({boundTemplate: false, outerLength: 1, memberTypeId: 6}));
  const badTypeMeta = saveConfig.inspectSaveConfig({mapPath: badTypePath});
  assert.throws(() => saveConfig.applySaveConfig({
    mapPath: badTypePath,
    testCopyConfirmed: true,
    mapping: {sourceSha256: badTypeMeta.evidence.fileSha256, levelIdentity: badTypeMeta.mapId},
    template: {templateId: intListIds.template, entry: {structId: intListIds.structure, outerLength: 1}},
  }, dir), {code: 'SAVE_CONFIG_STRUCTURE_UNSUPPORTED'});
});

// ============================================================================
// 2. native-save-registration.mjs (RunSave int[100] + signal-bearing target)
// ============================================================================

test('native-save-registration copies RunSave { data: int[100] } (outerLength 5) onto an unregistered CN 7.2 target', t => {
  const dir = tempDir(t, 'miliastra-int-list-reg-');
  const targetBytes = fs.readFileSync(terrainSamplePath);
  const donorBytes = nativeSaveIntListRegistrationWitness({outerLength: 5, innerLength: 100});
  const targetPath = path.join(dir, 'target.gil');
  const donorPath = path.join(dir, 'donor.gil');
  fs.writeFileSync(targetPath, targetBytes);
  fs.writeFileSync(donorPath, donorBytes);

  const result = copyNativeSaveRegistration({
    testCopyConfirmed: true,
    target: {mapPath: targetPath, sourceSha256: sha(targetBytes), levelIdentity: intListIds.terrainLevel},
    donor: {mapPath: donorPath, sourceSha256: sha(donorBytes), levelIdentity: intListIds.donorLevel,
      templateId: intListIds.template, structId: intListIds.structure},
  }, dir);

  assert.deepEqual(result.changedRootFields, [6, 10, 31]);
  const readback = saveConfig.inspectSaveConfig({mapPath: result.mapPath});
  assert.equal(readback.mapId, intListIds.terrainLevel);
  assert.equal(readback.structures[0].name, 'RunSave');
  assert.equal(readback.structures[0].fields[0].typeId, 8);
  assert.equal(readback.structures[0].fields[0].encodedDefaultLength, 100);
  assert.equal(readback.templates[0].entries[0].outerLength, 5);
  assert.equal(readback.templates[0].slotKey, '1_chip_1');
  assert.equal(readback.templates[0].totalIntCapacity, 500);

  // Single-int registration copy remains intact.
  const singleDonorBytes = nativeSaveRegistrationWitness({outerLength: 1});
  const singleDonorPath = path.join(dir, 'single-donor.gil');
  fs.writeFileSync(singleDonorPath, singleDonorBytes);
  const singleResult = copyNativeSaveRegistration({
    testCopyConfirmed: true,
    outputName: 'single-reg',
    target: {mapPath: targetPath, sourceSha256: sha(targetBytes), levelIdentity: intListIds.terrainLevel},
    donor: {mapPath: singleDonorPath, sourceSha256: sha(singleDonorBytes), ...nativeSaveRegistrationWitnessIdentity},
  }, dir);
  assert.equal(saveConfig.inspectSaveConfig({mapPath: singleResult.mapPath}).structures[0].fields[0].typeId, 3);
});

test('native-save-registration preserves existing registered signals (f10.f5/f10.f2) on target while transplanting RunSave', t => {
  const dir = tempDir(t, 'miliastra-int-list-reg-signals-');
  const {bytes: targetBytes, signalDefs, signalRegistry} = unregisteredTargetWithSignals();
  const donorBytes = nativeSaveIntListRegistrationWitness({outerLength: 5, innerLength: 100});
  const targetPath = path.join(dir, 'target-with-signals.gil');
  const donorPath = path.join(dir, 'donor.gil');
  fs.writeFileSync(targetPath, targetBytes);
  fs.writeFileSync(donorPath, donorBytes);

  const result = copyNativeSaveRegistration({
    testCopyConfirmed: true,
    target: {mapPath: targetPath, sourceSha256: sha(targetBytes), levelIdentity: intListIds.terrainLevel},
    donor: {mapPath: donorPath, sourceSha256: sha(donorBytes), levelIdentity: intListIds.donorLevel,
      templateId: intListIds.template, structId: intListIds.structure},
  }, dir);

  const afterF10 = fields(one(container(fs.readFileSync(result.mapPath)), 10));
  const afterF2Raw = afterF10.filter(part => part.id === 2).map(part => part.raw);
  const afterF5Raw = afterF10.filter(part => part.id === 5).map(part => part.raw);
  assert.deepEqual(afterF5Raw, signalRegistry);
  for (const sigDef of signalDefs) {
    assert.ok(afterF2Raw.some(raw => raw.equals(sigDef)), 'Existing signal definition in f10.f2 must be preserved.');
  }
  assert.equal(afterF2Raw.length, signalDefs.length + 9);
  const readback = saveConfig.inspectSaveConfig({mapPath: result.mapPath});
  assert.equal(readback.structures[0].name, 'RunSave');
  assert.equal(readback.templates[0].entries[0].outerLength, 5);
});

// ============================================================================
// 3. native-save-graph.mjs (whole-graph copy: 1_chip_1 verification + zero false positives)
// ============================================================================

test('native-save-graph copies a 1_chip_1-bound witness verbatim for both single-int and RunSave { data: int[100] }', t => {
  for (const mode of ['int', 'int_list']) {
    const dir = tempDir(t, `miliastra-int-list-graph-${mode}-`);
    const pair = nativeSaveGraphPair({mode, getSlotKey: '1_chip_1'});
    const mapPath = path.join(dir, 'target.gil');
    const witnessMapPath = path.join(dir, 'witness.gil');
    fs.writeFileSync(mapPath, pair.target);
    fs.writeFileSync(witnessMapPath, pair.witness);

    const out = copyNativeSaveGraph({
      mapPath,
      witnessMapPath,
      sourceSha256: sha(pair.target),
      witnessSha256: sha(pair.witness),
      levelIdentity: pair.levelIdentity,
      graphId: pair.graphId,
      testCopyConfirmed: true,
    }, dir);
    assert.equal(out.verification.status, 'static-readback-verified', mode);
    const copiedGraph = graphSlot(container(fs.readFileSync(out.mapPath)), pair.graphId).bytes;
    assert.deepEqual(copiedGraph, pair.witnessGraph, mode);
    const {native} = inspectCustomVarNodes(copiedGraph);
    assert.deepEqual(native.map(n => [n.family, n.varName]), [[22, '1_chip_1'], [50, '1_chip_1']], mode);
  }
});

test('native-save-graph rejects a witness whose native-save Get(50) or Set(22) pin 3:1 is bound to structure.name', t => {
  const cases = [
    {label: 'int_list Get+Set bound to RunSave', mode: 'int_list', getSlotKey: 'RunSave', setSlotKey: 'RunSave'},
    {label: 'int_list Set-only bound to RunSave', mode: 'int_list', getSlotKey: '1_chip_1', setSlotKey: 'RunSave'},
    {label: 'int Get+Set bound to TestRow', mode: 'int', getSlotKey: 'TestRow', setSlotKey: 'TestRow'},
  ];
  for (const scenario of cases) {
    const dir = tempDir(t, 'miliastra-int-list-graph-bad-');
    const pair = nativeSaveGraphPair(scenario);
    const mapPath = path.join(dir, 'target.gil');
    const witnessMapPath = path.join(dir, 'witness.gil');
    fs.writeFileSync(mapPath, pair.target);
    fs.writeFileSync(witnessMapPath, pair.witness);

    assert.throws(() => copyNativeSaveGraph({
      mapPath,
      witnessMapPath,
      sourceSha256: sha(pair.target),
      witnessSha256: sha(pair.witness),
      levelIdentity: pair.levelIdentity,
      graphId: pair.graphId,
      testCopyConfirmed: true,
    }, dir), {code: 'NATIVE_SAVE_GRAPH_UNSUPPORTED'}, scenario.label);
    assert.equal(fs.existsSync(path.join(dir, 'scenes')), false, scenario.label);
  }
});

test('native-save-graph allows ordinary custom variable Get(50)/Set(22) nodes named score or RunSave alongside 1_chip_1', t => {
  const dir = tempDir(t, 'miliastra-int-list-graph-ord-');
  const pair = nativeSaveGraphPair({
    mode: 'int_list',
    getSlotKey: '1_chip_1',
    includeOrdinaryCustomVars: true,
    ordinaryVarNames: ['score', 'RunSave'],
  });
  const mapPath = path.join(dir, 'target.gil');
  const witnessMapPath = path.join(dir, 'witness.gil');
  fs.writeFileSync(mapPath, pair.target);
  fs.writeFileSync(witnessMapPath, pair.witness);

  const out = copyNativeSaveGraph({
    mapPath,
    witnessMapPath,
    sourceSha256: sha(pair.target),
    witnessSha256: sha(pair.witness),
    levelIdentity: pair.levelIdentity,
    graphId: pair.graphId,
    testCopyConfirmed: true,
  }, dir);
  const copiedGraph = graphSlot(container(fs.readFileSync(out.mapPath)), pair.graphId).bytes;
  const {native, ordinary} = inspectCustomVarNodes(copiedGraph);
  assert.deepEqual(native.map(n => [n.family, n.varName]), [[22, '1_chip_1'], [50, '1_chip_1']]);
  assert.deepEqual(ordinary.map(n => [n.family, n.varName]), [
    [22, 'RunSave'], [22, 'score'], [50, 'RunSave'], [50, 'score'],
  ]);
});

// ============================================================================
// 4. native-save-build.mjs (1_chip_1 rebind + int_list lowering + multi-row + clear)
// ============================================================================

test('native-save-build rebinds native-save Get(50) and Set(22) pin 3:1 to 1_chip_1 even from legacy structure.name witness', t => {
  // Single-int legacy witness (pin 3:1 = 'TestRow') MUST emit '1_chip_1' on built graph.
  const dir1 = tempDir(t, 'miliastra-rebind-int-');
  const source1 = syntheticSaveBuild();
  const map1 = path.join(dir1, 'target.gil');
  fs.writeFileSync(map1, source1);
  const built1 = buildNativeSaveGraph({
    mapPath: map1,
    witnessMapPath: map1,
    sourceSha256: sha(source1),
    witnessSha256: sha(source1),
    levelIdentity: singleIntIds.level,
    graphId: singleIntIds.target,
    witnessGraphId: singleIntIds.witness,
    binding: {templateId: singleIntIds.template, structId: singleIntIds.structure, member: 'value'},
    ...stockSaveBuild(),
  }, dir1);
  const graph1 = graphSlot(container(fs.readFileSync(built1.mapPath)), singleIntIds.target).bytes;
  const vars1 = inspectCustomVarNodes(graph1);
  assert.deepEqual(vars1.native.map(n => [n.family, n.varName]), [[22, '1_chip_1'], [50, '1_chip_1']]);

  // RunSave int_list legacy witness (pin 3:1 = 'RunSave') with ordinary custom vars ('score', 'RunSave') in stock program.
  const dir2 = tempDir(t, 'miliastra-rebind-int-list-');
  const source2 = syntheticIntListSaveBuild({outerLength: 5, witnessSlotKey: 'RunSave'});
  const map2 = path.join(dir2, 'target.gil');
  fs.writeFileSync(map2, source2);
  const built2 = buildNativeSaveGraph({
    mapPath: map2,
    witnessMapPath: map2,
    sourceSha256: sha(source2),
    witnessSha256: sha(source2),
    levelIdentity: intListIds.level,
    graphId: intListIds.targetGraph,
    witnessGraphId: intListIds.witnessGraph,
    binding: {templateId: intListIds.template, structId: intListIds.structure, member: 'data'},
    ...stockIntListSaveBuild({readRows: [0], writeCount: 2, includeClear: false, includeOrdinaryCustomVars: true}),
  }, dir2);
  const graph2 = graphSlot(container(fs.readFileSync(built2.mapPath)), intListIds.targetGraph).bytes;
  const vars2 = inspectCustomVarNodes(graph2);
  assert.deepEqual(vars2.native.map(n => [n.family, n.varName]), [[22, '1_chip_1'], [50, '1_chip_1']]);
  assert.deepEqual(vars2.ordinary.map(n => [n.family, n.varName]), [
    [22, 'RunSave'], [22, 'score'], [50, 'RunSave'], [50, 'score'],
  ]);
});

test('native-save-build lowers RunSave { data: int[100] } (outerLength 5) multi-row read, 5-row write, and empty-list clear cross-level', t => {
  const dir = tempDir(t, 'miliastra-int-list-build-');
  const {target, witness, witnessLevelIdentity} = crossLevelIntListSaveBuild({
    targetLength: 5,
    witnessLength: 1,
    witnessSlotKey: '1_chip_1',
  });
  const mapPath = path.join(dir, 'target.gil');
  const witnessMapPath = path.join(dir, 'witness.gil');
  fs.writeFileSync(mapPath, target);
  fs.writeFileSync(witnessMapPath, witness);

  const built = buildNativeSaveGraph({
    mapPath,
    witnessMapPath,
    sourceSha256: sha(target),
    witnessSha256: sha(witness),
    levelIdentity: intListIds.level,
    witnessLevelIdentity,
    graphId: intListIds.targetGraph,
    witnessGraphId: intListIds.witnessGraph,
    binding: {templateId: intListIds.template, structId: intListIds.structure, member: 'data'},
    ...stockIntListSaveBuild({readRows: [0, 4], writeCount: 5, includeClear: true, includeOrdinaryCustomVars: true}),
  }, dir);

  assert.equal(built.verification.status, 'static-readback-verified');
  assert.equal(built.member, 'data');
  assert.equal(built.witnessLevelIdentity, witnessLevelIdentity);
  const emitted = graphSlot(container(fs.readFileSync(built.mapPath)), intListIds.targetGraph).bytes;
  for (const marker of Object.values(nativeSaveBuildMarkers)) {
    assert.equal(emitted.includes(Buffer.from(marker)), false, `Leaked marker ${marker}`);
  }
  const {native, ordinary} = inspectCustomVarNodes(emitted);
  // 1 native Get(50) + 2 native Set(22) (multi-row write + empty clear), all bound to 1_chip_1.
  assert.equal(native.filter(n => n.family === 50).length, 1);
  assert.equal(native.filter(n => n.family === 22).length, 2);
  assert.ok(native.every(n => n.varName === '1_chip_1'));
  assert.deepEqual(ordinary.map(n => [n.family, n.varName]), [
    [22, 'RunSave'], [22, 'score'], [50, 'RunSave'], [50, 'score'],
  ]);
  const graphNodes = messages(emitted, 3);
  const byFamily = family => graphNodes.filter(node => Number(one(one(node, 2), 5, 0)) === family);
  assert.equal(byFamily(intListIds.assemble).length, 5, 'Expected 5 assemble nodes for 5-row write.');
  assert.equal(byFamily(intListIds.split).length, 2, 'Expected 2 split nodes for reading rows 0 and 4.');
  assert.equal(byFamily(128).filter(node => messages(node, 10).length > 0).length, 2, 'Expected 2 native list-index (128) nodes for rows 0 and 4.');
  // Emitted 5-row write assembly_list (169) must carry canonical pin 3:0 = 5 before 3:1 matching official CN 7.2 handcfg.gil wire bytes.
  const nativeAssembles = byFamily(169).filter(node => messages(node, 10).length > 0);
  assert.equal(nativeAssembles.length, 1, 'Expected 1 native assembly_list (169) node for 5-row write.');
  const assemblePins = messages(nativeAssembles[0], 4);
  const pinKey = pin => {
    const idx = one(pin, 1);
    return `${Number(one(idx, 1, 0))}:${optionalInt(idx, 2)}`;
  };
  assert.equal(pinKey(assemblePins[0]), '3:0', 'Inserted pin 3:0 must precede 3:1 on emitted 169 node.');
  assert.equal(pinKey(assemblePins[1]), '3:1', 'Pin 3:1 must immediately follow pin 3:0 on emitted 169 node.');
  assert.equal(optionalInt(assemblePins[0], 4), 3, 'Pin 3:0 must have int32 var type 3.');
  assert.equal(messages(assemblePins[0], 5).length, 0, 'Pin 3:0 must be an unconnected literal.');
  assert.equal(optionalInt(one(one(assemblePins[0], 3), 102), 1), 5, 'Pin 3:0 must encode element count 5.');
  assert.equal(assemblePins[0].toString('hex'), '0a020803120208031a0d0802100122020801b2060208052003',
    'Inserted pin 3:0 must match official handcfg.gil node 169 count=5 wire encoding byte-for-byte.');
  // At least one Set(22) (the clear node) must write an empty StructList (pin 3:2 unconnected).
  const nativeSets = byFamily(22).filter(node => messages(node, 10).length > 0);
  assert.ok(nativeSets.some(node => {
    const valPin = messages(node, 4).find(pin => {
      const idx = one(pin, 1);
      return Number(one(idx, 1, 0)) === 3 && optionalInt(idx, 2) === 2;
    });
    return valPin && optionalInt(valPin, 4) === 26 && messages(valPin, 5).length === 0;
  }), 'Expected a clear Set(22) writing an empty StructList with unconnected pin 3:2.');

  // Cross-level witness ID leakage check still rejects foreign witness IDs on RunSave.
  const leaked = crossLevelIntListSaveBuild({targetLength: 5, witnessLength: 5, foreignId: intListIds.witnessGraph});
  const leakWitnessPath = path.join(dir, 'leaked-witness.gil');
  fs.writeFileSync(leakWitnessPath, leaked.witness);
  assert.throws(() => buildNativeSaveGraph({
    mapPath,
    witnessMapPath: leakWitnessPath,
    sourceSha256: sha(target),
    witnessSha256: sha(leaked.witness),
    levelIdentity: intListIds.level,
    witnessLevelIdentity: leaked.witnessLevelIdentity,
    graphId: intListIds.targetGraph,
    witnessGraphId: intListIds.witnessGraph,
    binding: {templateId: intListIds.template, structId: intListIds.structure, member: 'data'},
    ...stockIntListSaveBuild({readRows: [0], writeCount: 1, includeClear: false}),
  }, dir), {code: 'NATIVE_SAVE_BUILD_WITNESS_REFERENCE'});
});

test('native-save-build handles witness 169 pin 3:0 = 1 (updates to 5 on 5-row write, 1 on 1-row write, works without 3:0 on 1-row write, rejects invalid 3:0)', t => {
  const dir = tempDir(t, 'miliastra-int-list-count-pin-');
  const pinKey = pin => {
    const idx = one(pin, 1);
    return `${Number(one(idx, 1, 0))}:${optionalInt(idx, 2)}`;
  };
  const readNative169Pins = mapFile => {
    const emitted = graphSlot(container(fs.readFileSync(mapFile)), intListIds.targetGraph).bytes;
    const nodes169 = messages(emitted, 3).filter(node =>
      Number(one(one(node, 2), 5, 0)) === 169 && messages(node, 10).length > 0);
    assert.equal(nodes169.length, 1);
    return messages(nodes169[0], 4);
  };

  // Witness with pin 3:0 = 1 -> 5-row write updates pin 3:0 to 5.
  const withCount5 = syntheticIntListSaveBuild({outerLength: 5, witnessSlotKey: '1_chip_1', includeListCountPin: true, listCountPinValue: 1});
  const mapWithCount = path.join(dir, 'with-count.gil');
  fs.writeFileSync(mapWithCount, withCount5);
  const built5 = buildNativeSaveGraph({
    mapPath: mapWithCount,
    witnessMapPath: mapWithCount,
    sourceSha256: sha(withCount5),
    witnessSha256: sha(withCount5),
    levelIdentity: intListIds.level,
    graphId: intListIds.targetGraph,
    witnessGraphId: intListIds.witnessGraph,
    binding: {templateId: intListIds.template, structId: intListIds.structure, member: 'data'},
    outputName: 'rows-5-with-count',
    ...stockIntListSaveBuild({readRows: [0], writeCount: 5, includeClear: false}),
  }, dir);
  const pins5 = readNative169Pins(built5.mapPath);
  assert.equal(pinKey(pins5[0]), '3:0');
  assert.equal(pinKey(pins5[1]), '3:1');
  assert.equal(optionalInt(pins5[0], 4), 3);
  assert.equal(messages(pins5[0], 5).length, 0);
  assert.equal(optionalInt(one(one(pins5[0], 3), 102), 1), 5);

  // Witness with pin 3:0 = 1 -> 1-row write keeps pin 3:0 = 1.
  const built1With = buildNativeSaveGraph({
    mapPath: mapWithCount,
    witnessMapPath: mapWithCount,
    sourceSha256: sha(withCount5),
    witnessSha256: sha(withCount5),
    levelIdentity: intListIds.level,
    graphId: intListIds.targetGraph,
    witnessGraphId: intListIds.witnessGraph,
    binding: {templateId: intListIds.template, structId: intListIds.structure, member: 'data'},
    outputName: 'rows-1-with-count',
    ...stockIntListSaveBuild({readRows: [0], writeCount: 1, includeClear: false}),
  }, dir);
  const pins1With = readNative169Pins(built1With.mapPath);
  assert.equal(pinKey(pins1With[0]), '3:0');
  assert.equal(optionalInt(one(one(pins1With[0], 3), 102), 1), 1);

  // Witness without pin 3:0 -> 1-row write succeeds without requiring pin 3:0.
  const withoutCount = syntheticIntListSaveBuild({outerLength: 5, witnessSlotKey: '1_chip_1', includeListCountPin: false});
  const mapWithoutCount = path.join(dir, 'without-count.gil');
  fs.writeFileSync(mapWithoutCount, withoutCount);
  const built1Without = buildNativeSaveGraph({
    mapPath: mapWithoutCount,
    witnessMapPath: mapWithoutCount,
    sourceSha256: sha(withoutCount),
    witnessSha256: sha(withoutCount),
    levelIdentity: intListIds.level,
    graphId: intListIds.targetGraph,
    witnessGraphId: intListIds.witnessGraph,
    binding: {templateId: intListIds.template, structId: intListIds.structure, member: 'data'},
    outputName: 'rows-1-without-count',
    ...stockIntListSaveBuild({readRows: [0], writeCount: 1, includeClear: false}),
  }, dir);
  const pins1Without = readNative169Pins(built1Without.mapPath);
  assert.equal(pinKey(pins1Without[0]), '3:1');

  // Witness with mismatched pin 3:0 = 2 (while only 3:1 is populated) must fail closed.
  const badCount = syntheticIntListSaveBuild({outerLength: 5, witnessSlotKey: '1_chip_1', includeListCountPin: true, listCountPinValue: 2});
  const mapBadCount = path.join(dir, 'bad-count.gil');
  fs.writeFileSync(mapBadCount, badCount);
  assert.throws(() => buildNativeSaveGraph({
    mapPath: mapBadCount,
    witnessMapPath: mapBadCount,
    sourceSha256: sha(badCount),
    witnessSha256: sha(badCount),
    levelIdentity: intListIds.level,
    graphId: intListIds.targetGraph,
    witnessGraphId: intListIds.witnessGraph,
    binding: {templateId: intListIds.template, structId: intListIds.structure, member: 'data'},
    ...stockIntListSaveBuild({readRows: [0], writeCount: 1, includeClear: false}),
  }, dir), {code: 'NATIVE_SAVE_BUILD_UNSUPPORTED'});
});

test('native-save-build rejects mutated emptyLocalVariableList passed to __MCP_NATIVE_SAVE_WRITE__ instead of misclassifying as clear', async t => {
  const dir = tempDir(t, 'miliastra-int-list-mutated-clear-');
  const source = syntheticIntListSaveBuild({outerLength: 5, witnessSlotKey: '1_chip_1'});
  const mapPath = path.join(dir, 'target.gil');
  fs.writeFileSync(mapPath, source);

  const code = `import { g } from 'genshin-ts/runtime/core';
g.server({ id: ${intListIds.targetGraph}, name: '_GSTS_RunSaveIntList' })
  .on('whenUiControlGroupIsTriggered', (event, f) => {
    const player = event.eventSourceEntity;
    const rows = f.getCustomVariable(player, '__MCP_NATIVE_SAVE_READ__').asDict('int', 'int_list');
    if (f.queryDictionarySLength(rows) > 0n) {
      const row0 = f.queryDictionaryValueByKey(rows, 0n);
      f.printString(f.dataTypeConversion(f.getCorrespondingValueFromList(row0, 0n), 'str'));
    }
    const c0 = f.emptyLocalVariableList('int');
    f.insertValueIntoList(c0.value, 0n, 42n);
    f.setCustomVariable(player, '__MCP_NATIVE_SAVE_WRITE__', c0.value, false);
  });`;

  const service = new Service({workspace: dir, saveRoots: [dir], allowLive: false});
  await assert.rejects(() => service.buildNativeSaveGraph({
    protocol: 'native-save-v1',
    testCopyConfirmed: true,
    mapPath,
    witnessMapPath: mapPath,
    sourceSha256: sha(source),
    witnessSha256: sha(source),
    levelIdentity: intListIds.level,
    graphId: intListIds.targetGraph,
    witnessGraphId: intListIds.witnessGraph,
    binding: {templateId: intListIds.template, structId: intListIds.structure, member: 'data'},
    code,
  }), {code: 'NATIVE_SAVE_BUILD_INVALID_STOCK'});
  assert.equal(fs.existsSync(path.join(dir, 'scenes')), false);
});

test('native-save-build enforces guarded-read and outerLength bounds for multi-row RunSave reads and writes', t => {
  const dir = tempDir(t, 'miliastra-int-list-guards-');
  const source = syntheticIntListSaveBuild({outerLength: 5, witnessSlotKey: '1_chip_1'});
  const mapPath = path.join(dir, 'target.gil');
  fs.writeFileSync(mapPath, source);
  const baseArgs = {
    mapPath,
    witnessMapPath: mapPath,
    sourceSha256: sha(source),
    witnessSha256: sha(source),
    levelIdentity: intListIds.level,
    graphId: intListIds.targetGraph,
    witnessGraphId: intListIds.witnessGraph,
    binding: {templateId: intListIds.template, structId: intListIds.structure, member: 'data'},
  };

  // Reading row 4 guarded only by rowCount > 0 (insufficient for index 4) must be rejected.
  assert.throws(() => buildNativeSaveGraph({
    ...baseArgs,
    ...stockIntListSaveBuild({readRows: [4], guardThresholds: [0], guarded: true, writeCount: 1, includeClear: false}),
  }, dir), {code: 'NATIVE_SAVE_BUILD_UNGUARDED_READ'});

  // Completely unguarded read of row 4 must be rejected.
  assert.throws(() => buildNativeSaveGraph({
    ...baseArgs,
    ...stockIntListSaveBuild({readRows: [4], guarded: false, writeCount: 1, includeClear: false}),
  }, dir), {code: 'NATIVE_SAVE_BUILD_UNGUARDED_READ'});

  // Reading row 5 when outerLength = 5 (valid indices 0..4) must be rejected.
  assert.throws(() => buildNativeSaveGraph({
    ...baseArgs,
    ...stockIntListSaveBuild({readRows: [5], guardThresholds: [5], guarded: true, writeCount: 1, includeClear: false}),
  }, dir), {code: 'NATIVE_SAVE_BUILD_INVALID_STOCK'});

  // Writing 6 rows when outerLength = 5 must be rejected.
  assert.throws(() => buildNativeSaveGraph({
    ...baseArgs,
    ...stockIntListSaveBuild({readRows: [0], writeCount: 6, includeClear: false}),
  }, dir), {code: 'NATIVE_SAVE_BUILD_INVALID_STOCK'});

  assert.equal(fs.existsSync(path.join(dir, 'scenes')), false);
});

// ============================================================================
// 5. native-save-create.mjs (one-call end-to-end RunSave { data: int[100] } + single-int)
// ============================================================================

test('native-save-create succeeds one-call with RunSave { data: int[100] } (outerLength 5, slotKey 1_chip_1) and keeps single-int intact', async t => {
  for (const mode of ['int_list', 'int']) {
    const dir = tempDir(t, `miliastra-int-list-create-${mode}-`);
    const bundle = createNativeSaveBundle({mode, outerLength: mode === 'int_list' ? 5 : 1, witnessSlotKey: '1_chip_1'});
    const targetPath = path.join(dir, 'target.gil');
    const donorPath = path.join(dir, 'donor.gil');
    const witnessPath = path.join(dir, 'witness.gil');
    fs.writeFileSync(targetPath, bundle.target);
    fs.writeFileSync(donorPath, bundle.donor);
    fs.writeFileSync(witnessPath, bundle.witness);

    const service = new Service({workspace: dir, saveRoots: [], allowLive: false});
    const created = await service.createNativeSave({
      target: {mapPath: targetPath, sourceSha256: sha(bundle.target), levelIdentity: bundle.targetLevelIdentity},
      donor: {mapPath: donorPath, sourceSha256: sha(bundle.donor), ...bundle.donorIdentity},
      witness: {mapPath: witnessPath, sourceSha256: sha(bundle.witness), ...bundle.witnessIdentity},
      member: bundle.member,
      playerGraph: {name: mode === 'int_list' ? '_GSTS_RunSaveOneCall' : '_GSTS_SingleIntOneCall', code: runSaveCreateTsCode({mode})},
      testCopyConfirmed: true,
    });

    assert.equal(created.verification.status, 'static-readback-verified', mode);
    assert.equal(created.member, bundle.member, mode);
    assert.equal(created.template.slotKey, '1_chip_1', mode);
    assert.equal(created.template.entries[0].outerLength, mode === 'int_list' ? 5 : 1, mode);
    if (mode === 'int_list') {
      assert.equal(created.template.totalIntCapacity, 500);
    }

    const emitted = graphSlot(container(fs.readFileSync(created.mapPath)), created.graphId).bytes;
    const {native, ordinary} = inspectCustomVarNodes(emitted);
    assert.ok(native.length >= 2, mode);
    assert.ok(native.every(n => n.varName === '1_chip_1'), `${mode}: every native Get/Set must bind pin 3:1 to 1_chip_1`);
    if (mode === 'int_list') {
      assert.deepEqual(ordinary.map(n => [n.family, n.varName]), [[22, 'score'], [50, 'score']]);
    }
  }
});
