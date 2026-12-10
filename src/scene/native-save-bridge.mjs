import {nativeSaveBuildMarkers} from './native-save-build.mjs';
import {nativeSaveSlotKey} from './save-config.mjs';

const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;
const CHECKSUM_MOD = 1000003;
const CHECKSUM_BASE = 131;

export const SAVE_BRIDGE_STATUS = Object.freeze({
  OK_DATA: 1,
  OK_EMPTY: 2,
  ERR_REJECTED: 3,
  ERR_READ_FAILED: 4,
});

export const SAVE_BRIDGE_LIMITS = Object.freeze({
  outerLength: 5,
  innerLength: 100,
  maxInts: 500,
  slotKey: nativeSaveSlotKey,
});

export const SAVE_BRIDGE_SIGNALS = Object.freeze([
  Object.freeze({
    name: 'NS_SAVE_REQ',
    parameters: Object.freeze([
      Object.freeze({name: 'reqId', type: 'integer'}),
      Object.freeze({name: 'declaredLen', type: 'integer'}),
      Object.freeze({name: 'checksum', type: 'integer'}),
      Object.freeze({name: 'data', type: 'integerList'}),
    ]),
  }),
  Object.freeze({
    name: 'NS_LOAD_REQ',
    parameters: Object.freeze([
      Object.freeze({name: 'reqId', type: 'integer'}),
    ]),
  }),
  Object.freeze({
    name: 'NS_CLEAR_REQ',
    parameters: Object.freeze([
      Object.freeze({name: 'reqId', type: 'integer'}),
    ]),
  }),
  Object.freeze({
    name: 'NS_SAVE_ACK',
    parameters: Object.freeze([
      Object.freeze({name: 'reqId', type: 'integer'}),
      Object.freeze({name: 'status', type: 'integer'}),
      Object.freeze({name: 'len', type: 'integer'}),
      Object.freeze({name: 'checksum', type: 'integer'}),
    ]),
  }),
  Object.freeze({
    name: 'NS_LOAD_ACK',
    parameters: Object.freeze([
      Object.freeze({name: 'reqId', type: 'integer'}),
      Object.freeze({name: 'status', type: 'integer'}),
      Object.freeze({name: 'len', type: 'integer'}),
      Object.freeze({name: 'checksum', type: 'integer'}),
      Object.freeze({name: 'data', type: 'integerList'}),
    ]),
  }),
]);

function isInt32(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= INT32_MIN && value <= INT32_MAX;
}

function isInt32Array(data) {
  return Array.isArray(data) && data.every(isInt32);
}

/**
 * Deterministic, overflow-safe int32 checksum shared identically across
 * JS, Lua 5.3+, and Genshin-TS server node graphs (moduloOperation).
 * Empty array returns 0. Throws on non-int32 inputs.
 */
export function computeSaveChecksum(data) {
  if (!Array.isArray(data)) {
    throw new TypeError('Save payload must be an array of signed 32-bit integers.');
  }
  let acc = 0;
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    if (!isInt32(v)) {
      throw new RangeError(`Save payload element at index ${i} is not a signed 32-bit integer.`);
    }
    const norm = ((v % CHECKSUM_MOD) + CHECKSUM_MOD) % CHECKSUM_MOD;
    acc = (acc * CHECKSUM_BASE + norm + 1) % CHECKSUM_MOD;
  }
  return acc;
}

