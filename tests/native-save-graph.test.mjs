import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {sha} from '../src/adapter.mjs';
import {Service} from '../src/core.mjs';
import {invokeTool, toolRegistry} from '../src/tool-registry.mjs';
import {container, field, one, replace, wrap} from '../src/scene/wire.mjs';
import {nativeSaveConfigFixture} from './fixtures/native-save-config.mjs';

const graphId = 1073741825;
const levelIdentity = '1073742001';
const structId = 1077936131;
const num = (id, value) => field(id, 0, value);
const msg = (id, ...parts) => field(id, 2, Buffer.concat(parts));
const text = (id, value) => field(id, 2, Buffer.from(value));
const header = (klass, kind, id) => msg(1, num(1, klass), num(2, 20000), num(3, kind), num(5, id));
const info = [header(10001, 22000, 50), num(2, 175), num(3, 1), msg(100, num(1, structId))];
const opaque = Buffer.from([0xff, 0xfe, 0xfd]);
const namePin = name => msg(4, msg(1, num(1, 3), num(2, 1)), msg(3, num(1, 5), msg(105, text(1, name))), num(4, 6));
const port = (kind, index) => msg(1, num(1, kind), ...(index ? [num(2, index)] : []));
const receiver = (source = 1) => msg(4, port(3, 0), num(4, 1), msg(5, num(1, source), msg(2, num(1, 4)), msg(3, num(1, 4))));
const eventOutput = (type = 1) => msg(4, port(4, 0), msg(2, num(1, 4)), num(4, type));
const mountLocator = id => msg(13, msg(1, msg(1, num(1, 1), num(2, id), num(501, 20000))));
const listPort = msg(4, port(4, 0), num(4, 26), field(99, 2, opaque));
const getNode = (index, name, source) => msg(3, num(1, index), field(2, 2, one(info[0], 1)),
  receiver(source), namePin(name), listPort, msg(10, ...info));
const lengthInfo = [header(10001, 22000, 142), num(2, 10), num(3, 1), msg(100, num(1, structId))];
const setInfo = [header(10001, 22000, 22), ...info.slice(1)];
const affiliation = (metadata, kind) => msg(7, msg(1, ...metadata), msg(2, num(1, kind)), field(3, 2, opaque));
const graph = (witness, name = 'Player Graph', {
  nativeKey = '1_chip_1', nativeSetKey, ordinaryKey, typedOrdinaryKey, ordinarySource, missingGetAffiliation,
  creationConcrete = 71, creationOutput = 1,
} = {}) => Buffer.concat([
  header(10000, 21001, graphId), text(2, name),
  msg(3, num(1, 1), field(2, 2, one(header(10001, 22000, 71), 1)),
    ...(creationConcrete === null ? [] : [field(3, 2, one(header(10001, 22000, creationConcrete), 1))]),
    ...(creationOutput === null ? [] : [eventOutput(creationOutput)]), msg(8, num(1, 7), msg(100, num(1, 123)))),
  ...(witness ? [
    getNode(2, nativeKey),
    ...(ordinaryKey ? [msg(3, num(1, 3), field(2, 2, one(info[0], 1)), namePin(ordinaryKey), msg(4, num(4, 8)))] : []),
    ...(typedOrdinaryKey ? [getNode(3, typedOrdinaryKey, ordinarySource)] : []),
    ...(nativeSetKey ? [msg(3, num(1, 5), field(2, 2, one(setInfo[0], 1)), receiver(), namePin(nativeSetKey),
      msg(4, port(3, 2), num(4, 26)), msg(10, ...setInfo)), affiliation(setInfo, 27)] : []),
    ...(missingGetAffiliation ? [
      msg(3, num(1, 4), field(2, 2, one(lengthInfo[0], 1)), listPort, msg(10, ...lengthInfo)),
      affiliation(lengthInfo, 79),
    ] : [affiliation(info, 23)]),
  ] : []),
]);

