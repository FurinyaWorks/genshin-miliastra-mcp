import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import luaparse from 'luaparse';
import {inspectBytes, sha} from '../src/adapter.mjs';
import {Service} from '../src/core.mjs';
import {addSignal, listSignals} from '../src/scene-save.mjs';
import {buildNativeSaveGraph, nativeSaveBuildMarkers} from '../src/scene/native-save-build.mjs';
import {graphSlot} from '../src/scene/native-save-graph.mjs';
import {clientScriptSignalHeads} from '../src/scene/signal-definitions.mjs';
import {container, field, fields, one, replace, wrap} from '../src/scene/wire.mjs';
import {
  crossLevelIntListSaveBuild,
  intListIds,
  intListTargetName,
  stockIntListSaveBuild,
} from './fixtures/native-save-int-list.mjs';

const utf8 = new TextDecoder('utf-8', {fatal: true});
const messages = (bytes, tag) => fields(bytes).filter(part => part.id === tag && part.wire === 2).map(part => part.data);
const optionalInt = (bytes, tag) => {
  const part = fields(bytes).find(entry => entry.id === tag && entry.wire === 0);
  return part ? Number(part.value) : 0;
};

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

// Lazy ESM import so Step 3A RED runs every Section 1 & Section 2 test independently
// even before src/scene/native-save-bridge.mjs exists.
async function loadSaveBridge() {
  return await import('../src/scene/native-save-bridge.mjs');
}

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

function inspectGraphNodeHeaders(graphBytes) {
  return messages(graphBytes, 3).map(node => {
    const generic = one(node, 2);
    const concrete = messages(node, 3)[0] ?? null;
    return {
      nodeIndex: Number(one(node, 1, 0)),
      genericKind: optionalInt(generic, 3),
      genericId: optionalInt(generic, 5),
      concreteKind: concrete ? optionalInt(concrete, 3) : null,
      concreteId: concrete ? optionalInt(concrete, 5) : null,
    };
  });
}

function registerSignalsOnFile(sourceGilPath, signalSpecs, setupWorkspace) {
  let currentPath = sourceGilPath;
  const definitionIdsByName = new Map();
  for (let i = 0; i < signalSpecs.length; i++) {
    const spec = signalSpecs[i];
    const added = addSignal({
      mapPath: currentPath,
      name: spec.name,
      parameters: spec.parameters,
      outputName: `sig-${i}-${spec.name}`,
    }, setupWorkspace);
    currentPath = added.mapPath;
    definitionIdsByName.set(spec.name, {
      send: added.definitionIds[0],
      listen: added.definitionIds[1],
      client: added.definitionIds[2],
      script: added.definitionIds[3],
    });
  }
  return {mapPath: currentPath, bytes: fs.readFileSync(currentPath), definitionIdsByName};
}

function setupCrossLevelSignalFixture(t, signalSpecs) {
  const setupDir = tempDir(t, 'miliastra-sig-setup-');
  const buildDir = tempDir(t, 'miliastra-sig-build-');
  const {target, witness, witnessLevelIdentity} = crossLevelIntListSaveBuild({
    targetLength: 5,
    witnessLength: 1,
    witnessSlotKey: '1_chip_1',
  });
  const rawTargetPath = path.join(setupDir, 'target-raw.gil');
  const witnessMapPath = path.join(setupDir, 'witness-no-signals.gil');
  fs.writeFileSync(rawTargetPath, target);
  fs.writeFileSync(witnessMapPath, witness);

  // Sanity check: witness has ZERO signals in f10.
  assert.deepEqual(listSignals({mapPath: witnessMapPath}).signals, []);

  const registered = registerSignalsOnFile(rawTargetPath, signalSpecs, setupDir);
  return {
    setupDir,
    buildDir,
    mapPath: registered.mapPath,
    targetBytes: registered.bytes,
    definitionIdsByName: registered.definitionIdsByName,
    witnessMapPath,
    witnessBytes: witness,
    witnessLevelIdentity,
  };
}

async function compileRawStockGiaAndIr(t, mapPath, graphId, code) {
  const scratchDir = tempDir(t, 'miliastra-raw-compile-');
  const compiler = new Service({workspace: scratchDir, saveRoots: [path.dirname(mapPath)], allowLive: false});
  compiler.createProject({projectId: 'raw', mapPath, targetGraphId: graphId});
  compiler.updateLogic({projectId: 'raw', code});
  const built = await compiler.buildProject({projectId: 'raw'});
  const compiledGia = compiler.getBuild('raw', built.buildId).gia;
  const compiledIr = fs.readFileSync(built.giaPath.slice(0, -4) + '.json');
  return {compiledGia, compiledIr};
}

// ============================================================================
// 1. Signal composition in native-save-build.mjs + Service.buildNativeSaveGraph
// ============================================================================

