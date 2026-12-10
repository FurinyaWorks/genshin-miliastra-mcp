import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {sha} from '../../src/adapter.mjs';
import {Service} from '../../src/core.mjs';
import {addGraph, addSignal, clientScriptSignalHeads, listSignals, signalType} from '../../src/scene-save.mjs';
import {graphSlot, readLevel} from '../../src/scene/native-save-graph.mjs';
import {inspectAchievementBytes} from '../../src/scene/achievements.mjs';
import {container, field, fields, one, replace, wrap} from '../../src/scene/wire.mjs';
import {invokeTool, toolRegistry} from '../../src/tool-registry.mjs';
import {crossLevelSaveBuild, ids, runSaveWitnessGraph, targetName} from '../fixtures/native-save-build.mjs';
import {
  nativeSaveRegistrationTarget,
  nativeSaveRegistrationWitness,
  nativeSaveRegistrationWitnessIdentity,
} from '../fixtures/native-save-registration.mjs';

const name = 'scene_create_native_save';
const code = `import {g} from 'genshin-ts/runtime/core';
g.server({id: __MCP_GRAPH_ID__, name: __MCP_GRAPH_NAME__});`;

function setup(t) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'miliastra-native-create-host-'));
  t.after(() => fs.rmSync(workspace, {recursive: true, force: true}));
  const candidateFiles = () => fs.readdirSync(workspace, {recursive: true}).filter(entry => entry.endsWith('.gil')).sort();
  const add = (name, bytes, info) => {
    const mapPath = path.join(workspace, name + '.gil');
    fs.writeFileSync(mapPath, bytes);
    return {mapPath, sourceSha256: sha(bytes), ...info};
  };
  const {target: registered, witness, witnessLevelIdentity} = crossLevelSaveBuild();
  const args = {
    target: add('target', fs.readFileSync(nativeSaveRegistrationTarget), {levelIdentity: '1073742706'}),
    donor: add('registration', nativeSaveRegistrationWitness(), nativeSaveRegistrationWitnessIdentity),
    witness: add('witness', witness, {levelIdentity: witnessLevelIdentity, graphId: ids.witness}),
    member: 'token', playerGraph: {name: '_GSTS_OneCallHost', code},
    button: {name: 'WriteNative101', key: 7, position: [0, -180]}, testCopyConfirmed: true,
  };
  const service = new Service({workspace, saveRoots: [], allowLive: false});
  const tool = toolRegistry(service).find(tool => tool.name === name);
  const scratchEntries = () => fs.readdirSync(workspace).filter(entry => entry.startsWith('.native-save-create-'));
  return {args, service, tool, candidateFiles, scratchEntries, add, registered};
}

test('MCP accepts pinned target, registration, and graph inputs and rejects incompatible argument shapes', t => {
  const {args, tool} = setup(t);
  assert.equal(tool.readOnly, false);
  assert.deepEqual(tool.schema.parse(args), args);
  const {button, ...withoutButton} = args;
  assert.deepEqual(tool.schema.parse(withoutButton), withoutButton);
  for (const override of [
    {testCopyConfirmed: false}, {compiledGia: 'base64'}, {compiledIr: '{}'},
    {target: {...args.target, levelIdentity: 1073742706}},
    {donor: {...args.donor, sourceSha256: 'stale'}},
    {witness: {...args.witness, graphId: 0}},
    {playerGraph: {...args.playerGraph, name: '../unsafe'}},
    {button: {...button, position: [0, -451]}},
  ]) assert.equal(tool.schema.safeParse({...args, ...override}).success, false);
});

test('MCP rejects stale or mismatched identities and outside sources without publishing a candidate', async t => {
  const {args, tool, candidateFiles} = setup(t);
  const initial = candidateFiles();
  for (const role of ['target', 'donor', 'witness']) {
    for (const [overrides, code] of [
      [{sourceSha256: '0'.repeat(64)}, 'NATIVE_SAVE_CREATE_INPUT_CHANGED'],
      [{levelIdentity: '1073743199'}, 'NATIVE_SAVE_CREATE_LEVEL_MISMATCH'],
      [{mapPath: nativeSaveRegistrationTarget}, 'PATH_OUTSIDE_ROOTS'],
    ]) {
      const failure = await invokeTool(tool, {...args, [role]: {...args[role], ...overrides}});
      assert.equal(failure.structuredContent.error.code, code, role);
      assert.equal(failure.structuredContent.error.details.compositionStage, 'input');
      assert.deepEqual(candidateFiles(), initial);
    }
    assert.equal(sha(fs.readFileSync(args[role].mapPath)), args[role].sourceSha256);
  }
});

