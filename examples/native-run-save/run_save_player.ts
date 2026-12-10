import {defineSignal, g} from 'genshin-ts/runtime/core';

const capacity = __MCP_RUN_SAVE_MAX_LENGTH__;
const save = 1n, load = 2n, clear = 3n;
const okData = 1n, okEmpty = 2n, errRejected = 3n, errReadFailed = 4n;
const request = defineSignal('runSaveRequest', [
  ['reqId', 'int'], ['op', 'int'], ['declaredLen', 'int'], ['checksum', 'int'], ['data', 'int_list'],
] as const);
const ack = defineSignal('client:runSaveAck', [
  ['player', 'entity'], ['reqId', 'int'], ['status', 'int'],
  ['declaredLen', 'int'], ['checksum', 'int'], ['data', 'int_list'],
] as const);

g.server({id: __MCP_GRAPH_ID__, name: __MCP_GRAPH_NAME__, variables: {lastReqId: 0n}})
  .onSignal(request, (evt, f) => {
    // Lua ServerSignal is broadcast. The experiment has exactly one on-field player.
    const player = f.getSelfEntity();
    const players = f.getListOfPlayerEntitiesOnTheField();
    if (f.getListLength(players) !== 1n) return;
    if (f.getCorrespondingValueFromList(players, 0n) !== player) return;

    const {reqId, op, declaredLen, checksum, data} = evt.params;
    // Err replies carry a typed dummy value, which the client never exposes as data.
    // The compiler requires an element to construct a constant list.
    const len = f.getListLength(data);
    if (reqId <= f.get('lastReqId') || declaredLen !== len || len > capacity ||
        (op !== save && op !== load && op !== clear) || (op !== save && len !== 0n)) {
      f.sendSignal(ack, player, reqId, errRejected, 1n, 0n, f.assemblyList([0n], 'int'));
      return;
    }

    // Two modular folds, one int32 on the wire. Products fit in signed int32.
    let high = 0n, low = 0n, valid = true;
    for (const value of data) {
      if (value < -2147483647n || value > 2147483647n) valid = false;
      high = f.moduloOperation(f.moduloOperation(high * 251n + f.moduloOperation(value, 32749n), 32749n) + 32749n, 32749n);
      low = f.moduloOperation(f.moduloOperation(low * 263n + f.moduloOperation(value, 32719n), 32719n) + 32719n, 32719n);
    }
    if (!valid || high * 32719n + low !== checksum) {
      f.sendSignal(ack, player, reqId, errRejected, 1n, 0n, f.assemblyList([0n], 'int'));
      return;
    }

    f.set('lastReqId', reqId);
    if (op !== load) {
      // CLEAR carries a verified empty list. The packer always writes one row.
      f.setCustomVariable(player, '__MCP_NATIVE_SAVE_WRITE__', data, false);
    }

    const rows = f.getCustomVariable(player, '__MCP_NATIVE_SAVE_ROW_COUNT__').asType('int_list');
    if (f.getListLength(rows) === 1n) {
      const readback = f.getCustomVariable(player, '__MCP_NATIVE_SAVE_READ__').asType('int_list');
      const actualLen = f.getListLength(readback);
      if (actualLen > capacity || (op !== load && actualLen !== declaredLen)) {
        f.sendSignal(ack, player, reqId, errReadFailed, 1n, 0n, f.assemblyList([0n], 'int'));
        return;
      }

      let actualHigh = 0n, actualLow = 0n, readable = true;
      for (const value of readback) {
        if (value < -2147483647n || value > 2147483647n) readable = false;
        actualHigh = f.moduloOperation(f.moduloOperation(actualHigh * 251n + f.moduloOperation(value, 32749n), 32749n) + 32749n, 32749n);
        actualLow = f.moduloOperation(f.moduloOperation(actualLow * 263n + f.moduloOperation(value, 32719n), 32719n) + 32719n, 32719n);
      }
      const actualChecksum = actualHigh * 32719n + actualLow;
      if (!readable || (op !== load && actualChecksum !== checksum)) {
        f.sendSignal(ack, player, reqId, errReadFailed, 1n, 0n, f.assemblyList([0n], 'int'));
        return;
      }

      let status = okData;
      if (actualLen === 0n) status = okEmpty;
      f.sendSignal(ack, player, reqId, status, actualLen, actualChecksum, readback);
    } else {
      f.sendSignal(ack, player, reqId, errReadFailed, 1n, 0n, f.assemblyList([0n], 'int'));
    }
  });