test('Service.buildNativeSaveGraph composes monitor_signal + client:NAME + server send_signal onto signal-bearing target with signal-free cross-level witness', async t => {
  const fixture = setupCrossLevelSignalFixture(t, [
    {name: 'NS_PING_REQ', parameters: [{name: 'reqId', type: 'integer'}]},
    {name: 'NS_PING_ACK', parameters: [{name: 'reqId', type: 'integer'}, {name: 'value', type: 'integer'}]},
    {name: 'NS_INTERNAL_NOTE', parameters: [{name: 'reqId', type: 'integer'}]},
  ]);

  const code = `import { g, defineSignal } from 'genshin-ts/runtime/core';

const NS_PING_REQ = defineSignal('NS_PING_REQ', [['reqId', 'int']] as const);
const NS_PING_ACK = defineSignal('client:NS_PING_ACK', [['player', 'entity'], ['reqId', 'int'], ['value', 'int']] as const);
const NS_INTERNAL_NOTE = defineSignal('NS_INTERNAL_NOTE', [['reqId', 'int']] as const);

g.server({ id: ${intListIds.targetGraph}, name: '${intListTargetName}' })
  .onSignal(NS_PING_REQ, (evt, f) => {
    const player = evt.eventSourceEntity;
    const reqId = evt.params.reqId;
    const lastReqId = f.getCustomVariable(player, 'NS_LAST_REQ_ID').asType('int');
    if (reqId > lastReqId) {
      f.setCustomVariable(player, 'NS_LAST_REQ_ID', reqId, false);
      const chunk = f.assemblyList([reqId, 42n], 'int');
      f.setCustomVariable(player, '__MCP_NATIVE_SAVE_WRITE__', f.assemblyDictionary([{ k: 0n, v: chunk }]), false);
      const rows = f.getCustomVariable(player, '__MCP_NATIVE_SAVE_READ__').asDict('int', 'int_list');
      if (f.queryDictionarySLength(rows) > 0n) {
        const row0 = f.queryDictionaryValueByKey(rows, 0n);
        const firstVal = f.getCorrespondingValueFromList(row0, 0n);
        f.sendSignal(NS_PING_ACK, player, reqId, firstVal);
        f.sendSignal(NS_INTERNAL_NOTE, reqId);
      }
    }
  });
`;

  const service = new Service({workspace: fixture.buildDir, saveRoots: [fixture.setupDir], allowLive: false});
  const built = await service.buildNativeSaveGraph({
    protocol: 'native-save-v1',
    testCopyConfirmed: true,
    mapPath: fixture.mapPath,
    witnessMapPath: fixture.witnessMapPath,
    sourceSha256: sha(fixture.targetBytes),
    witnessSha256: sha(fixture.witnessBytes),
    levelIdentity: intListIds.level,
    witnessLevelIdentity: fixture.witnessLevelIdentity,
    graphId: intListIds.targetGraph,
    witnessGraphId: intListIds.witnessGraph,
    binding: {templateId: intListIds.template, structId: intListIds.structure, member: 'data'},
    code,
  });

  assert.equal(built.verification.status, 'static-readback-verified');
  assert.equal(built.witnessLevelIdentity, fixture.witnessLevelIdentity);

  const builtBytes = fs.readFileSync(built.mapPath);
  const emitted = graphSlot(container(builtBytes), intListIds.targetGraph).bytes;

  // 1) Native-save Get(50)/Set(22) bound to '1_chip_1', ordinary NS_LAST_REQ_ID untouched.
  const {native, ordinary} = inspectCustomVarNodes(emitted);
  assert.deepEqual(native.map(n => [n.family, n.varName]), [[22, '1_chip_1'], [50, '1_chip_1']]);
  assert.deepEqual(ordinary.map(n => [n.family, n.varName]), [[22, 'NS_LAST_REQ_ID'], [50, 'NS_LAST_REQ_ID']]);

  // 2) Zero remaining 300000/300001 placeholder signal nodes; patched kind=22001 IDs match target f10.f2.
  const headers = inspectGraphNodeHeaders(emitted);
  assert.equal(headers.some(h => h.genericId === 300000 || h.genericId === 300001 || h.concreteId === 300000 || h.concreteId === 300001), false,
    'Emitted graph must not retain unpatched 300000/300001 signal placeholders.');

  const pingListenId = fixture.definitionIdsByName.get('NS_PING_REQ').listen;
  const pingClientScriptId = clientScriptSignalHeads(builtBytes).get('NS_PING_ACK').nodeId;
  const internalSendId = fixture.definitionIdsByName.get('NS_INTERNAL_NOTE').send;

  for (const [label, expectedId] of [
    ['NS_PING_REQ listen', pingListenId],
    ['client:NS_PING_ACK script send', pingClientScriptId],
    ['NS_INTERNAL_NOTE server send', internalSendId],
  ]) {
    const matched = headers.filter(h => h.genericKind === 22001 && h.genericId === expectedId &&
      h.concreteKind === 22001 && h.concreteId === expectedId);
    assert.equal(matched.length, 1, `Expected 1 patched kind=22001 node for ${label} (${expectedId}).`);
  }

  // 3) Target signal inspection confirms references resolve cleanly on readback.
  const inspected = inspectBytes(builtBytes);
  const builtGraphMeta = inspected.graphs.find(g => g.id === intListIds.targetGraph);
  assert.ok(builtGraphMeta && builtGraphMeta.editorCount <= 3000);
  const refNames = new Set(builtGraphMeta.signalReferences.map(r => `${r.name}:${r.role}`));
  assert.ok(refNames.has('NS_PING_REQ:monitor'));
  assert.ok(refNames.has('NS_INTERNAL_NOTE:send'));

  // 4) No leaked build markers.
  for (const marker of Object.values(nativeSaveBuildMarkers)) {
    assert.equal(emitted.includes(Buffer.from(marker)), false, `Leaked marker ${marker}`);
  }
});