function gil(witness, {enabled = true, name, mount = true, duplicate = false, integerListStructure = false, ...options} = {}) {
  const sample = nativeSaveConfigFixture({
    editorVersion: 'CNRELWin7.2.0', readableTemplate: true, integerStructure: true, integerListStructure,
    boundTemplate: true, templateEnabled: enabled,
  });
  const payload = container(sample);
  const cell = field(1, 2, graph(witness, name, options));
  const declarations = (options.declaredVariables ?? []).map(({name, type}) => msg(1, text(2, name), num(3, type)));
  return wrap(sample, Buffer.concat([
    replace(payload, 10, 2, Buffer.concat([msg(1, cell, ...(duplicate ? [cell] : [])), one(payload, 10)])),
    msg(4, msg(1, num(1, 1086324737), num(2, 1000000),
      ...(mount ? [msg(7, num(1, 3), mountLocator(graphId))] : []),
      ...(declarations.length ? [msg(8, num(1, 1), msg(11, ...declarations))] : []))),
    ...(options.placedGraphId ? [msg(5, msg(1, num(1, 10000), msg(2, num(1, 1073743003)),
      msg(6, num(1, 3), mountLocator(options.placedGraphId))))] : []),
    msg(46, msg(1, num(1, witness ? 200 : 100), num(2, witness ? 201 : 101)), msg(1, num(1, 20), num(2, 21))),
  ]));
}

function setup(t, target = gil(false), witness = gil(true)) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'miliastra-native-graph-'));
  t.after(() => fs.rmSync(workspace, {recursive: true, force: true}));
  const service = new Service({workspace, saveRoots: [], allowLive: false});
  const tool = toolRegistry(service).find(item => item.name === 'scene_copy_native_save_graph');
  const mapPath = path.join(workspace, 'target.gil'), witnessMapPath = path.join(workspace, 'witness.gil');
  fs.writeFileSync(mapPath, target);
  fs.writeFileSync(witnessMapPath, witness);
  const args = {mapPath, witnessMapPath, sourceSha256: sha(target), witnessSha256: sha(witness), levelIdentity, graphId, testCopyConfirmed: true};
  return {call: override => invokeTool(tool, {...args, ...override}), workspace, args};
}

test('native save graph MCP copies the whole witness graph and preserves the target context and source files', async t => {
  const target = gil(false), witness = gil(true);
  const {call, workspace, args} = setup(t, target, witness);
  const result = await call();
  assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent));
  const out = result.structuredContent;
  assert.equal(out.verification.status, 'static-readback-verified');
  assert.equal(out.verification.runtime, 'unknown');
  assert.equal(out.levelIdentity, levelIdentity);
  assert.equal(out.graphSha256, sha(graph(true)));
  assert.equal(path.dirname(out.mapPath), path.join(fs.realpathSync(workspace), 'scenes', 'saves'));
  const output = fs.readFileSync(out.mapPath);
  assert.equal(sha(output), out.outputSha256);
  const targetRoot = container(target), targetLibrary = one(targetRoot, 10);
  assert.deepEqual(container(output), replace(targetRoot, 10, 2, replace(targetLibrary, 1, 2, msg(1, graph(true)))));
  assert.deepEqual(fs.readFileSync(args.mapPath), target);
  assert.deepEqual(fs.readFileSync(args.witnessMapPath), witness);
  assert.deepEqual((await call()).structuredContent, out);
  const reuseAsInput = await call({mapPath: out.mapPath, sourceSha256: out.outputSha256});
  assert.equal(reuseAsInput.structuredContent.error.code, 'NATIVE_SAVE_GRAPH_OUTPUT_CONFLICT');
  const independentCopy = await call({mapPath: out.mapPath, sourceSha256: out.outputSha256, outputName: 'second-copy'});
  assert.equal(independentCopy.structuredContent.changed, false);
  assert.notEqual(independentCopy.structuredContent.mapPath, out.mapPath);
});