test('reserved graph metadata must occur in the matching imported server builder options', async t => {
  const {args, tool, candidateFiles, scratchEntries} = setup(t);
  const initial = candidateFiles();
  for (const source of [
    code.replace('__MCP_GRAPH_ID__', '1073741826'),
    code.replace('__MCP_GRAPH_NAME__', '"__MCP_GRAPH_NAME__"'),
    code + '\nconst duplicate = __MCP_GRAPH_ID__;',
    code.replace('genshin-ts/runtime/core', './some-other-builder'),
  ]) {
    const failure = await invokeTool(tool, {...args, playerGraph: {...args.playerGraph, code: source}});
    assert.equal(failure.structuredContent.error.code, 'NATIVE_SAVE_CREATE_SOURCE_UNSUPPORTED');
    assert.equal(failure.structuredContent.error.details.compositionStage, 'graph-source');
    assert.deepEqual(candidateFiles(), initial);
    assert.deepEqual(scratchEntries(), []);
  }
});

test('the direct service checks copy confirmation and the MCP call cannot replace an existing registration', async t => {
  const {args, service, tool, candidateFiles, scratchEntries, add, registered} = setup(t);
  const {testCopyConfirmed, ...unconfirmed} = args;
  await assert.rejects(service.createNativeSave(unconfirmed), {code: 'INVALID_ARGUMENT'});
  const target = add('already-registered', registered, {levelIdentity: ids.level});
  const initial = candidateFiles();
  const failure = await invokeTool(tool, {...args, target});
  assert.equal(failure.structuredContent.error.code, 'NATIVE_SAVE_REGISTRATION_TARGET_OCCUPIED');
  assert.equal(failure.structuredContent.error.details.compositionStage, 'registration');
  assert.deepEqual(candidateFiles(), initial);
  assert.deepEqual(scratchEntries(), []);
  assert.equal(sha(fs.readFileSync(target.mapPath)), target.sourceSha256);
});

function withAchievementBindings(args) {
  const achievementBindings = {sourceSha256: args.target.sourceSha256, levelIdentity: args.target.levelIdentity,
    configVersion: 'probe-v1', serials: [{key: 'probe.first', serial: 2}]};
  const playerGraph = {...args.playerGraph, code: `import {g} from 'genshin-ts/runtime/core';
g.server({id: __MCP_GRAPH_ID__, name: __MCP_GRAPH_NAME__}).on('whenEntityIsCreated', (event, f) => {
  f.setAchievementProgressTally(event.eventSourceEntity, achievementSerial('probe.first'), 1n);
});`};
  return {...args, playerGraph, achievementBindings};
}

test('MCP native create anchors ordinary achievement bindings to the original target and rejects invalid mappings', async t => {
  const {args, tool, candidateFiles, scratchEntries} = setup(t);
  const request = withAchievementBindings(args);
  const {achievementBindings} = request;
  assert.deepEqual(tool.schema.parse(request), request);
  assert.equal(tool.schema.safeParse({...request, achievementBindings: {...achievementBindings, unchecked: true}}).success, false);
  const initial = candidateFiles();
  for (const [bindings, error] of [
    [{...achievementBindings, sourceSha256: args.donor.sourceSha256}, 'ACHIEVEMENT_SOURCE_CHANGED'],
    [{...achievementBindings, levelIdentity: args.witness.levelIdentity}, 'ACHIEVEMENT_LEVEL_MISMATCH'],
    [{...achievementBindings, serials: [{key: 'probe.other', serial: 2}]}, 'ACHIEVEMENT_BINDING_UNKNOWN_KEY'],
    [{...achievementBindings, serials: [{key: 'probe.first', serial: 917}]}, 'ACHIEVEMENT_BINDING_UNREGISTERED_SERIAL'],
  ]) {
    const response = await invokeTool(tool, {...request, achievementBindings: bindings});
    assert.equal(response.structuredContent.error.code, error);
    assert.equal(response.structuredContent.error.details.compositionStage,
      error === 'ACHIEVEMENT_BINDING_UNKNOWN_KEY' ? 'graph-build' : 'achievement-bindings');
    assert.deepEqual(candidateFiles(), initial);
    assert.deepEqual(scratchEntries(), []);
  }
  for (const {mapPath, sourceSha256} of [args.target, args.donor, args.witness]) assert.equal(sha(fs.readFileSync(mapPath)), sourceSha256);
});