test('Service.buildNativeSaveGraph fails closed on unregistered or mismatched signal declarations', async t => {
  const fixture = setupCrossLevelSignalFixture(t, [
    {name: 'NS_LOAD_REQ', parameters: [{name: 'reqId', type: 'integer'}]},
  ]);
  const service = new Service({workspace: fixture.buildDir, saveRoots: [fixture.setupDir], allowLive: false});
  const baseArgs = {
    protocol: 'native-save-v1',
    testCopyConfirmed: true,
    mapPath: fixture.mapPath,
    witnessMapPath: fixture.witnessMapPath,
    sourceSha256: sha(fixture.targetBytes),
    witnessSha256: sha(fixture.witnessBytes),
    levelIdentity: intListIds.level,
    witnessLevelIdentity: fixture.witnessLevelIdentity,
    graphId: intListIds.targetGraph,
    witnessGraphId: intListIds.witnessGraph,
    binding: {templateId: intListIds.template, structId: intListIds.structure, member: 'data'},
  };

  // Unregistered signal name in defineSignal.
  const unregisteredCode = `import { g, defineSignal } from 'genshin-ts/runtime/core';
const MISSING = defineSignal('NS_NOT_REGISTERED', [['reqId', 'int']] as const);
g.server({ id: ${intListIds.targetGraph}, name: '${intListTargetName}' })
  .onSignal(MISSING, (evt, f) => {
    const player = evt.eventSourceEntity;
    f.setCustomVariable(player, '__MCP_NATIVE_SAVE_WRITE__', [] as bigint[], false);
    const rows = f.getCustomVariable(player, '__MCP_NATIVE_SAVE_READ__').asDict('int', 'int_list');
    if (f.queryDictionarySLength(rows) > 0n) {
      f.printString(f.dataTypeConversion(f.getListLength(f.queryDictionaryValueByKey(rows, 0n)), 'str'));
    }
  });`;

  await assert.rejects(
    () => service.buildNativeSaveGraph({...baseArgs, code: unregisteredCode}),
    {code: 'SIGNAL_PARAMETERS_DIFFER'},
  );

  // Registered signal with mismatched parameter type (str instead of int).
  const mismatchedCode = `import { g, defineSignal } from 'genshin-ts/runtime/core';
const BAD_TYPE = defineSignal('NS_LOAD_REQ', [['reqId', 'str']] as const);
g.server({ id: ${intListIds.targetGraph}, name: '${intListTargetName}' })
  .onSignal(BAD_TYPE, (evt, f) => {
    const player = evt.eventSourceEntity;
    f.setCustomVariable(player, '__MCP_NATIVE_SAVE_WRITE__', [] as bigint[], false);
    const rows = f.getCustomVariable(player, '__MCP_NATIVE_SAVE_READ__').asDict('int', 'int_list');
    if (f.queryDictionarySLength(rows) > 0n) {
      f.printString(f.dataTypeConversion(f.getListLength(f.queryDictionaryValueByKey(rows, 0n)), 'str'));
    }
  });`;

  await assert.rejects(
    () => service.buildNativeSaveGraph({...baseArgs, code: mismatchedCode}),
    {code: 'SIGNAL_PARAMETERS_DIFFER'},
  );

  assert.equal(fs.existsSync(path.join(fixture.buildDir, 'scenes')), false);
});

