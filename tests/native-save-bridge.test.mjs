import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {stripTypeScriptTypes} from 'node:module';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {inspectGia} from '../src/adapter.mjs';
import {Service} from '../src/core.mjs';
import {runSaveProbeSources} from '../examples/native-run-save/probe-sources.mjs';

const example = new URL('../examples/native-run-save/', import.meta.url);
const compileSource = () => runSaveProbeSources(64).playerGraphCode
  .replace('__MCP_GRAPH_ID__', '1073741825').replace('__MCP_GRAPH_NAME__', "'RunSaveProbe'");
const WRITE = '__MCP_NATIVE_SAVE_WRITE__';
const ROW_COUNT = '__MCP_NATIVE_SAVE_ROW_COUNT__';
const READ = '__MCP_NATIVE_SAVE_READ__';
const [SAVE, LOAD, CLEAR] = [1n, 2n, 3n];
const [OK_DATA, OK_EMPTY, ERR_REJECTED, ERR_READ_FAILED] = [1n, 2n, 3n, 4n];
const data = Array.from({length: 64}, (_, index) => BigInt(
  [-2147483647 + index, 2147483647 - index, 0, 17, -32][index % 5],
));
const checksum = values => {
  const fold = (modulus, factor) => values.reduce((acc, value) =>
    ((acc * factor + value) % modulus + modulus) % modulus, 0n);
  return fold(32749n, 251n) * 32719n + fold(32719n, 263n);
};

function bridgeHarness({rows, fieldPlayers = ['mounted-player']} = {}) {
  const state = {rows, writes: 0, ack: [], slotReads: 0, lastReqId: 0n};
  const server = options => {
    assert.equal(options.variables.lastReqId, 0n);
    return {onSignal: (signal, handler) => {
      assert.equal(signal.name, 'runSaveRequest');
      assert.deepEqual(signal.parameters, [
        ['reqId', 'int'], ['op', 'int'], ['declaredLen', 'int'], ['checksum', 'int'], ['data', 'int_list'],
      ]);
      state.receive = handler;
    }};
  };
  const defineSignal = (name, parameters) => ({name, parameters});
  const src = stripTypeScriptTypes(compileSource()).replace(/^import .*\n/m, '');
  new Function('g', 'defineSignal', src)({server}, defineSignal);
  const checkPlayer = player => assert.equal(player, 'mounted-player');
  const f = {
    getSelfEntity: () => 'mounted-player',
    getListOfPlayerEntitiesOnTheField: () => fieldPlayers,
    getListLength: list => BigInt(list.length),
    getCorrespondingValueFromList: (list, index) => list[Number(index)],
    assemblyList: (items, type) => { assert.equal(type, 'int'); return [...items]; },
    moduloOperation: (a, b) => a % b,
    get: key => { assert.equal(key, 'lastReqId'); return state.lastReqId; },
    set: (key, value) => { assert.equal(key, 'lastReqId'); state.lastReqId = value; },
    getCustomVariable: (player, key) => ({asType: type => {
      checkPlayer(player);
      assert.equal(type, 'int_list');
      if (key === ROW_COUNT) return state.rows === undefined ? [] : state.rows;
      assert.equal(key, READ);
      state.slotReads++;
      assert.equal(state.rows.length, 1);
      return state.rows[0].data;
    }}),
    setCustomVariable: (player, key, value, trigger) => {
      checkPlayer(player);
      assert.equal(key, WRITE);
      assert.equal(trigger, false);
      state.rows = [{data: [...value]}];
      state.writes++;
    },
    sendSignal: (signal, player, reqId, status, declaredLen, sum, values) => {
      checkPlayer(player);
      assert.equal(signal.name, 'client:runSaveAck');
      assert.deepEqual(signal.parameters, [
        ['player', 'entity'], ['reqId', 'int'], ['status', 'int'], ['declaredLen', 'int'],
        ['checksum', 'int'], ['data', 'int_list'],
      ]);
      assert.equal(declaredLen, BigInt(values.length));
      assert.equal(sum, checksum(values));
      state.ack.push({reqId, status, values: [...values]});
    },
  };
  state.send = (reqId, op, values = [], declaredLen = BigInt(values.length), sum = checksum(values)) => {
    const before = state.ack.length;
    state.receive({params: {reqId, op, declaredLen, checksum: sum, data: values}}, f);
    assert.ok(state.ack.length - before <= 1, 'one response at most');
    return state.ack.length > before ? state.ack.at(-1) : undefined;
  };
  return state;
}