test('MCP native create rejects a changed staged achievement domain even when the ordinary serials still decode', async t => {
  const {args, tool, candidateFiles, scratchEntries} = setup(t);
  const initial = candidateFiles();
  const write = fs.writeFileSync;
  const workspace = path.dirname(args.target.mapPath);
  let changedStage = false;
  t.mock.method(fs, 'writeFileSync', (filename, bytes, options) => {
    if (typeof filename === 'string' && filename.startsWith(workspace + path.sep) && path.basename(filename) === 'mounted.gil') {
      const payload = container(bytes);
      const updated = Buffer.concat([one(payload, 25), field(777, 0, 1)]);
      const modified = wrap(bytes, replace(payload, 25, 2, updated));
      assert.deepEqual(inspectAchievementBytes(filename, modified).configuration, inspectAchievementBytes(filename, bytes).configuration);
      changedStage = true;
      return write(filename, modified, options);
    }
    return write(filename, bytes, options);
  });
  const response = await invokeTool(tool, withAchievementBindings(args));
  assert.equal(changedStage, true);
  assert.equal(response.structuredContent.error.code, 'NATIVE_SAVE_CREATE_READBACK_MISMATCH');
  assert.equal(response.structuredContent.error.details.compositionStage, 'achievement-bindings');
  assert.deepEqual(candidateFiles(), initial);
  assert.deepEqual(scratchEntries(), []);
});

test('MCP native create composes a guarded RunSave whole-list graph with the existing compiler', async t => {
  const {args, tool, add, scratchEntries} = setup(t);
  const workspace = path.dirname(args.target.mapPath);
  const donor = add('list-registration', nativeSaveRegistrationWitness({integerListStructure: true, listDefault: [0, 0]}),
    nativeSaveRegistrationWitnessIdentity);
  const mounted = addGraph({mapPath: donor.mapPath, name: 'TypedListWitness', attachToPrefab: 'player',
    outputName: 'witness-mounted'}, workspace);
  const bytes = fs.readFileSync(mounted.mapPath);
  const slot = graphSlot(readLevel(bytes).payload, mounted.graphId);
  const witness = add('list-witness', wrap(bytes, slot.withGraph(runSaveWitnessGraph(slot.header, slot.name))), {
    levelIdentity: donor.levelIdentity, graphId: mounted.graphId,
  });
  const playerGraph = {...args.playerGraph, code: `import {g} from 'genshin-ts/runtime/core';
g.server({id: __MCP_GRAPH_ID__, name: __MCP_GRAPH_NAME__}).on('whenUiControlGroupIsTriggered', (event, f) => {
  const player = event.eventSourceEntity;
  f.setCustomVariable(player, '__MCP_NATIVE_SAVE_WRITE__', [event.uiControlGroupIndex, -17n], false);
  const rows = f.getCustomVariable(player, '__MCP_NATIVE_SAVE_ROW_COUNT__').asType('int_list');
  if (f.getListLength(rows) > 0n) {
    const data = f.getCustomVariable(player, '__MCP_NATIVE_SAVE_READ__').asType('int_list');
    f.printString(f.dataTypeConversion(f.getListLength(data), 'str'));
  }
  f.setAchievementProgressTally(player, achievementSerial('probe.first'), 1n);
});`};
  const {achievementBindings} = withAchievementBindings(args);
  const result = await invokeTool(tool, {...args, donor, witness, member: 'data', playerGraph, achievementBindings});
  assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent));
  assert.deepEqual(result.structuredContent.nativeSaveSlot,{
    templateId: donor.templateId, structId: donor.structId, slotKey: '1_chip_1', outerLength: 1,
  });
  assert.equal(result.structuredContent.verification.runtime, 'unknown');
  assert.equal(result.structuredContent.achievementBindingVerification.status, 'static-readback-verified');
  assert.equal(sha(fs.readFileSync(result.structuredContent.mapPath)), result.structuredContent.outputSha256);
  assert.deepEqual(scratchEntries(), []);
});