test('buildNativeSaveGraph directly rejects unpatched signal placeholders (300000/300001), unknown signal definition IDs, and /structure|composite/i IR nodes', async t => {
  const fixture = setupCrossLevelSignalFixture(t, [
    {name: 'NS_DIRECT_REQ', parameters: [{name: 'reqId', type: 'integer'}]},
    {name: 'NS_DIRECT_ACK', parameters: [{name: 'reqId', type: 'integer'}]},
  ]);
  const directArgs = {
    mapPath: fixture.mapPath,
    witnessMapPath: fixture.witnessMapPath,
    sourceSha256: sha(fixture.targetBytes),
    witnessSha256: sha(fixture.witnessBytes),
    levelIdentity: intListIds.level,
    witnessLevelIdentity: fixture.witnessLevelIdentity,
    graphId: intListIds.targetGraph,
    witnessGraphId: intListIds.witnessGraph,
    binding: {templateId: intListIds.template, structId: intListIds.structure, member: 'data'},
  };

  // 1) Raw compiled GIA still contains unpatched 300000 (send_signal) and 300001 (monitor_signal) placeholders.
  const signalCode = `import { g, defineSignal } from 'genshin-ts/runtime/core';
const REQ = defineSignal('NS_DIRECT_REQ', [['reqId', 'int']] as const);
const ACK = defineSignal('NS_DIRECT_ACK', [['reqId', 'int']] as const);
g.server({ id: ${intListIds.targetGraph}, name: '${intListTargetName}' })
  .onSignal(REQ, (evt, f) => {
    const player = evt.eventSourceEntity;
    f.setCustomVariable(player, '__MCP_NATIVE_SAVE_WRITE__', [] as bigint[], false);
    const rows = f.getCustomVariable(player, '__MCP_NATIVE_SAVE_READ__').asDict('int', 'int_list');
    if (f.queryDictionarySLength(rows) > 0n) {
      const row0 = f.queryDictionaryValueByKey(rows, 0n);
      f.printString(f.dataTypeConversion(f.getListLength(row0), 'str'));
    }
    f.sendSignal(ACK, evt.params.reqId);
  });`;
  const rawCompiled = await compileRawStockGiaAndIr(t, fixture.mapPath, intListIds.targetGraph, signalCode);

  assert.throws(() => buildNativeSaveGraph({
    ...directArgs,
    compiledGia: rawCompiled.compiledGia,
    compiledIr: rawCompiled.compiledIr,
  }, fixture.buildDir), {code: 'NATIVE_SAVE_BUILD_INVALID_STOCK'});

  // 2) Signal node patched to an unknown definition ID (kind=22001, nodeId=1610699999 not in target f10.f2).
  const giaRoot = container(rawCompiled.compiledGia);
  const f1 = one(giaRoot, 1), f13 = one(f1, 13), inner1 = one(f13, 1), giaGraph = one(inner1, 1);
  const tamperedGraph = Buffer.concat(fields(giaGraph).map(entry => {
    if (entry.id !== 3) return entry.raw;
    const node = entry.data;
    const gen = one(node, 2);
    const fid = optionalInt(gen, 5);
    if (fid !== 300000 && fid !== 300001) return entry.raw;
    const fakeId = fid === 300001 ? 1610699998 : 1610699999;
    const fakeHeader = replace(replace(gen, 3, 0, 22001), 5, 0, fakeId);
    const updatedNode = replace(replace(node, 2, 2, fakeHeader), 3, 2, fakeHeader);
    return field(3, 2, updatedNode);
  }));
  const tamperedGia = wrap(
    rawCompiled.compiledGia,
    replace(giaRoot, 1, 2, replace(f1, 13, 2, replace(f13, 1, 2, replace(inner1, 1, 2, tamperedGraph)))),
  );
  assert.throws(() => buildNativeSaveGraph({
    ...directArgs,
    compiledGia: tamperedGia,
    compiledIr: rawCompiled.compiledIr,
  }, fixture.buildDir), {code: 'NATIVE_SAVE_BUILD_INVALID_STOCK'});

  // 3) Still rejects /structure|composite/i IR nodes even after signal composition is added.
  const stock = stockIntListSaveBuild({readRows: [0], writeCount: 1, includeClear: false});
  for (const forbiddenType of ['assemble_structure', 'split_structure', 'composite_graph_call']) {
    const mutatedDocs = JSON.parse(utf8.decode(stock.compiledIr));
    const printNode = mutatedDocs[0].nodes.find(n => n.type === 'print_string');
    assert.ok(printNode);
    printNode.type = forbiddenType;
    assert.throws(() => buildNativeSaveGraph({
      ...directArgs,
      compiledGia: stock.compiledGia,
      compiledIr: Buffer.from(JSON.stringify(mutatedDocs)),
    }, fixture.buildDir), {code: 'NATIVE_SAVE_BUILD_INVALID_STOCK'}, forbiddenType);
  }

  assert.equal(fs.existsSync(path.join(fixture.buildDir, 'scenes')), false);
});