test('native save graph MCP rejects source drift, different identities and unverified context', async t => {
  const rejection = async (target, witness, code, override) => {
    const {call, workspace} = setup(t, target, witness);
    const result = await call(override);
    assert.equal(result.isError, true, JSON.stringify(result.structuredContent));
    assert.equal(result.structuredContent.error.code, code);
    assert.equal(fs.existsSync(path.join(workspace, 'scenes')), false);
  };
  const target = gil(false), witness = gil(true);
  const changeRoot = (bytes, id, wire, value) => wrap(bytes, replace(container(bytes), id, wire, value));
  await rejection(target, witness, 'NATIVE_SAVE_GRAPH_SOURCE_CHANGED', {witnessSha256: '0'.repeat(64)});
  await rejection(target, changeRoot(witness, 1, 0, 1073742002), 'NATIVE_SAVE_GRAPH_LEVEL_MISMATCH');
  await rejection(target, gil(true, {name: 'Other Graph'}), 'NATIVE_SAVE_GRAPH_GRAPH_MISMATCH');
  await rejection(target, gil(true, {duplicate: true}), 'NATIVE_SAVE_GRAPH_GRAPH_MISMATCH');
  await rejection(target, gil(true, {enabled: false}), 'NATIVE_SAVE_GRAPH_CONTEXT_MISMATCH');
  await rejection(target, gil(true, {mount: false}), 'NATIVE_SAVE_GRAPH_CONTEXT_MISMATCH');
  await rejection(target, changeRoot(witness, 6, 2, Buffer.alloc(0)), 'NATIVE_SAVE_GRAPH_CONTEXT_MISMATCH');
  await rejection(target, changeRoot(witness, 46, 2, msg(1, num(1, 200), num(2, 201), num(3, 1))), 'NATIVE_SAVE_GRAPH_CONTEXT_MISMATCH');
  await rejection(target, changeRoot(witness, 29, 2, text(1, 'CNRELWin7.1.0')), 'NATIVE_SAVE_GRAPH_UNSUPPORTED');
  await rejection(gil(false, {mount: false}), gil(true, {mount: false}), 'NATIVE_SAVE_GRAPH_UNSUPPORTED');
  await rejection(target, target, 'NATIVE_SAVE_GRAPH_UNSUPPORTED');
});

test('matching raw context cannot hide an ambiguous second player graph binding', async t => {
  const locator = (...ids) => msg(1, num(1, 1), ...ids, num(501, 20000));
  const component = (locators, ...kinds) => msg(7, ...kinds, msg(13, msg(1, ...locators)));
  const template = (components, ...kinds) => msg(1, num(1, 1086324737), ...kinds, ...components);
  const graphRef = num(2, graphId), playerKind = num(2, 1000000), graphComponent = num(1, 3);
  const regularLocator = locator(graphRef), regularComponent = component([regularLocator], graphComponent);
  const regularTemplate = template([regularComponent], playerKind);
  const withPlayer = (bytes, playerBytes) => wrap(bytes, replace(container(bytes), 4, 2, playerBytes));
  const malformed = [
    ['duplicate locator', template([component([regularLocator, regularLocator], graphComponent)], playerKind)],
    ['duplicate locator ID', template([component([regularLocator, locator(graphRef, graphRef)], graphComponent)], playerKind)],
    ['conflicting locator ID', template([component([regularLocator, locator(graphRef, num(2, graphId + 1))], graphComponent)], playerKind)],
    ['mixed locator wire types', template([component([regularLocator, locator(graphRef, text(2, 'wrong wire'))], graphComponent)], playerKind)],
    ['ambiguous component kind', template([regularComponent, component([regularLocator], graphComponent, num(1, 4))], playerKind)],
    ['invalid component kind', template([regularComponent, component([regularLocator], num(1, 4))], playerKind)],
    ['ambiguous template kind', Buffer.concat([regularTemplate, template([regularComponent], playerKind, num(2, 1000001))])],
  ];
  for (const [name, playerBytes] of malformed) {
    const target = withPlayer(gil(false), playerBytes), witness = withPlayer(gil(true), playerBytes);
    assert.deepEqual(one(container(target), 4), one(container(witness), 4), name);
    const {call, workspace, args} = setup(t, target, witness);
    const result = await call();
    assert.equal(result.structuredContent.error?.code, 'NATIVE_SAVE_GRAPH_UNSUPPORTED', name);
    assert.equal(fs.existsSync(path.join(workspace, 'scenes')), false, name);
    assert.deepEqual(fs.readFileSync(args.mapPath), target, name);
    assert.deepEqual(fs.readFileSync(args.witnessMapPath), witness, name);
  }
});