const dataSignals = [
  {name: 'NativeWrite', parameters: [{name: 'data', type: 'integerList'}]},
  {name: 'NativeStored', parameters: [{name: 'data', type: 'integerList'}]},
];

function signalledRunSaveSource(id, name) {
  return `import {g, defineSignal} from 'genshin-ts/runtime/core';
const Write = defineSignal('NativeWrite', [['data', 'int_list']] as const);
const Stored = defineSignal('NativeStored', [['data', 'int_list']] as const);
const Ack = defineSignal('client:NativeStored', [['player', 'entity'], ['data', 'int_list']] as const);
g.server({id: ${id}, name: ${name}}).onSignal(Write, (event, f) => {
  const player = event.signalSourceEntity;
  f.setCustomVariable(player, '__MCP_NATIVE_SAVE_WRITE__', event.params.data, false);
  const rows = f.getCustomVariable(player, '__MCP_NATIVE_SAVE_ROW_COUNT__').asType('int_list');
  if (f.getListLength(rows) === 1n) {
    const data = f.getCustomVariable(player, '__MCP_NATIVE_SAVE_READ__').asType('int_list');
    f.sendSignal(Stored, data);
    f.sendSignal(Ack, player, data);
  }
});`;
}

function registeredRunSave(t, changeDefinition = bytes => bytes) {
  const {args, service, add} = setup(t);
  const workspace = path.dirname(args.target.mapPath);
  const {target, witness, witnessLevelIdentity} = crossLevelSaveBuild({
    integerListStructure: true, targetLength: 1, witnessLength: 1,
  });
  const registered = (name, bytes) => {
    const seed = add(name, bytes);
    const mapPath = dataSignals.reduce((file, signal) =>
      addSignal({mapPath: file, ...signal}, workspace).mapPath, seed.mapPath);
    return add(name + '-registered', changeDefinition(fs.readFileSync(mapPath)));
  };
  const targetInput = registered('signal-target', target);
  const witnessInput = registered('signal-witness', witness);
  return {service, request: {
    ...targetInput, witnessMapPath: witnessInput.mapPath, witnessSha256: witnessInput.sourceSha256,
    levelIdentity: ids.level, witnessLevelIdentity, graphId: ids.target, witnessGraphId: ids.witness,
    binding: {templateId: ids.template, structId: ids.structure, member: 'data'},
    protocol: 'native-save-v1', testCopyConfirmed: true,
    code: signalledRunSaveSource(ids.target, JSON.stringify(targetName)),
  }};
}

test('RunSave lowers a real compiled integer-list signal listener and readback senders', async t => {
  const {service, request} = registeredRunSave(t);
  const built = await service.buildNativeSaveGraph(request);
  assert.equal(built.verification.runtime, 'unknown');
  assert.equal(built.slotKey, '1_chip_1');
  assert.deepEqual(built.graph.signalReferences.map(({name, role}) => [name, role]),
    [['NativeWrite', 'monitor'], ['NativeStored', 'send']]);
  const bytes = fs.readFileSync(built.mapPath), graph = graphSlot(readLevel(bytes).payload, ids.target).bytes;
  const {nodeId} = clientScriptSignalHeads(bytes).get('NativeStored');
  const sent = fields(graph).filter(field => field.id === 3).filter(({data}) => one(one(data, 2), 5, 0) === BigInt(nodeId));
  assert.equal(sent.length, 1);
  assert.equal(one(one(sent[0].data, 3), 5, 0), BigInt(nodeId));
});