export function generateSaveBridgeServerTs({graphId, graphName}) {
  if (!Number.isInteger(graphId) || graphId <= 0 || graphId > 0xffffffff) {
    throw new RangeError('graphId must be a positive uint32 integer.');
  }
  if (typeof graphName !== 'string' || !graphName.length) {
    throw new TypeError('graphName must be a non-empty string.');
  }
  const readMarker = JSON.stringify(nativeSaveBuildMarkers.read);
  const writeMarker = JSON.stringify(nativeSaveBuildMarkers.write);
  const mod = `${CHECKSUM_MOD}n`;
  const base = `${CHECKSUM_BASE}n`;
  const {OK_DATA, OK_EMPTY, ERR_REJECTED, ERR_READ_FAILED} = SAVE_BRIDGE_STATUS;

  return `import { g, defineSignal } from 'genshin-ts/runtime/core';

const NS_SAVE_REQ = defineSignal('NS_SAVE_REQ', [
  ['reqId', 'int'],
  ['declaredLen', 'int'],
  ['checksum', 'int'],
  ['data', 'int_list'],
] as const);
const NS_LOAD_REQ = defineSignal('NS_LOAD_REQ', [['reqId', 'int']] as const);
const NS_CLEAR_REQ = defineSignal('NS_CLEAR_REQ', [['reqId', 'int']] as const);
const NS_SAVE_ACK = defineSignal('client:NS_SAVE_ACK', [
  ['player', 'entity'],
  ['reqId', 'int'],
  ['status', 'int'],
  ['len', 'int'],
  ['checksum', 'int'],
] as const);
const NS_LOAD_ACK = defineSignal('client:NS_LOAD_ACK', [
  ['player', 'entity'],
  ['reqId', 'int'],
  ['status', 'int'],
  ['len', 'int'],
  ['checksum', 'int'],
  ['data', 'int_list'],
] as const);

g.server({ id: ${graphId}, name: ${JSON.stringify(graphName)} })
  // Scope: .onSignal(...) handlers target single-player / per-player-room instances;
  // verify evt.signalSourceEntity filtering on CN 7.2 if expanded to multi-player rooms.
  .onSignal(NS_SAVE_REQ, (evt, f) => {
    const player = evt.eventSourceEntity;
    const reqId = evt.params.reqId;
    const declaredLen = evt.params.declaredLen;
    const expectedChecksum = evt.params.checksum;
    const payload = evt.params.data;
    const lastReqId = f.getCustomVariable(player, 'NS_LAST_REQ_ID').asType('int');
    if (reqId <= lastReqId) {
      f.sendSignal(NS_SAVE_ACK, player, reqId, ${ERR_REJECTED}n, 0n, 0n);
    } else {
      const actualLen = f.getListLength(payload);
      if (actualLen !== declaredLen || actualLen < 1n || actualLen > ${SAVE_BRIDGE_LIMITS.maxInts}n) {
        f.sendSignal(NS_SAVE_ACK, player, reqId, ${ERR_REJECTED}n, 0n, 0n);
      } else {
        const accVar = f.getLocalVariable(0n);
        const idxVar = f.getLocalVariable(0n);
        const c0 = f.emptyLocalVariableList('int');
        const c1 = f.emptyLocalVariableList('int');
        const c2 = f.emptyLocalVariableList('int');
        const c3 = f.emptyLocalVariableList('int');
        const c4 = f.emptyLocalVariableList('int');
        f.listIterationLoop(payload, (val) => {
          const rem = f.moduloOperation(val, ${mod});
          const norm = f.moduloOperation(f.addition(rem, ${mod}), ${mod});
          const nextAcc = f.moduloOperation(f.addition(f.addition(f.multiplication(accVar.value, ${base}), norm), 1n), ${mod});
          f.setLocalVariable(accVar.localVariable, nextAcc);
          const i = idxVar.value;
          if (i < 100n) {
            f.insertValueIntoList(c0.value, i, val);
          } else if (i < 200n) {
            f.insertValueIntoList(c1.value, f.subtraction(i, 100n), val);
          } else if (i < 300n) {
            f.insertValueIntoList(c2.value, f.subtraction(i, 200n), val);
          } else if (i < 400n) {
            f.insertValueIntoList(c3.value, f.subtraction(i, 300n), val);
          } else {
            f.insertValueIntoList(c4.value, f.subtraction(i, 400n), val);
          }
          f.setLocalVariable(idxVar.localVariable, f.addition(i, 1n));
        });
        if (accVar.value !== expectedChecksum) {
          f.sendSignal(NS_SAVE_ACK, player, reqId, ${ERR_REJECTED}n, 0n, 0n);
        } else {
          f.setCustomVariable(player, 'NS_LAST_REQ_ID', reqId, false);
          if (actualLen <= 100n) {
            f.setCustomVariable(player, ${writeMarker}, f.assemblyDictionary([
              { k: 0n, v: c0.value },
            ]), false);
          } else if (actualLen <= 200n) {
            f.setCustomVariable(player, ${writeMarker}, f.assemblyDictionary([
              { k: 0n, v: c0.value },
              { k: 1n, v: c1.value },
            ]), false);
          } else if (actualLen <= 300n) {
            f.setCustomVariable(player, ${writeMarker}, f.assemblyDictionary([
              { k: 0n, v: c0.value },
              { k: 1n, v: c1.value },
              { k: 2n, v: c2.value },
            ]), false);
          } else if (actualLen <= 400n) {
            f.setCustomVariable(player, ${writeMarker}, f.assemblyDictionary([
              { k: 0n, v: c0.value },
              { k: 1n, v: c1.value },
              { k: 2n, v: c2.value },
              { k: 3n, v: c3.value },
            ]), false);
          } else {
            f.setCustomVariable(player, ${writeMarker}, f.assemblyDictionary([
              { k: 0n, v: c0.value },
              { k: 1n, v: c1.value },
              { k: 2n, v: c2.value },
              { k: 3n, v: c3.value },
              { k: 4n, v: c4.value },
            ]), false);
          }
          const rbRows = f.getCustomVariable(player, ${readMarker}).asDict('int', 'int_list');
          const rbFlat = f.emptyLocalVariableList('int');
          if (f.queryDictionarySLength(rbRows) > 0n) {
            f.concatenateList(rbFlat.value, f.queryDictionaryValueByKey(rbRows, 0n));
          }
          if (f.queryDictionarySLength(rbRows) > 1n) {
            f.concatenateList(rbFlat.value, f.queryDictionaryValueByKey(rbRows, 1n));
          }
          if (f.queryDictionarySLength(rbRows) > 2n) {
            f.concatenateList(rbFlat.value, f.queryDictionaryValueByKey(rbRows, 2n));
          }
          if (f.queryDictionarySLength(rbRows) > 3n) {
            f.concatenateList(rbFlat.value, f.queryDictionaryValueByKey(rbRows, 3n));
          }
          if (f.queryDictionarySLength(rbRows) > 4n) {
            f.concatenateList(rbFlat.value, f.queryDictionaryValueByKey(rbRows, 4n));
          }
          const rbAcc = f.getLocalVariable(0n);
          f.listIterationLoop(rbFlat.value, (val) => {
            const rem = f.moduloOperation(val, ${mod});
            const norm = f.moduloOperation(f.addition(rem, ${mod}), ${mod});
            const nextAcc = f.moduloOperation(f.addition(f.addition(f.multiplication(rbAcc.value, ${base}), norm), 1n), ${mod});
            f.setLocalVariable(rbAcc.localVariable, nextAcc);
          });
          if (f.getListLength(rbFlat.value) === actualLen && rbAcc.value === expectedChecksum) {
            f.sendSignal(NS_SAVE_ACK, player, reqId, ${OK_DATA}n, actualLen, expectedChecksum);
          } else {
            f.sendSignal(NS_SAVE_ACK, player, reqId, ${ERR_READ_FAILED}n, 0n, 0n);
          }
        }
      }
    }
  })
  .onSignal(NS_LOAD_REQ, (evt, f) => {
    const player = evt.eventSourceEntity;
    const reqId = evt.params.reqId;
    const rows = f.getCustomVariable(player, ${readMarker}).asDict('int', 'int_list');
    const outList = f.emptyLocalVariableList('int');
    if (f.queryDictionarySLength(rows) === 0n) {
      f.sendSignal(NS_LOAD_ACK, player, reqId, ${OK_EMPTY}n, 0n, 0n, outList.value);
    } else if (f.queryDictionarySLength(rows) > ${SAVE_BRIDGE_LIMITS.outerLength}n) {
      f.sendSignal(NS_LOAD_ACK, player, reqId, ${ERR_READ_FAILED}n, 0n, 0n, outList.value);
    } else {
      if (f.queryDictionarySLength(rows) > 0n) {
        f.concatenateList(outList.value, f.queryDictionaryValueByKey(rows, 0n));
      }
      if (f.queryDictionarySLength(rows) > 1n) {
        f.concatenateList(outList.value, f.queryDictionaryValueByKey(rows, 1n));
      }
      if (f.queryDictionarySLength(rows) > 2n) {
        f.concatenateList(outList.value, f.queryDictionaryValueByKey(rows, 2n));
      }
      if (f.queryDictionarySLength(rows) > 3n) {
        f.concatenateList(outList.value, f.queryDictionaryValueByKey(rows, 3n));
      }
      if (f.queryDictionarySLength(rows) > 4n) {
        f.concatenateList(outList.value, f.queryDictionaryValueByKey(rows, 4n));
      }
      const outLen = f.getListLength(outList.value);
      if (outLen === 0n) {
        f.sendSignal(NS_LOAD_ACK, player, reqId, ${OK_EMPTY}n, 0n, 0n, outList.value);
      } else {
        const outAcc = f.getLocalVariable(0n);
        f.listIterationLoop(outList.value, (val) => {
          const rem = f.moduloOperation(val, ${mod});
          const norm = f.moduloOperation(f.addition(rem, ${mod}), ${mod});
          const nextAcc = f.moduloOperation(f.addition(f.addition(f.multiplication(outAcc.value, ${base}), norm), 1n), ${mod});
          f.setLocalVariable(outAcc.localVariable, nextAcc);
        });
        f.sendSignal(NS_LOAD_ACK, player, reqId, ${OK_DATA}n, outLen, outAcc.value, outList.value);
      }
    }
  })
  .onSignal(NS_CLEAR_REQ, (evt, f) => {
    const player = evt.eventSourceEntity;
    const reqId = evt.params.reqId;
    const lastReqId = f.getCustomVariable(player, 'NS_LAST_REQ_ID').asType('int');
    if (reqId <= lastReqId) {
      f.sendSignal(NS_SAVE_ACK, player, reqId, ${ERR_REJECTED}n, 0n, 0n);
    } else {
      f.setCustomVariable(player, 'NS_LAST_REQ_ID', reqId, false);
      f.setCustomVariable(player, ${writeMarker}, [] as bigint[], false);
      const rbRows = f.getCustomVariable(player, ${readMarker}).asDict('int', 'int_list');
      if (f.queryDictionarySLength(rbRows) === 0n) {
        f.sendSignal(NS_SAVE_ACK, player, reqId, ${OK_EMPTY}n, 0n, 0n);
      } else {
        f.sendSignal(NS_SAVE_ACK, player, reqId, ${ERR_READ_FAILED}n, 0n, 0n);
      }
    }
  });
`;
}