test('Service.buildNativeSaveGraph rejects unguarded native-save read inside .onSignal (monitor_signal) callback with NATIVE_SAVE_BUILD_UNGUARDED_READ', async t => {
  const fixture = setupCrossLevelSignalFixture(t, [
    {name: 'NS_LOAD_REQ', parameters: [{name: 'reqId', type: 'integer'}]},
  ]);
  const service = new Service({workspace: fixture.buildDir, saveRoots: [fixture.setupDir], allowLive: false});
  const baseArgs = {
    protocol: 'native-save-v1',
    testCopyConfirmed: true,
    mapPath: fixture.mapPath,
    witnessMapPath: fixture.witnessMapPath,
    sourceSha256: sha(fixture.targetBytes),
    witnessSha256: sha(fixture.witnessBytes),
    levelIdentity: intListIds.level,
    witnessLevelIdentity: fixture.witnessLevelIdentity,
    graphId: intListIds.targetGraph,
    witnessGraphId: intListIds.witnessGraph,
    binding: {templateId: intListIds.template, structId: intListIds.structure, member: 'data'},
  };

  // Has a valid rowCount > 0n branch in .onSignal, PLUS a consumer of row0 outside that branch.
  // Requires monitor_signal to be seeded in verifyIndexGuard BFS so reachesConsumer(true) catches the bypass.
  const unguardedSignalCode = `import { g, defineSignal } from 'genshin-ts/runtime/core';
const NS_LOAD_REQ = defineSignal('NS_LOAD_REQ', [['reqId', 'int']] as const);
g.server({ id: ${intListIds.targetGraph}, name: '${intListTargetName}' })
  .onSignal(NS_LOAD_REQ, (evt, f) => {
    const player = evt.eventSourceEntity;
    f.setCustomVariable(player, '__MCP_NATIVE_SAVE_WRITE__', [] as bigint[], false);
    const rows = f.getCustomVariable(player, '__MCP_NATIVE_SAVE_READ__').asDict('int', 'int_list');
    const rowCount = f.queryDictionarySLength(rows);
    const row0 = f.queryDictionaryValueByKey(rows, 0n);
    if (rowCount > 0n) {
      f.printString('guarded branch');
    }
    f.printString(f.dataTypeConversion(f.getCorrespondingValueFromList(row0, 0n), 'str'));
  });`;

  await assert.rejects(
    () => service.buildNativeSaveGraph({...baseArgs, code: unguardedSignalCode}),
    {code: 'NATIVE_SAVE_BUILD_UNGUARDED_READ'},
  );
  assert.equal(fs.existsSync(path.join(fixture.buildDir, 'scenes')), false);
});

// ============================================================================
// 2. Full SaveBridgeContract (src/scene/native-save-bridge.mjs)
// ============================================================================

test('SaveBridgeContract exports canonical status codes, limits, signal definitions, and deterministic int32-safe checksum', async () => {
  const bridge = await loadSaveBridge();

  assert.deepEqual(bridge.SAVE_BRIDGE_STATUS, {
    OK_DATA: 1,
    OK_EMPTY: 2,
    ERR_REJECTED: 3,
    ERR_READ_FAILED: 4,
  });
  assert.deepEqual(bridge.SAVE_BRIDGE_LIMITS, {
    outerLength: 5,
    innerLength: 100,
    maxInts: 500,
    slotKey: '1_chip_1',
  });

  const signalNames = bridge.SAVE_BRIDGE_SIGNALS.map(s => s.name);
  assert.deepEqual(signalNames, [
    'NS_SAVE_REQ',
    'NS_LOAD_REQ',
    'NS_CLEAR_REQ',
    'NS_SAVE_ACK',
    'NS_LOAD_ACK',
  ]);
  const saveReq = bridge.SAVE_BRIDGE_SIGNALS.find(s => s.name === 'NS_SAVE_REQ');
  const loadAck = bridge.SAVE_BRIDGE_SIGNALS.find(s => s.name === 'NS_LOAD_ACK');
  assert.ok(saveReq.parameters.some(p => p.type === 'integerList'), 'NS_SAVE_REQ must carry an integerList payload.');
  assert.ok(loadAck.parameters.some(p => p.type === 'integerList'), 'NS_LOAD_ACK must carry an integerList payload.');

  // Deterministic int32-safe checksum properties (incl. 0, negatives, INT32_MAX, INT32_MIN).
  const extremes = [0, -1, 1, 2147483647, -2147483648, -1000003, 1000003];
  const h1 = bridge.computeSaveChecksum(extremes);
  const h2 = bridge.computeSaveChecksum([...extremes]);
  assert.equal(h1, h2);
  assert.ok(Number.isInteger(h1) && h1 >= -2147483648 && h1 <= 2147483647);
  assert.notEqual(bridge.computeSaveChecksum([1, 2]), bridge.computeSaveChecksum([2, 1]), 'Checksum must be order-sensitive.');
  assert.notEqual(bridge.computeSaveChecksum([0]), bridge.computeSaveChecksum([0, 0]), 'Checksum must be length-sensitive.');
  assert.equal(bridge.computeSaveChecksum([]), 0);

  // Rejects non-int32 inputs.
  for (const bad of [[1.5], ['42'], [NaN], [2147483648], [-2147483649], null]) {
    assert.throws(() => bridge.computeSaveChecksum(bad));
  }
});