for (const [role, opcode, linkTag, pinTag, signalName] of [
  ['monitor', 1002n, 102, 103, 'NativeWrite'],
  ['client ACK', 1006n, 108, 102, 'NativeStored'],
]) {
  test('RunSave rejects a changed ' + role + ' definition even when both registries match', async t => {
    const {service, request} = registeredRunSave(t, bytes => {
      const root = container(bytes);
      let changed = 0;
      const library = fields(one(root, 10)).map(entry => {
        if (entry.id !== 2) return entry.raw;
        const definition = one(entry.data, 1), links = one(definition, 107);
        if (!fields(links).some(part => part.id === 1 && part.value === opcode) ||
            one(one(links, linkTag), 1).toString('utf8') !== signalName) return entry.raw;
        const tampered = fields(definition).map(pin => {
          if (pin.id !== pinTag || one(pin.data, 1).toString('utf8') !== 'data') return pin.raw;
          changed++;
          return field(pinTag, 2, replace(pin.data, 4, 2, signalType('integer', 'server')));
        });
        return field(2, 2, replace(entry.data, 1, 2, Buffer.concat(tampered)));
      });
      assert.equal(changed, 1);
      return wrap(bytes, replace(root, 10, 2, Buffer.concat(library)));
    });
    await assert.rejects(service.buildNativeSaveGraph(request), {code: 'NATIVE_SAVE_BUILD_INVALID_STOCK'});
  });
}

test('MCP native create stages only declared integer-list signals beside RunSave', async t => {
  const {args, tool, add, candidateFiles} = setup(t);
  const workspace = path.dirname(args.target.mapPath);
  const donor = add('signal-list-registration', nativeSaveRegistrationWitness({integerListStructure: true, listDefault: [0, 0]}),
    nativeSaveRegistrationWitnessIdentity);
  const mounted = addGraph({mapPath: donor.mapPath, name: 'TypedListWitness', attachToPrefab: 'player'}, workspace);
  const bytes = fs.readFileSync(mounted.mapPath);
  const slot = graphSlot(readLevel(bytes).payload, mounted.graphId);
  const witness = add('signal-list-witness', wrap(bytes, slot.withGraph(runSaveWitnessGraph(slot.header, slot.name))), {
    levelIdentity: donor.levelIdentity, graphId: mounted.graphId,
  });
  const playerGraph = {...args.playerGraph, code: signalledRunSaveSource('__MCP_GRAPH_ID__', '__MCP_GRAPH_NAME__')};
  const request = {...args, donor, witness, member: 'data', playerGraph, signals: dataSignals};
  const initial = candidateFiles();
  const invalid = await invokeTool(tool, {...request, playerGraph: {...playerGraph,
    code: playerGraph.code.replace("['data', 'int_list']", "['data', 'int']")},
  });
  assert.equal(invalid.structuredContent.error.code, 'SIGNAL_PARAMETERS_DIFFER');
  assert.deepEqual(candidateFiles(), initial);
  const aliased = playerGraph.code.replace('g, defineSignal', 'g, defineSignal as declareSignal')
    .replaceAll('defineSignal(', 'declareSignal(')
    .replace("'NativeWrite', [['data', 'int_list']]", "'NativeWrite', [['other', 'int'], ['data', 'int_list']]");
  const mismatchedPin = await invokeTool(tool, {...request, playerGraph: {...playerGraph, code: aliased}});
  assert.equal(mismatchedPin.structuredContent.error.code, 'NATIVE_SAVE_BUILD_INVALID_STOCK');
  assert.match(mismatchedPin.structuredContent.error.details.reason, /listener reads an incompatible signal output/);
  assert.deepEqual(candidateFiles(), initial);
  const {achievementBindings} = withAchievementBindings(args);
  const combined = {...request, achievementBindings, playerGraph: {...playerGraph,
    code: playerGraph.code.replace('f.sendSignal(Stored, data);',
      "f.setAchievementProgressTally(player, achievementSerial('probe.first'), 1n);\n    f.sendSignal(Stored, data);")}};
  const result = await invokeTool(tool, combined);
  assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent));
  assert.deepEqual(listSignals({mapPath: result.structuredContent.mapPath}).signals, dataSignals.map(({name}) => name));
  assert.equal(result.structuredContent.nativeSaveSlot.slotKey, '1_chip_1');
  assert.equal(result.structuredContent.verification.runtime, 'unknown');
  assert.equal(result.structuredContent.achievementBindingVerification.status, 'static-readback-verified');
});