test('whole-graph copy rejects an incorrect native slot key without rebinding the witness', async t => {
  for (const options of [{nativeKey: 'TestRow'}, {nativeSetKey: 'TestRow'}]) {
    const {call, workspace} = setup(t, gil(false), gil(true, options));
    const result = await call();
    assert.equal(result.structuredContent.error?.code, 'NATIVE_SAVE_GRAPH_UNSUPPORTED');
    assert.equal(fs.existsSync(path.join(workspace, 'scenes')), false);
  }
});

test('whole-graph copy preserves ordinary integer-list variables alongside native RunSave', async t => {
  const options = {integerListStructure: true, ordinaryKey: 'RunSave'};
  const {call} = setup(t, gil(false, options), gil(true, options));
  const result = await call();
  assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent));
  assert.equal(result.structuredContent.slotKey, '1_chip_1');
  assert.equal(result.structuredContent.graphSha256, sha(graph(true, undefined, options)));
});

test('whole-graph copy preserves a declared ordinary structure-list variable on the same player', async t => {
  const options = {integerListStructure: true, typedOrdinaryKey: 'OtherRows',
    declaredVariables: [{name: 'OtherRows', type: 26}]};
  const {call} = setup(t, gil(false, options), gil(true, options));
  const result = await call();
  assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent));
  assert.equal(result.structuredContent.graphSha256, sha(graph(true, undefined, options)));
  for (const invalid of [
    {...options, ordinarySource: 8},
    {...options, declaredVariables: [{name: 'OtherRows', type: 8}]},
    {...options, declaredVariables: [...options.declaredVariables, {name: 'OtherRows', type: 26}]},
    {...options, declaredVariables: [...options.declaredVariables, {name: '1_chip_1', type: 26}]},
  ]) {
    const result = await setup(t, gil(false, invalid), gil(true, invalid)).call();
    assert.equal(result.structuredContent.error?.code, 'NATIVE_SAVE_GRAPH_UNSUPPORTED');
  }
});

test('a native Get with the wrong key cannot hide by omitting its graph affiliation', async t => {
  const {call, workspace} = setup(t, gil(false), gil(true, {nativeKey: 'TestRow', missingGetAffiliation: true}));
  const result = await call();
  assert.equal(result.structuredContent.error?.code, 'NATIVE_SAVE_GRAPH_UNSUPPORTED');
  assert.equal(fs.existsSync(path.join(workspace, 'scenes')), false);
});

const creationReceiverWitness = {
  integerListStructure: true, typedOrdinaryKey: 'OtherRows',
  declaredVariables: [{name: 'OtherRows', type: 26}],
};

test('the ordinary player-variable exception refuses a graph mounted on another placed entity', async t => {
  const options = {...creationReceiverWitness, placedGraphId: graphId};
  const {call, workspace} = setup(t, gil(false, options), gil(true, options));
  const result = await call();
  assert.equal(result.structuredContent.error?.code, 'NATIVE_SAVE_GRAPH_UNSUPPORTED');
  assert.equal(fs.existsSync(path.join(workspace, 'scenes')), false);
  const unrelated = {...options, placedGraphId: graphId + 1};
  const valid = await setup(t, gil(false, unrelated), gil(true, unrelated)).call();
  assert.equal(valid.structuredContent.graphSha256, sha(graph(true, undefined, unrelated)));
});

test('the ordinary player-variable exception requires matching creation node identities', async t => {
  for (const creationConcrete of [72, null]) {
    const options = {...creationReceiverWitness, creationConcrete};
    const {call, workspace} = setup(t, gil(false, options), gil(true, options));
    const result = await call();
    assert.equal(result.structuredContent.error?.code, 'NATIVE_SAVE_GRAPH_UNSUPPORTED');
    assert.equal(fs.existsSync(path.join(workspace, 'scenes')), false);
  }
});

test('the ordinary player-variable exception requires a typed creation event entity output', async t => {
  for (const creationOutput of [2, null]) {
    const options = {...creationReceiverWitness, creationOutput};
    const {call, workspace} = setup(t, gil(false, options), gil(true, options));
    const result = await call();
    assert.equal(result.structuredContent.error?.code, 'NATIVE_SAVE_GRAPH_UNSUPPORTED');
    assert.equal(fs.existsSync(path.join(workspace, 'scenes')), false);
  }
});