test('graph round-trips 64 elements, clears to a present row and separates unreadable from empty', () => {
  const graph = bridgeHarness();
  assert.deepEqual(graph.send(1n, LOAD), {reqId: 1n, status: ERR_READ_FAILED, values: [0n]});
  assert.deepEqual(graph.send(2n, SAVE, data), {reqId: 2n, status: OK_DATA, values: data});
  assert.equal(graph.slotReads, 1, 'write ACK must use the slot readback');
  assert.deepEqual(graph.send(3n, LOAD), {reqId: 3n, status: OK_DATA, values: data});
  assert.deepEqual(graph.send(4n, CLEAR), {reqId: 4n, status: OK_EMPTY, values: []});
  assert.deepEqual(graph.rows, [{data: []}]);
  assert.deepEqual(graph.send(5n, LOAD), {reqId: 5n, status: OK_EMPTY, values: []});
  assert.equal(graph.writes, 2);

  const corrupted = bridgeHarness({rows: [{data}, {data}]});
  assert.equal(corrupted.send(1n, LOAD).status, ERR_READ_FAILED);
  assert.equal(corrupted.slotReads, 0);
});

test('graph rejects stale, overlong, damaged or invalid writes and preserves every old element', () => {
  const graph = bridgeHarness({rows: [{data: [...data]}]});
  assert.equal(graph.send(1n, LOAD).status, OK_DATA);
  for (const outcome of [
    graph.send(1n, SAVE, [42n]),
    graph.send(2n, SAVE, [...data, 42n]),
    graph.send(3n, SAVE, data.slice(0, 63), 64n, checksum(data)),
    graph.send(4n, SAVE, data, 64n, checksum(data) + 1n),
    graph.send(5n, SAVE, [-2147483648n]),
    graph.send(6n, CLEAR, [10n]),
    graph.send(7n, 77n, []),
  ]) {
    assert.equal(outcome.status, ERR_REJECTED);
    assert.deepEqual(outcome.values, [0n], 'the prior slot must never be an error payload');
  }
  assert.equal(graph.writes, 0);
  assert.deepEqual(graph.send(8n, LOAD).values, data);
});

test('broadcast requests never mutate a different or ambiguous player', () => {
  for (const fieldPlayers of [[], ['other-player'], ['mounted-player', 'other-player']]) {
    const graph = bridgeHarness({fieldPlayers});
    assert.equal(graph.send(1n, SAVE, [42n]), undefined);
    assert.equal(graph.writes, 0);
  }
});

test('one declared experiment length configures the graph and non-public Lua parameter', () => {
  for (const length of [17, 64]) {
    const {playerGraphCode, probeScript} = runSaveProbeSources(length);
    assert.ok(playerGraphCode.includes(`const capacity = ${length}n;`));
    assert.ok(!playerGraphCode.includes('__MCP_RUN_SAVE_MAX_LENGTH__'));
    assert.deepEqual(probeScript.variables, [{name: 'length', type: 'integer', value: length, public: false}]);
  }
  for (const invalid of [0, 64.5, '64', 1001]) assert.throws(() => runSaveProbeSources(invalid), RangeError);
});

test('actual Genshin-TS compiles the player graph source', async t => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'miliastra-run-save-bridge-'));
  t.after(() => fs.rmSync(workspace, {recursive: true, force: true}));
  const service = new Service({workspace, saveRoots: [], allowLive: false});
  const [compiled] = await service.compileTogether([{code: compileSource()}], {requireComplete: true});
  const graph = inspectGia(fs.readFileSync(compiled));
  assert.equal(graph.id, 1073741825);
  const [ir] = JSON.parse(fs.readFileSync(compiled.slice(0, -4) + '.json', 'utf8'));
  assert.equal(graph.nodeCount, ir.nodes.length, 'compiled nodes must all have IR evidence for native lowering');
  assert.ok(graph.nodeCount > 0);
  assert.ok(graph.editorCount.total < 3000, JSON.stringify(graph.editorCount));
  console.log('RUN_SAVE_COMPILED', graph.nodeCount, graph.editorCount.total);
});

const lua = [process.env.MILIASTRA_TEST_LUA, 'lua5.3', 'texlua', 'lua'].filter(Boolean).find(executable =>
  !spawnSync(executable, ['--version'], {encoding: 'utf8'}).error);
test('Lua sends exact integer list, rejects malformed input, and verifies matching readback', {skip: !lua}, () => {
  const testScript = fileURLToPath(new URL('./fixtures/run-save-bridge.lua', import.meta.url));
  const modulePath = fileURLToPath(new URL('run_save_bridge.lua', example));
  const probePath = fileURLToPath(new URL('run_save_probe.lua', example));
  const result = spawnSync(lua, [testScript, modulePath, String(checksum(data)), probePath], {encoding: 'utf8'});
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /RUN_SAVE_LUA_OK/);
  assert.match(result.stdout, /RUN_SAVE_PROBE_LUA_OK .*reject_cases=5 late_ack_ignored=true/);
  console.log(result.stdout.trim());
});