export function generateSaveBridgeLua(options = {}) {
  const maxInts = options.maxInts ?? SAVE_BRIDGE_LIMITS.maxInts;
  const {OK_DATA, OK_EMPTY, ERR_REJECTED, ERR_READ_FAILED} = SAVE_BRIDGE_STATUS;

  return `-- Native Save Bridge Client (Lua 5.3+)
-- Contract: RunSave { data: int[100] } x 5 rows (max ${maxInts} signed int32 values)
local SaveBridge = {}

SaveBridge.STATUS = {
  OK_DATA = ${OK_DATA},
  OK_EMPTY = ${OK_EMPTY},
  ERR_REJECTED = ${ERR_REJECTED},
  ERR_READ_FAILED = ${ERR_READ_FAILED},
}

SaveBridge.LIMITS = {
  outerLength = ${SAVE_BRIDGE_LIMITS.outerLength},
  innerLength = ${SAVE_BRIDGE_LIMITS.innerLength},
  maxInts = ${maxInts},
}

local INT32_MIN = ${INT32_MIN}
local INT32_MAX = ${INT32_MAX}
local CHECKSUM_MOD = ${CHECKSUM_MOD}
local CHECKSUM_BASE = ${CHECKSUM_BASE}

local nextReqId = 0
local pending = {}
local handlersRegistered = false
local boundScript = nil
local unhandledSaveAckListener = nil

local function isValidInt32(value)
  if type(value) ~= "number" then
    return false
  end
  if value ~= value then
    return false
  end
  if math.type ~= nil then
    if math.type(value) ~= "integer" then
      return false
    end
  elseif math.floor(value) ~= value then
    return false
  end
  return value >= INT32_MIN and value <= INT32_MAX
end

local function validateInt32List(data)
  if type(data) ~= "table" then
    return false, nil
  end
  local count = 0
  for k, _ in pairs(data) do
    if not isValidInt32(k) or k < 1 then
      return false, nil
    end
    count = count + 1
  end
  if count < 1 or count > SaveBridge.LIMITS.maxInts then
    return false, nil
  end
  local clean = {}
  for i = 1, count do
    local v = data[i]
    if not isValidInt32(v) then
      return false, nil
    end
    clean[i] = v
  end
  return true, clean
end

function SaveBridge.computeSaveChecksum(data)
  local acc = 0
  for i = 1, #data do
    local v = data[i]
    local norm = ((v % CHECKSUM_MOD) + CHECKSUM_MOD) % CHECKSUM_MOD
    acc = (acc * CHECKSUM_BASE + norm + 1) % CHECKSUM_MOD
  end
  return acc
end

local function allocateReqId()
  nextReqId = nextReqId + 1
  return nextReqId
end

local function handleSaveAck(_name, params)
  if type(params) ~= "table" then
    return
  end
  local reqId = params[1]
  local status = params[2]
  local len = params[3] or 0
  local checksum = params[4] or 0
  if status ~= SaveBridge.STATUS.OK_DATA
    and status ~= SaveBridge.STATUS.OK_EMPTY
    and status ~= SaveBridge.STATUS.ERR_REJECTED
    and status ~= SaveBridge.STATUS.ERR_READ_FAILED then
    status = SaveBridge.STATUS.ERR_READ_FAILED
  end
  local entry = pending[reqId]
  if entry == nil then
    if unhandledSaveAckListener ~= nil then
      unhandledSaveAckListener({
        reqId = reqId,
        status = status,
        len = len,
        checksum = checksum,
      })
    end
    return
  end
  pending[reqId] = nil
  if entry.callback ~= nil then
    entry.callback({
      reqId = reqId,
      status = status,
      len = len,
      checksum = checksum,
    })
  end
end

local function handleLoadAck(_name, params)
  if type(params) ~= "table" then
    return
  end
  local reqId = params[1]
  local status = params[2]
  local declaredLen = params[3] or 0
  local checksum = params[4] or 0
  local data = params[5]
  local entry = pending[reqId]
  if entry == nil then
    return
  end
  pending[reqId] = nil

  if status == SaveBridge.STATUS.OK_EMPTY then
    if declaredLen == 0 and (data == nil or (type(data) == "table" and next(data) == nil)) and checksum == 0 then
      if entry.callback ~= nil then
        entry.callback({
          reqId = reqId,
          status = SaveBridge.STATUS.OK_EMPTY,
          len = 0,
          checksum = 0,
          data = {},
        })
      end
      return
    end
    status = SaveBridge.STATUS.ERR_READ_FAILED
  elseif status == SaveBridge.STATUS.OK_DATA then
    local ok, clean = validateInt32List(data)
    if ok and #clean == declaredLen and SaveBridge.computeSaveChecksum(clean) == checksum then
      if entry.callback ~= nil then
        entry.callback({
          reqId = reqId,
          status = SaveBridge.STATUS.OK_DATA,
          len = declaredLen,
          checksum = checksum,
          data = clean,
        })
      end
      return
    end
    status = SaveBridge.STATUS.ERR_READ_FAILED
  else
    status = SaveBridge.STATUS.ERR_READ_FAILED
  end

  if entry.callback ~= nil then
    entry.callback({
      reqId = reqId,
      status = SaveBridge.STATUS.ERR_READ_FAILED,
      len = 0,
      checksum = 0,
      data = {},
    })
  end
end

local function ensureHandlers()
  if handlersRegistered then
    return
  end
  handlersRegistered = true
  if boundScript ~= nil then
    boundScript:RegisterServerSignalHandler("NS_SAVE_ACK", handleSaveAck)
    boundScript:RegisterServerSignalHandler("NS_LOAD_ACK", handleLoadAck)
  else
    script:RegisterServerSignalHandler("NS_SAVE_ACK", handleSaveAck)
    script:RegisterServerSignalHandler("NS_LOAD_ACK", handleLoadAck)
  end
end

function SaveBridge.bind(hostScript)
  if hostScript ~= nil and hostScript ~= boundScript then
    boundScript = hostScript
    handlersRegistered = false
  end
  ensureHandlers()
end

function SaveBridge.setUnhandledSaveAckListener(listener)
  unhandledSaveAckListener = listener
end

function SaveBridge.save(data, callback)
  ensureHandlers()
  local ok, clean = validateInt32List(data)
  if not ok then
    local rejected = {
      reqId = 0,
      status = SaveBridge.STATUS.ERR_REJECTED,
      len = 0,
      checksum = 0,
    }
    if callback ~= nil then
      callback(rejected)
    end
    return rejected
  end

  local reqId = allocateReqId()
  local declaredLen = #clean
  local checksum = SaveBridge.computeSaveChecksum(clean)
  pending[reqId] = { kind = "save", callback = callback }

  local signal = game.ServerSignal("NS_SAVE_REQ")
  signal:AddInt(reqId)
  signal:AddInt(declaredLen)
  signal:AddInt(checksum)
  signal:AddIntList(clean)
  signal:SendSignal()
  return reqId
end

function SaveBridge.load(callback)
  ensureHandlers()
  local reqId = allocateReqId()
  pending[reqId] = { kind = "load", callback = callback }

  local signal = game.ServerSignal("NS_LOAD_REQ")
  signal:AddInt(reqId)
  signal:SendSignal()
  return reqId
end

function SaveBridge.clear(callback)
  ensureHandlers()
  local reqId = allocateReqId()
  pending[reqId] = { kind = "clear", callback = callback }

  local signal = game.ServerSignal("NS_CLEAR_REQ")
  signal:AddInt(reqId)
  signal:SendSignal()
  return reqId
end

function SaveBridge.failTimedOut(reqId)
  local entry = pending[reqId]
  if entry == nil then
    return false
  end
  pending[reqId] = nil
  if entry.callback ~= nil then
    entry.callback({
      reqId = reqId,
      status = SaveBridge.STATUS.ERR_READ_FAILED,
      len = 0,
      checksum = 0,
      data = {},
    })
  end
  return true
end

return SaveBridge
`;
}