test('SaveBridgeContract generateSaveBridgeServerTs compiles end-to-end through Service.buildNativeSaveGraph onto RunSave { data: int[100] } (outerLength 5)', async t => {
  const bridge = await loadSaveBridge();
  const fixture = setupCrossLevelSignalFixture(t, bridge.SAVE_BRIDGE_SIGNALS);

  const serverTs = bridge.generateSaveBridgeServerTs({
    graphId: intListIds.targetGraph,
    graphName: intListTargetName,
  });
  assert.equal(typeof serverTs, 'string');
  assert.ok(serverTs.includes('NS_SAVE_REQ'));
  assert.ok(serverTs.includes('NS_LOAD_REQ'));
  assert.ok(serverTs.includes('NS_CLEAR_REQ'));
  assert.ok(serverTs.includes('client:NS_SAVE_ACK'));
  assert.ok(serverTs.includes('client:NS_LOAD_ACK'));
  assert.ok(serverTs.includes('NS_LAST_REQ_ID'));

  const service = new Service({workspace: fixture.buildDir, saveRoots: [fixture.setupDir], allowLive: false});
  const built = await service.buildNativeSaveGraph({
    protocol: 'native-save-v1',
    testCopyConfirmed: true,
    mapPath: fixture.mapPath,
    witnessMapPath: fixture.witnessMapPath,
    sourceSha256: sha(fixture.targetBytes),
    witnessSha256: sha(fixture.witnessBytes),
    levelIdentity: intListIds.level,
    witnessLevelIdentity: fixture.witnessLevelIdentity,
    graphId: intListIds.targetGraph,
    witnessGraphId: intListIds.witnessGraph,
    binding: {templateId: intListIds.template, structId: intListIds.structure, member: 'data'},
    code: serverTs,
  });

  assert.equal(built.verification.status, 'static-readback-verified');
  assert.equal(built.member, 'data');
  assert.ok(built.graph.editorCount <= 3000, `Expected editorCount <= 3000, got ${built.graph.editorCount}`);

  const builtBytes = fs.readFileSync(built.mapPath);
  const emitted = graphSlot(container(builtBytes), intListIds.targetGraph).bytes;

  // All native-save Get(50)/Set(22) bound to 1_chip_1; ordinary NS_LAST_REQ_ID untouched.
  const {native, ordinary} = inspectCustomVarNodes(emitted);
  assert.ok(native.filter(n => n.family === 50).length >= 3, 'Expected readback + load + clear native Get(50) nodes.');
  assert.ok(native.filter(n => n.family === 22).length >= 2, 'Expected save + clear native Set(22) nodes.');
  assert.ok(native.every(n => n.varName === '1_chip_1'));
  assert.ok(ordinary.some(n => n.family === 50 && n.varName === 'NS_LAST_REQ_ID'));
  assert.ok(ordinary.some(n => n.family === 22 && n.varName === 'NS_LAST_REQ_ID'));

  // Zero unpatched 300000/300001 placeholders; all 5 bridge signals patched to kind=22001 target definitions.
  const headers = inspectGraphNodeHeaders(emitted);
  assert.equal(headers.some(h => h.genericId === 300000 || h.genericId === 300001 || h.concreteId === 300000 || h.concreteId === 300001), false);
  const clientHeads = clientScriptSignalHeads(builtBytes);
  const expectedIds = [
    fixture.definitionIdsByName.get('NS_SAVE_REQ').listen,
    fixture.definitionIdsByName.get('NS_LOAD_REQ').listen,
    fixture.definitionIdsByName.get('NS_CLEAR_REQ').listen,
    clientHeads.get('NS_SAVE_ACK').nodeId,
    clientHeads.get('NS_LOAD_ACK').nodeId,
  ];
  for (const id of expectedIds) {
    assert.ok(headers.some(h => h.genericKind === 22001 && h.genericId === id && h.concreteKind === 22001 && h.concreteId === id),
      `Missing patched kind=22001 signal node for definition ID ${id}.`);
  }

  for (const marker of Object.values(nativeSaveBuildMarkers)) {
    assert.equal(emitted.includes(Buffer.from(marker)), false, `Leaked marker ${marker}`);
  }
});