export function createSaveBridgeVerifier(options = {}) {
  const outerLength = options.outerLength ?? SAVE_BRIDGE_LIMITS.outerLength;
  const innerLength = options.innerLength ?? SAVE_BRIDGE_LIMITS.innerLength;
  const maxInts = options.maxInts ?? outerLength * innerLength;
  const {OK_DATA, OK_EMPTY, ERR_REJECTED, ERR_READ_FAILED} = SAVE_BRIDGE_STATUS;

  let clientReqId = 0;
  let lastReqId = 0;
  let rows = [];

  const splitChunks = data => {
    const chunks = [];
    for (let offset = 0; offset < data.length; offset += innerLength) {
      chunks.push(data.slice(offset, offset + innerLength));
    }
    return chunks;
  };

  const inspectState = () => ({
    runtimeVerified: false,
    verificationScope: 'offline-contract-verifier (not CN 7.2 live editor/runtime playtest)',
    slotKey: SAVE_BRIDGE_LIMITS.slotKey,
    outerLength,
    innerLength,
    maxInts,
    lastReqId,
    rows: rows.map(row => [...row]),
    flatData: rows.flat(),
  });

  const save = (data, opts = {}) => {
    const bypassClient = opts.bypassClientValidation === true;
    if (!bypassClient) {
      if (!isInt32Array(data) || data.length < 1 || data.length > maxInts) {
        return {reqId: 0, status: ERR_REJECTED, len: 0, checksum: 0};
      }
    }
    const reqId = opts.reqId !== undefined ? opts.reqId : ++clientReqId;
    const declaredLen = opts.declaredLen !== undefined
      ? opts.declaredLen
      : (Array.isArray(data) ? data.length : -1);
    const wireChecksum = opts.checksum !== undefined
      ? opts.checksum
      : (isInt32Array(data) ? computeSaveChecksum(data) : 0);

    // Server-side validation (NS_SAVE_REQ handler).
    if (!isInt32(reqId) || reqId <= lastReqId) {
      return {reqId, status: ERR_REJECTED, len: 0, checksum: 0};
    }
    if (!isInt32Array(data) || data.length !== declaredLen || data.length < 1 || data.length > maxInts) {
      return {reqId, status: ERR_REJECTED, len: 0, checksum: 0};
    }
    const computedChecksum = computeSaveChecksum(data);
    if (computedChecksum !== wireChecksum) {
      return {reqId, status: ERR_REJECTED, len: 0, checksum: 0};
    }

    const chunks = splitChunks(data);
    if (chunks.length < 1 || chunks.length > outerLength || chunks.some(chunk => chunk.length > innerLength)) {
      return {reqId, status: ERR_REJECTED, len: 0, checksum: 0};
    }

    lastReqId = reqId;
    rows = chunks.map(chunk => [...chunk]);

    // Server-side readback verification before emitting NS_SAVE_ACK.
    const rbFlat = opts.corruptReadback === true ? rows.flat().slice(0, -1) : rows.flat();
    if (rbFlat.length === data.length && computeSaveChecksum(rbFlat) === wireChecksum) {
      return {reqId, status: OK_DATA, len: data.length, checksum: wireChecksum};
    }
    return {reqId, status: ERR_READ_FAILED, len: 0, checksum: 0};
  };

  const load = (opts = {}) => {
    const reqId = opts.reqId !== undefined ? opts.reqId : ++clientReqId;
    if (opts.corruptResponse === 'timeout') {
      return {reqId, status: ERR_READ_FAILED, len: 0, checksum: 0, data: []};
    }

    // Server-side NS_LOAD_REQ handler.
    let response;
    if (rows.length === 0) {
      response = {reqId, status: OK_EMPTY, len: 0, checksum: 0, data: []};
    } else if (rows.length > outerLength) {
      response = {reqId, status: ERR_READ_FAILED, len: 0, checksum: 0, data: []};
    } else {
      const flat = rows.flat();
      if (flat.length === 0) {
        response = {reqId, status: OK_EMPTY, len: 0, checksum: 0, data: []};
      } else {
        response = {reqId, status: OK_DATA, len: flat.length, checksum: computeSaveChecksum(flat), data: [...flat]};
      }
    }

    if (opts.corruptResponse === 'truncate') {
      response = {
        ...response,
        data: response.data.slice(0, Math.max(0, response.data.length - 1)),
        len: response.len === 0 ? 1 : response.len,
      };
    } else if (opts.corruptResponse === 'checksum') {
      response = {...response, checksum: response.checksum ^ 1};
    }

    // Client-side NS_LOAD_ACK validation (never converts errors to OK_EMPTY).
    if (response.reqId !== reqId) {
      return {reqId, status: ERR_READ_FAILED, len: 0, checksum: 0, data: []};
    }
    if (response.status === OK_EMPTY) {
      if (response.len === 0 && response.data.length === 0 && response.checksum === 0) {
        return response;
      }
      return {reqId, status: ERR_READ_FAILED, len: 0, checksum: 0, data: []};
    }
    if (response.status === OK_DATA) {
      if (isInt32Array(response.data) && response.data.length === response.len &&
          response.len >= 1 && response.len <= maxInts &&
          computeSaveChecksum(response.data) === response.checksum) {
        return response;
      }
      return {reqId, status: ERR_READ_FAILED, len: 0, checksum: 0, data: []};
    }
    return {reqId, status: ERR_READ_FAILED, len: 0, checksum: 0, data: []};
  };

  const clear = (opts = {}) => {
    const reqId = opts.reqId !== undefined ? opts.reqId : ++clientReqId;
    if (!isInt32(reqId) || reqId <= lastReqId) {
      return {reqId, status: ERR_REJECTED, len: 0, checksum: 0};
    }
    lastReqId = reqId;
    rows = [];
    if (opts.corruptReadback === true) {
      return {reqId, status: ERR_READ_FAILED, len: 0, checksum: 0};
    }
    return {reqId, status: OK_EMPTY, len: 0, checksum: 0};
  };

  return {save, load, clear, inspectState};
}