test('SaveBridgeContract generateSaveBridgeLua parses cleanly with luaparse (Lua 5.3) and exposes save/load/clear contract', async () => {
  const bridge = await loadSaveBridge();
  const lua = bridge.generateSaveBridgeLua();
  assert.equal(typeof lua, 'string');

  const ast = luaparse.parse(lua, {luaVersion: '5.3', locations: true, comments: false});
  assert.equal(ast.type, 'Chunk');
  assert.ok(ast.body.length > 0);

  // Verify API surface and protocol primitives are present in generated Lua.
  for (const token of [
    'NS_SAVE_REQ',
    'NS_LOAD_REQ',
    'NS_CLEAR_REQ',
    'NS_SAVE_ACK',
    'NS_LOAD_ACK',
    'OK_DATA',
    'OK_EMPTY',
    'ERR_REJECTED',
    'ERR_READ_FAILED',
    'reqId',
    'declaredLen',
    'checksum',
    'AddInt',
    'AddIntList',
    'RegisterServerSignalHandler',
  ]) {
    assert.ok(lua.includes(token), `Generated Lua bridge must reference ${token}.`);
  }

  // Must expose save, load, and clear functions/methods.
  assert.match(lua, /\bfunction\b[\s\S]*\bsave\s*\(/);
  assert.match(lua, /\bfunction\b[\s\S]*\bload\s*\(/);
  assert.match(lua, /\bfunction\b[\s\S]*\bclear\s*\(/);
  // Must validate integer bounds (-2147483648..2147483647) and non-integer types.
  assert.ok(lua.includes('2147483647') && lua.includes('-2147483648'));
  assert.ok(lua.includes('math.type') || lua.includes('math.floor'));
  // Must guard OK_EMPTY payload safely against non-table values and non-empty keyed tables.
  assert.ok(lua.includes('data == nil or (type(data) == "table" and next(data) == nil)'));
});

test('SaveBridgeContract verifier round-trips boundary lengths (1, 100, 101, 499, 500) with int32 extremes and clear -> OK_EMPTY', async () => {
  const bridge = await loadSaveBridge();
  const {OK_DATA, OK_EMPTY, ERR_READ_FAILED} = bridge.SAVE_BRIDGE_STATUS;
  const verifier = bridge.createSaveBridgeVerifier();

  // Explicit scope declaration: offline contract verifier does NOT claim CN 7.2 editor playtest.
  const initialState = verifier.inspectState();
  assert.equal(initialState.runtimeVerified, false);
  assert.match(initialState.verificationScope, /offline|contract/i);

  // Initial load on empty slot returns OK_EMPTY (length 0), strictly distinct from ERR_READ_FAILED.
  const emptyLoad = verifier.load();
  assert.equal(emptyLoad.status, OK_EMPTY);
  assert.notEqual(emptyLoad.status, ERR_READ_FAILED);
  assert.equal(emptyLoad.len, 0);
  assert.deepEqual(emptyLoad.data, []);

  const makePayload = length => {
    const arr = [];
    const special = [0, -1, 1, 2147483647, -2147483648, -42, 1000003, -1000003];
    for (let i = 0; i < length; i++) {
      arr.push(i < special.length ? special[i] : ((i * 7919) % 200000) - 100000);
    }
    return arr;
  };

  for (const length of [1, 100, 101, 499, 500]) {
    const payload = makePayload(length);
    const expectedChecksum = bridge.computeSaveChecksum(payload);

    const saved = verifier.save(payload);
    assert.equal(saved.status, OK_DATA, `save(L=${length})`);
    assert.equal(saved.len, length, `save len(L=${length})`);
    assert.equal(saved.checksum, expectedChecksum, `save checksum(L=${length})`);
    assert.ok(saved.reqId > 0);

    // Underlying 5x100 chunk storage never exceeds 5 rows or 100 ints per row.
    const state = verifier.inspectState();
    assert.ok(state.rows.length <= 5);
    assert.ok(state.rows.every(row => row.length <= 100));

    const loaded = verifier.load();
    assert.equal(loaded.status, OK_DATA, `load(L=${length})`);
    assert.equal(loaded.len, length, `load len(L=${length})`);
    assert.equal(loaded.checksum, expectedChecksum, `load checksum(L=${length})`);
    assert.deepEqual(loaded.data, payload, `load element-by-element match(L=${length})`);
  }

  // Clear -> ACK OK_EMPTY -> load returns OK_EMPTY (length 0, distinct from ERR_READ_FAILED).
  const cleared = verifier.clear();
  assert.equal(cleared.status, OK_EMPTY);
  assert.equal(cleared.len, 0);
  assert.equal(cleared.checksum, 0);

  const afterClear = verifier.load();
  assert.equal(afterClear.status, OK_EMPTY);
  assert.notEqual(afterClear.status, ERR_READ_FAILED);
  assert.equal(afterClear.len, 0);
  assert.deepEqual(afterClear.data, []);
});

test('SaveBridgeContract DoD-4 error guards reject invalid writes without touching valid slot and report ERR_READ_FAILED on corrupted/timed-out reads', async () => {
  const bridge = await loadSaveBridge();
  const {OK_DATA, OK_EMPTY, ERR_REJECTED, ERR_READ_FAILED} = bridge.SAVE_BRIDGE_STATUS;
  const verifier = bridge.createSaveBridgeVerifier();

  // Seed slot with a known valid saved list.
  const baseline = [0, -2147483648, 42, 2147483647, -7, 999];
  const baselineChecksum = bridge.computeSaveChecksum(baseline);
  const seeded = verifier.save(baseline);
  assert.equal(seeded.status, OK_DATA);
  const assertBaselineUntouched = label => {
    assert.deepEqual(verifier.inspectState().flatData, baseline, `${label}: slot state must remain untouched`);
    const loaded = verifier.load();
    assert.equal(loaded.status, OK_DATA, `${label}: subsequent load must still succeed`);
    assert.deepEqual(loaded.data, baseline, `${label}: loaded data must match baseline`);
    assert.equal(loaded.checksum, baselineChecksum, `${label}: loaded checksum must match baseline`);
  };

  // 1) Over-length (501 > 500) -> ERR_REJECTED, baseline untouched.
  const overLength = Array.from({length: 501}, (_, i) => i);
  const resOver = verifier.save(overLength);
  assert.equal(resOver.status, ERR_REJECTED);
  assertBaselineUntouched('over-length 501');

  // Also test server-side over-length guard when client check is bypassed.
  const resOverServer = verifier.save(overLength, {bypassClientValidation: true});
  assert.equal(resOverServer.status, ERR_REJECTED);
  assertBaselineUntouched('over-length 501 server');

  // 2) Truncated / length mismatch (declaredLen !== actualLen) -> ERR_REJECTED, baseline untouched.
  const resMismatch = verifier.save([10, 20, 30], {declaredLen: 5, bypassClientValidation: true});
  assert.equal(resMismatch.status, ERR_REJECTED);
  assertBaselineUntouched('declaredLen mismatch');

  // 3) Corrupted checksum -> ERR_REJECTED, baseline untouched.
  const resBadChecksum = verifier.save([10, 20, 30], {
    checksum: bridge.computeSaveChecksum([10, 20, 30]) ^ 1,
    bypassClientValidation: true,
  });
  assert.equal(resBadChecksum.status, ERR_REJECTED);
  assertBaselineUntouched('corrupted checksum');

  // 4) Stale / expired reqId (<= lastReqId) -> ERR_REJECTED, baseline untouched.
  const currentLastReqId = verifier.inspectState().lastReqId;
  const resStaleEqual = verifier.save([10, 20, 30], {reqId: currentLastReqId, bypassClientValidation: true});
  assert.equal(resStaleEqual.status, ERR_REJECTED);
  const resStaleLower = verifier.save([10, 20, 30], {reqId: currentLastReqId - 1, bypassClientValidation: true});
  assert.equal(resStaleLower.status, ERR_REJECTED);
  assertBaselineUntouched('stale reqId');

  // 5) Non-integer elements (1.5, '42', NaN, 2147483648, -2147483649) -> ERR_REJECTED, baseline untouched.
  for (const badElem of [1.5, '42', Number.NaN, 2147483648, -2147483649]) {
    const resBad = verifier.save([1, badElem, 3]);
    assert.equal(resBad.status, ERR_REJECTED, `non-integer element ${String(badElem)}`);
  }
  assertBaselineUntouched('non-integer elements');

  // 6) Corrupted/truncated load response or readback timeout -> ERR_READ_FAILED (NEVER OK_EMPTY).
  for (const fault of ['truncate', 'checksum', 'timeout']) {
    const resLoadFault = verifier.load({corruptResponse: fault});
    assert.equal(resLoadFault.status, ERR_READ_FAILED, `load fault ${fault} must return ERR_READ_FAILED`);
    assert.notEqual(resLoadFault.status, OK_EMPTY, `load fault ${fault} must NEVER return OK_EMPTY`);
  }

  // Server readback verification failure on save -> ERR_READ_FAILED.
  const resSaveReadbackFail = verifier.save([11, 22, 33], {corruptReadback: true});
  assert.equal(resSaveReadbackFail.status, ERR_READ_FAILED);
  assert.notEqual(resSaveReadbackFail.status, OK_EMPTY);
});
