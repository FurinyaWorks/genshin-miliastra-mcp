#!/usr/bin/env node
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import luaparse from 'luaparse';
import {sha} from '../src/adapter.mjs';
import {Service} from '../src/core.mjs';
import {
  addClientUi,
  addComponents,
  addGraph,
  addSignal,
  checkClientScripts,
  listClientScripts,
  listInterface,
  listSignals,
  setClientScript,
} from '../src/scene-save.mjs';
import {
  computeSaveChecksum,
  generateSaveBridgeLua,
  generateSaveBridgeServerTs,
  SAVE_BRIDGE_LIMITS,
  SAVE_BRIDGE_SIGNALS,
  SAVE_BRIDGE_STATUS,
} from '../src/scene/native-save-bridge.mjs';
import {nativeSaveBuildMarkers} from '../src/scene/native-save-build.mjs';
import {graphSlot} from '../src/scene/native-save-graph.mjs';
import {copyNativeSaveRegistration} from '../src/scene/native-save-registration.mjs';
import {inspectSaveConfig, nativeSaveSlotKey, validateSaveConfig} from '../src/scene/save-config.mjs';
import {clientScriptSignalHeads} from '../src/scene/signal-definitions.mjs';
import {container, field, fields, one, replace, wrap} from '../src/scene/wire.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_BASE_GIL = path.join(REPO_ROOT, 'tests', 'fixtures', 'editor-2026-11-18-terrain-sample.gil');
export const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'build', 'native-save-experiment');
export const CANDIDATE_GIL_FILENAME = 'native-save-int-list-5x100-experiment.gil';
export const EXPECTED_BASE_SHA256 = 'c33a11a52a8cdc3878cf4ad89edfdfb6b1f2fd4a0ac502fda83308df9f3359b7';

const SIGNAL_BASE = 1610612736;
const SIGNAL_RESERVED_END = SIGNAL_BASE + 20;
const utf8 = new TextDecoder('utf-8', {fatal: true});
const empty = Buffer.alloc(0);

// Clean, non-colliding IDs synthesized from scratch for the CN 7.2 experimental GIL.
export const EXPERIMENT_IDS = Object.freeze({
  donorLevelIdentity: '1073790001',
  witnessLevelIdentity: '1073790002',
  templateId: 1073790101,
  structId: 1077936201,
  internalId: 1,
  roleNodeIds: Object.freeze([
    1610613201, // 20000 / 104 assemble
    1610613202, // 20000 / 105 split
    1610613203, // 20000 / 106 modify
    1610613204, // 20001 / 104 assemble
    1610613205, // 20001 / 105 split
    1610613206, // 20002 / 104 assemble
    1610613207, // 20002 / 105 split
    1610613208, // 20007 / 104 assemble
    1610613209, // 20007 / 105 split
  ]),
  assembleInputPinSerial: 1,
  splitInputPinSerial: 3,
});

const bytes = (...parts) => Buffer.concat(parts);
const num = (tag, value) => field(tag, 0, value);
const msg = (tag, ...parts) => field(tag, 2, bytes(...parts));
const str = (tag, value) => field(tag, 2, Buffer.from(value, 'utf8'));
const messages = (buf, tag) => fields(buf).filter(p => p.id === tag && p.wire === 2).map(p => p.data);
const optionalInt = (buf, tag) => {
  const hit = fields(buf).find(p => p.id === tag && p.wire === 0);
  return hit ? Number(hit.value) : 0;
};

/**
 * Deterministic 500-int vector shared identically by JS and Lua 5.3 test driver.
 * Covers 0, negatives, INT32_MAX (2147483647), INT32_MIN (-2147483648),
 * checksum modulus boundaries, and unique values across indices 0..499.
 */
export function generateDeterministicTestVector500() {
  const special = [0, -1, 1, 2147483647, -2147483648, -1000003, 1000003];
  const out = [];
  for (let i = 0; i < 500; i++) {
    if (i < special.length) {
      out.push(special[i]);
    } else {
      out.push((i % 2 === 0 ? 1 : -1) * (i * 1009 + 7));
    }
  }
  return out;
}

function collectExistingVarints(buf, out = new Set(), depth = 0) {
  if (depth > 10) return out;
  let parts;
  try {
    parts = fields(buf);
  } catch {
    return out;
  }
  for (const part of parts) {
    if (part.wire === 0 && part.value >= 1n && part.value <= 0xffffffffn) {
      out.add(Number(part.value));
    } else if (part.wire === 2 && part.data.length > 0) {
      collectExistingVarints(part.data, out, depth + 1);
    }
  }
  return out;
}

function assertNoIdCollisions(baseRoot) {
  const existing = collectExistingVarints(baseRoot);
  const allocated = [
    Number(EXPERIMENT_IDS.donorLevelIdentity),
    Number(EXPERIMENT_IDS.witnessLevelIdentity),
    EXPERIMENT_IDS.templateId,
    EXPERIMENT_IDS.structId,
    ...EXPERIMENT_IDS.roleNodeIds,
  ];
  for (const id of allocated) {
    if (existing.has(id)) {
      throw new Error(`Allocated experimental ID ${id} collides with an existing ID in the base GIL.`);
    }
    if (id >= SIGNAL_BASE + 1 && id <= SIGNAL_RESERVED_END) {
      throw new Error(`Allocated experimental ID ${id} collides with reserved SAVE_BRIDGE_SIGNALS range.`);
    }
  }
}

// ============================================================================
// Protocol-Complete CN 7.2 Native Save Wire Builders (Zero Synthetic Stubs)
// ============================================================================

function buildNodeHeader(klass, graphType, variant, id) {
  return bytes(num(1, klass), num(2, graphType), num(3, variant), num(5, id));
}

function buildPinIndex(kind, index = 0) {
  return bytes(num(1, kind), ...(index ? [num(2, index)] : []));
}

function buildServerIntListPinType() {
  return msg(4, num(1, 10002), num(3, 8), num(4, 8), msg(102, msg(1, num(1, 2), num(3, 3), num(4, 3))));
}

function buildClientIntListPinType() {
  return msg(4, num(1, 10002), num(3, 4), num(4, 4), msg(102, msg(1, num(1, 2), num(3, 3), num(4, 3))));
}

function buildServerStructPinType(structId) {
  return msg(4, num(1, 10001), num(3, 25), num(4, 25), msg(104, num(2, structId)));
}

function buildClientStructPinType(structId) {
  return msg(4, num(1, 10001), num(3, 22), num(4, 22), msg(104, num(2, structId)));
}

function buildRunSaveStructureRecord({structId, internalId}) {
  const member = msg(3,
    msg(1, num(1, 8), msg(2)),
    msg(3,
      num(1, 8),
      msg(2, num(1, 8), msg(2)),
      msg(18, field(1, 2, Buffer.alloc(SAVE_BRIDGE_LIMITS.innerLength, 0)))),
    str(5, 'data'),
    str(501, 'data'),
    num(502, 8),
    num(503, 1));
  const mirror = tag => msg(tag,
    num(1, structId),
    num(2, 2),
    member,
    str(501, 'RunSave'),
    num(502, 1),
    num(503, internalId));
  return msg(6, mirror(1), mirror(2), num(3, internalId), num(4, 1), num(5, 1));
}

function buildRunSaveNineRoleDefinitions({structId, roleNodeIds}) {
  const roleNames = {104: '拼装结构体', 105: '拆分结构体', 106: '修改结构体'};
  const specs = [
    [20000, 104],
    [20000, 105],
    [20000, 106],
    [20001, 104],
    [20001, 105],
    [20002, 104],
    [20002, 105],
    [20007, 104],
    [20007, 105],
  ];
  let pinSerial = 1;
  let assembleInputPinSerial = null;
  let splitInputPinSerial = null;

  const records = specs.map(([gt, role], idx) => {
    const nodeId = roleNodeIds[idx];
    const primaryHead = buildNodeHeader(10001, gt, 22001, nodeId);
    const alternateHead = gt === 20000
      ? primaryHead
      : buildNodeHeader(10001, gt, 22000, role === 104 ? 1060 : 1061);
    const heads = msg(4, field(1, 2, primaryHead), field(2, 2, alternateHead), msg(4));

    let rolePins;
    if (gt === 20000 && role === 104) {
      assembleInputPinSerial = pinSerial;
      rolePins = [
        msg(102, str(1, 'data'), num(2, 1), msg(3, buildPinIndex(3, 0)), buildServerIntListPinType(), num(8, pinSerial++)),
        msg(103, str(1, 'RunSave'), num(2, 1), msg(3, buildPinIndex(4, 0)), buildServerStructPinType(structId), msg(5, num(1, 13)), num(8, pinSerial++)),
      ];
    } else if (gt === 20000 && role === 105) {
      splitInputPinSerial = pinSerial;
      rolePins = [
        msg(102, str(1, 'RunSave'), num(2, 1), msg(3, buildPinIndex(3, 0)), buildServerStructPinType(structId), msg(5, num(1, 13)), num(8, pinSerial++)),
        msg(103, str(1, 'data'), num(2, 1), msg(3, buildPinIndex(4, 0)), buildServerIntListPinType(), num(8, pinSerial++)),
      ];
    } else if (gt === 20000 && role === 106) {
      rolePins = [
        msg(100, num(2, 1), msg(3, buildPinIndex(1, 0)), msg(4), num(8, pinSerial++)),
        msg(101, num(2, 1), msg(3, buildPinIndex(2, 0)), msg(4), num(8, pinSerial++)),
        msg(102, str(1, 'RunSave'), num(2, 1), msg(3, buildPinIndex(3, 0)), buildServerStructPinType(structId), msg(5, num(1, 13)), num(8, pinSerial++)),
        msg(102, str(1, '修改对象'), msg(4), msg(5, num(1, 16)), num(8, pinSerial++)),
        msg(102, str(1, 'data'), num(2, 1), msg(3, buildPinIndex(3, 1)), buildServerIntListPinType(), msg(5, num(1, 15)), num(8, pinSerial++)),
        msg(102, str(1, '是否设置_data'), num(2, 1), msg(3, buildPinIndex(3, 2)), msg(4, num(1, 6), num(4, 4), msg(101, num(1, 1))), msg(5, num(1, 14)), num(8, pinSerial++)),
      ];
    } else if (role === 104) {
      rolePins = [
        msg(102, str(1, 'data'), num(2, 1), msg(3, buildPinIndex(3, 0)), buildClientIntListPinType(), num(8, pinSerial++)),
        msg(103, str(1, 'RunSave'), num(2, 1), msg(3, buildPinIndex(4, 0)), buildClientStructPinType(structId), msg(5, num(1, 13)), num(8, pinSerial++)),
      ];
    } else {
      rolePins = [
        msg(102, str(1, 'RunSave'), num(2, 1), msg(3, buildPinIndex(3, 0)), buildClientStructPinType(structId), msg(5, num(1, 13)), num(8, pinSerial++)),
        msg(103, str(1, 'data'), num(2, 1), msg(3, buildPinIndex(4, 0)), buildClientIntListPinType(), num(8, pinSerial++)),
      ];
    }

    return msg(2, msg(1,
      heads,
      ...rolePins,
      msg(107, num(1, 899 + role), msg(role, num(1, structId))),
      str(200, roleNames[role]),
      num(203, role === 106 ? 1 : 5),
      num(204, role === 106 ? 3 : 4)));
  });

  if (pinSerial - 1 !== 22) {
    throw new Error(`Expected 22 role pin serials, allocated ${pinSerial - 1}.`);
  }
  return {records, assembleInputPinSerial, splitInputPinSerial};
}

function buildRunSaveTemplateSection({templateId, structId, outerLength = SAVE_BRIDGE_LIMITS.outerLength}) {
  return bytes(msg(1,
    num(1, templateId),
    msg(2,
      num(1, 1),
      msg(2, num(1, 1), msg(2, num(1, 1), num(2, structId)), num(3, outerLength), str(4, nativeSaveSlotKey)),
      str(501, 'RunSaveTemplate'))));
}

function synthesizeRegistrationGil(baseBytes, {levelIdentity, templateId, structId, internalId, roleNodeIds, outerLength}) {
  const root = container(baseBytes);
  const structure = buildRunSaveStructureRecord({structId, internalId});
  const roles = buildRunSaveNineRoleDefinitions({structId, roleNodeIds});
  const baseGraphFields = fields(one(root, 10));
  const graphs = Buffer.concat([
    ...baseGraphFields.filter(f => f.id < 2).map(f => f.raw),
    ...roles.records,
    ...baseGraphFields.filter(f => f.id > 2 && f.id < 6).map(f => f.raw),
    structure,
    ...baseGraphFields.filter(f => f.id > 6).map(f => f.raw),
  ]);
  const registrations = new Map([[31n, [4400, templateId]], [33n, [4600, structId]]]);
  const library = Buffer.concat(fields(one(root, 6)).map(part => {
    const kind = part.id === 1 ? fields(part.data).find(p => p.id === 1 && p.wire === 0)?.value : undefined;
    const item = registrations.get(kind);
    return item === undefined
      ? part.raw
      : msg(1, replace(part.data, 3, 2, Buffer.concat([one(part.data, 3), msg(5, num(1, item[0]), num(2, item[1]))])));
  }));
  const f31Body = buildRunSaveTemplateSection({templateId, structId, outerLength});
  let next = replace(root, 1, 0, BigInt(levelIdentity));
  next = replace(next, 6, 2, library);
  next = replace(next, 10, 2, graphs);
  next = replace(next, 31, 2, f31Body);
  return {bytes: wrap(baseBytes, next), ...roles};
}

// Exact rpg-template.gil f7.f3 affiliation schema (NO synthetic tag 2000 junk).
function buildAffiliationF3(family, structId) {
  const t1 = msg(4, num(3, 1), num(4, 1));
  const t3 = msg(4, num(1, 2), num(3, 3), num(4, 3));
  const t4 = msg(4, num(1, 6), num(3, 4), num(4, 4), msg(101, num(1, 1)));
  const t4DefaultTrue = msg(4,
    num(1, 6),
    msg(2, num(1, 6), num(2, 1), msg(4, num(1, 1), msg(100, num(1, 4))), msg(106, num(1, 1))),
    num(3, 4),
    num(4, 4),
    num(6, 1),
    msg(101, num(1, 1)));
  const t6 = msg(4, num(1, 5), num(3, 6), num(4, 6));
  const t25 = msg(4, num(1, 10001), num(3, 25), num(4, 25), msg(104, num(2, structId)));
  const t26 = msg(4, num(1, 10002), num(3, 26), num(4, 26),
    msg(102, msg(1, num(1, 10001), msg(104, num(2, structId)))));

  const typeMap = {1: t1, 3: t3, 4: t4, '4_true': t4DefaultTrue, 6: t6, 25: t25, 26: t26};
  const pinDef = (kind, idx, type) => msg(kind === 3 ? 102 : 103, num(2, 1), msg(3, buildPinIndex(kind, idx)), typeMap[type]);

  const flowPins = family === 22
    ? [msg(100, num(2, 1), msg(3, buildPinIndex(1, 0))), msg(101, num(2, 1), msg(3, buildPinIndex(2, 0)))]
    : [];

  const descriptors = {
    50: [[3, 0, 1], [3, 1, 6], [3, 2, 4], [4, 0, 26]],
    142: [[3, 0, 26], [4, 0, 3]],
    128: [[3, 0, 26], [3, 1, 3], [4, 0, 25]],
    169: [[3, 0, 3], ...Array.from({length: 100}, (_, i) => [3, i + 1, 25]), [4, 0, 26]],
    22: [[3, 0, 1], [3, 1, 6], [3, 2, 26], [3, 3, 4], [3, 4, '4_true']],
  }[family];

  return msg(3, ...flowPins, ...descriptors.map(([kind, idx, type]) => pinDef(kind, idx, type)));
}

// Exact affiliated pin.f3 for t25/t26 (NO outer f4 on pin.f3!).
function buildAffiliatedCompositePinValue(type, concreteIdx, structId) {
  const isStruct = type === 25;
  const descriptor = isStruct
    ? msg(1, num(1, 10001), msg(100, num(1, structId)))
    : msg(1, num(1, 10002), num(2, 10001), msg(101, num(1, structId)));
  return msg(3,
    num(1, 10000),
    num(2, 1),
    msg(110,
      num(1, concreteIdx),
      msg(2,
        num(1, isStruct ? 10001 : 10002),
        msg(4, num(1, 1), msg(100, num(1, type), num(2, 1), msg(100, num(1, structId)))),
        msg(isStruct ? 108 : 109)),
      msg(5, num(4, 1), msg(100, descriptor))));
}

function buildProtocolWitnessGraphBody({
  graphHeader,
  graphName,
  structId,
  assembleId,
  splitId,
  assembleInputPinSerial,
  splitInputPinSerial,
}) {
  const link = (node, index = 0) => msg(5, num(1, node), msg(2, buildPinIndex(4, index)), msg(3, buildPinIndex(4, index)));
  const pin = (kind, index, type, ...body) => msg(4, msg(1, buildPinIndex(kind, index)), msg(2, buildPinIndex(kind, index)), num(4, type), ...body);

  const nativeFamily = (nodeId, family, subtype, affType, ...ports) => {
    const generic = buildNodeHeader(10001, 20000, 22000, family);
    const info = bytes(field(1, 2, generic), num(2, subtype), num(3, 1), msg(100, num(1, structId)));
    return {
      node: msg(3, num(1, nodeId), field(2, 2, generic), ...ports, field(10, 2, info)),
      aff: msg(7, field(1, 2, info), msg(2, num(1, affType)), buildAffiliationF3(family, structId)),
    };
  };

  const stockNode = (nodeId, family, ...ports) => {
    const h = buildNodeHeader(10001, 20000, 22000, family);
    return msg(3, num(1, nodeId), field(2, 2, h), field(3, 2, h), ...ports);
  };

  const roleNode = (nodeId, roleId, ...ports) => {
    const h = buildNodeHeader(10001, 20000, 22001, roleId);
    return msg(3, num(1, nodeId), field(2, 2, h), field(3, 2, h), ...ports);
  };

  const slotKeyVal = msg(3,
    num(1, 5),
    num(2, 1),
    msg(4, num(1, 1), msg(100, num(1, 6))),
    msg(105, str(1, nativeSaveSlotKey)));
  const indexZeroVal = msg(3,
    num(1, 2),
    num(2, 1),
    msg(4, num(1, 1), msg(100, num(1, 3))),
    msg(102));
  const countPin = msg(4,
    msg(1, buildPinIndex(3, 0)),
    msg(2, buildPinIndex(3, 0)),
    msg(3, num(1, 2), num(2, 1), msg(4, num(1, 1)), msg(102, num(1, 1))),
    num(4, 3));

  const pairs = [
    nativeFamily(91, 50, 175, 23,
      pin(3, 0, 1, link(90)),
      pin(3, 1, 6, slotKeyVal),
      pin(4, 0, 26, buildAffiliatedCompositePinValue(26, 22, structId))),
    nativeFamily(92, 142, 10, 79,
      pin(3, 0, 26, buildAffiliatedCompositePinValue(26, 10, structId), link(91))),
    nativeFamily(93, 128, 10, 73,
      pin(3, 0, 26, buildAffiliatedCompositePinValue(26, 10, structId), link(91)),
      pin(3, 1, 3, indexZeroVal),
      pin(4, 0, 25, buildAffiliatedCompositePinValue(25, 10, structId))),
    nativeFamily(95, 169, 10, 47,
      countPin,
      ...Array.from({length: 100}, (_, i) =>
        pin(3, i + 1, 25, buildAffiliatedCompositePinValue(25, 10, structId), ...(i === 0 ? [link(94)] : []))),
      pin(4, 0, 26, buildAffiliatedCompositePinValue(26, 10, structId))),
    nativeFamily(96, 22, 175, 27,
      pin(3, 0, 1, link(90)),
      pin(3, 1, 6, slotKeyVal),
      pin(3, 2, 26, buildAffiliatedCompositePinValue(26, 22, structId), link(95))),
  ];

  // Role node instances carry pin.f7 matching the f8 pin serial from f10.f2!
  const assembleNode = roleNode(94, assembleId,
    pin(3, 0, 8, msg(3, num(1, 10002), msg(109)), num(7, assembleInputPinSerial)));
  const splitNode = roleNode(97, splitId,
    pin(3, 0, 25, link(93), num(7, splitInputPinSerial)));

  return bytes(
    field(1, 2, graphHeader),
    field(2, 2, graphName),
    stockNode(90, 71),
    ...pairs.map(({node}) => node),
    assembleNode,
    splitNode,
    ...pairs.map(({aff}) => aff),
  );
}

// ============================================================================
// Client Lua Playtest Driver & HUD (100% Official CN 7.1/7.2 Client UI APIs)
// ============================================================================

export function generateExperimentDriverLua() {
  const vec500 = generateDeterministicTestVector500();
  const expectedChecksum = computeSaveChecksum(vec500);
  const {OK_DATA, OK_EMPTY, ERR_REJECTED, ERR_READ_FAILED} = SAVE_BRIDGE_STATUS;

  return `-- Native Save 5x100 int_list Experimental Playtest Driver (Lua 5.3)
-- Runs on NS_TestHud root container alongside SaveBridge.lua.
local SaveBridge = require("SaveBridge")

local EXPECTED_LEN = 500
local EXPECTED_CHECKSUM = ${expectedChecksum}
local CHECKSUM_MOD = 1000003

local STATUS_NAMES = {
  [${OK_DATA}] = "OK_DATA",
  [${OK_EMPTY}] = "OK_EMPTY",
  [${ERR_REJECTED}] = "ERR_REJECTED",
  [${ERR_READ_FAILED}] = "ERR_READ_FAILED",
}

local root = nil
local statusText = nil
local statusLamp = nil

local elapsed = 0
local bootLoadSent = false
local busy = false
local activeReqId = nil
local activeStartedAt = 0
local lastAcceptedReqId = 0
local probeSeq = 0
local activeProbe = nil

local function buildVec500()
  local special = { 0, -1, 1, 2147483647, -2147483648, -1000003, 1000003 }
  local vec = {}
  for idx = 0, 499 do
    if idx < #special then
      vec[idx + 1] = special[idx + 1]
    else
      local sign = (idx % 2 == 0) and 1 or -1
      vec[idx + 1] = sign * (idx * 1009 + 7)
    end
  end
  return vec
end

local VEC500 = buildVec500()

local function statusName(code)
  return STATUS_NAMES[code] or ("UNKNOWN_" .. tostring(code))
end

local function setHud(color, msg)
  if statusLamp ~= nil then
    statusLamp.imageColor = color
  end
  if statusText ~= nil then
    statusText.text = msg
  end
  print("[NS_EXP] " .. msg)
end

local function verifyAgainstVec500(data)
  if type(data) ~= "table" then
    return EXPECTED_LEN, -1
  end
  local mismatches = 0
  local firstIdx = -1
  local maxLen = #data
  if EXPECTED_LEN > maxLen then
    maxLen = EXPECTED_LEN
  end
  for i = 1, maxLen do
    if data[i] ~= VEC500[i] then
      mismatches = mismatches + 1
      if firstIdx < 0 then
        firstIdx = i - 1
      end
    end
  end
  return mismatches, firstIdx
end

local function sendRawSaveReq(reqId, declaredLen, checksum, data)
  local sig = game.ServerSignal("NS_SAVE_REQ")
  sig:AddInt(reqId)
  sig:AddInt(declaredLen)
  sig:AddInt(checksum)
  sig:AddIntList(data)
  sig:SendSignal()
end

local function beginRequest(reqId)
  busy = true
  activeReqId = reqId
  activeStartedAt = elapsed
end

local function endRequest()
  busy = false
  activeReqId = nil
  activeStartedAt = 0
end

local function doLoad(tag)
  if busy then
    print("[NS_EXP] BUSY ignore load (" .. tag .. ")")
    return
  end
  setHud(Color(255, 200, 60), tag .. ": sending NS_LOAD_REQ ...")
  local reqId = SaveBridge.load(function(res)
    endRequest()
    local st = statusName(res.status)
    if res.status == SaveBridge.STATUS.OK_DATA then
      local mismatches, firstBad = verifyAgainstVec500(res.data)
      local matchTag = (res.len == EXPECTED_LEN and res.checksum == EXPECTED_CHECKSUM and mismatches == 0) and "PASS" or "MISMATCH"
      local line = string.format(
        "%s LOAD_ACK req=%d status=%s len=%d checksum=%d mismatchCount=%d firstBad=%d (%s)",
        tag, res.reqId, st, res.len, res.checksum, mismatches, firstBad, matchTag
      )
      if matchTag == "PASS" then
        setHud(Color(64, 220, 110), line)
      else
        setHud(Color(240, 80, 80), line)
      end
    elseif res.status == SaveBridge.STATUS.OK_EMPTY then
      local line = string.format(
        "%s LOAD_ACK req=%d status=OK_EMPTY len=0 checksum=0",
        tag, res.reqId
      )
      setHud(Color(255, 200, 60), line)
    else
      local line = string.format(
        "%s LOAD_ACK req=%d status=%s len=%d checksum=%d",
        tag, res.reqId, st, res.len, res.checksum
      )
      setHud(Color(240, 80, 80), line)
    end
  end)
  beginRequest(reqId)
end

local function doSave500()
  if busy then
    print("[NS_EXP] BUSY ignore save500")
    return
  end
  setHud(Color(255, 200, 60), "SAVE500: sending 500 ints (expected checksum=" .. tostring(EXPECTED_CHECKSUM) .. ") ...")
  local reqId = SaveBridge.save(VEC500, function(res)
    endRequest()
    local st = statusName(res.status)
    if res.status == SaveBridge.STATUS.OK_DATA and res.len == EXPECTED_LEN and res.checksum == EXPECTED_CHECKSUM then
      lastAcceptedReqId = res.reqId
      local line = string.format(
        "SAVE_ACK req=%d status=%s len=%d checksum=%d (PASS)",
        res.reqId, st, res.len, res.checksum
      )
      setHud(Color(64, 220, 110), line)
    else
      local line = string.format(
        "SAVE_ACK req=%d status=%s len=%d checksum=%d (FAIL)",
        res.reqId, st, res.len, res.checksum
      )
      setHud(Color(240, 80, 80), line)
    end
  end)
  if type(reqId) == "number" then
    beginRequest(reqId)
  else
    setHud(Color(240, 80, 80), "SAVE_LOCAL_REJECT status=" .. statusName(reqId.status))
  end
end

local function doClear()
  if busy then
    print("[NS_EXP] BUSY ignore clear")
    return
  end
  setHud(Color(255, 200, 60), "CLEAR: sending NS_CLEAR_REQ ...")
  local reqId = SaveBridge.clear(function(res)
    endRequest()
    local st = statusName(res.status)
    if res.status == SaveBridge.STATUS.OK_EMPTY and res.len == 0 then
      lastAcceptedReqId = res.reqId
      local line = string.format(
        "CLEAR_ACK req=%d status=OK_EMPTY len=0 checksum=0 (PASS)",
        res.reqId
      )
      setHud(Color(255, 200, 60), line)
    else
      local line = string.format(
        "CLEAR_ACK req=%d status=%s len=%d checksum=%d (FAIL)",
        res.reqId, st, res.len, res.checksum
      )
      setHud(Color(240, 80, 80), line)
    end
  end)
  beginRequest(reqId)
end

local function nextProbeReqId()
  probeSeq = probeSeq + 1
  return 900000 + probeSeq
end

local function runDoD4Guards()
  if busy then
    print("[NS_EXP] BUSY ignore DoD-4")
    return
  end
  setHud(Color(255, 200, 60), "DOD4 pre-snapshot: loading baseline ...")
  local preReqId = SaveBridge.load(function(preRes)
    activeReqId = nil
    activeStartedAt = 0
    local beforeStatus = preRes.status
    local beforeLen = preRes.len
    local beforeChecksum = preRes.checksum
    if beforeStatus == SaveBridge.STATUS.ERR_READ_FAILED
      or (beforeStatus ~= SaveBridge.STATUS.OK_DATA and beforeStatus ~= SaveBridge.STATUS.OK_EMPTY) then
      endRequest()
      setHud(Color(240, 80, 80), "DOD4 FAIL | pre-snapshot load failed status=" .. statusName(beforeStatus))
      return
    end

    local results = {}
    local allRejected = true

    -- Case 5 (client-side): non-integer element rejected immediately before wire send
    local nonIntRes = SaveBridge.save({ 1, 1.5, 3 })
    local nonIntOk = (type(nonIntRes) == "table" and nonIntRes.status == SaveBridge.STATUS.ERR_REJECTED)
    results[#results + 1] = "nonInt=" .. (nonIntOk and "ERR_REJECTED" or "FAIL")
    if not nonIntOk then allRejected = false end

    -- Case 1a (client-side): over-length 501 rejected immediately before wire send
    local vec501 = {}
    for i = 1, 501 do
      vec501[i] = i
    end
    local overClientRes = SaveBridge.save(vec501)
    local overClientOk = (type(overClientRes) == "table" and overClientRes.status == SaveBridge.STATUS.ERR_REJECTED)
    results[#results + 1] = "over501_cli=" .. (overClientOk and "ERR_REJECTED" or "FAIL")
    if not overClientOk then allRejected = false end

    local sample3 = { 10, 20, 30 }
    local cs3 = SaveBridge.computeSaveChecksum(sample3)
    local cs501 = SaveBridge.computeSaveChecksum(vec501)

    -- Sequential server-side probes: over-length 501, declaredLen mismatch, checksum mismatch, stale reqId
    local serverCases = {
      { name = "over501_srv", reqId = nextProbeReqId(), declaredLen = 501, checksum = cs501, data = vec501 },
      { name = "lenMismatch", reqId = nextProbeReqId(), declaredLen = 5, checksum = cs3, data = sample3 },
      { name = "badChecksum", reqId = nextProbeReqId(), declaredLen = 3, checksum = (cs3 + 1) % CHECKSUM_MOD, data = sample3 },
      { name = "staleReqId", reqId = lastAcceptedReqId, declaredLen = 3, checksum = cs3, data = sample3 },
    }

    local stepIdx = 0
    local function runNextServerCase()
      stepIdx = stepIdx + 1
      if stepIdx > #serverCases then
        activeProbe = nil
        -- Final step: load() and verify pre-probe snapshot is 100% preserved
        local reqId = SaveBridge.load(function(res)
          endRequest()
          local st = statusName(res.status)
          local preserved = false
          local mismatches = -1
          if beforeStatus == SaveBridge.STATUS.OK_DATA then
            if res.status == SaveBridge.STATUS.OK_DATA then
              local exactMatch = (res.len == beforeLen and res.checksum == beforeChecksum)
              if beforeLen == EXPECTED_LEN and beforeChecksum == EXPECTED_CHECKSUM then
                mismatches = verifyAgainstVec500(res.data)
                preserved = exactMatch and (mismatches == 0)
              else
                mismatches = exactMatch and 0 or -1
                preserved = exactMatch
              end
            end
          elseif beforeStatus == SaveBridge.STATUS.OK_EMPTY then
            preserved = (res.status == SaveBridge.STATUS.OK_EMPTY and res.len == 0 and res.checksum == 0)
            if preserved then
              mismatches = 0
            end
          end
          local summary = table.concat(results, " ")
          local pass = allRejected and preserved
          local line = string.format(
            "DOD4 %s | before=%s(%d,%d) | %s | load=%s len=%d checksum=%d mismatchCount=%d",
            pass and "PASS" or "FAIL",
            statusName(beforeStatus), beforeLen, beforeChecksum,
            summary, st, res.len, res.checksum, mismatches
          )
          if pass then
            setHud(Color(64, 220, 110), line)
          else
            setHud(Color(240, 80, 80), line)
          end
        end)
        activeReqId = reqId
        activeStartedAt = elapsed
        return
      end

      local c = serverCases[stepIdx]
      setHud(Color(255, 200, 60), "DOD4 step " .. tostring(stepIdx) .. "/4: " .. c.name .. " ...")
      activeProbe = {
        name = c.name,
        reqId = c.reqId,
        startedAt = elapsed,
        onAck = function(ack)
          local ok = (ack.status == SaveBridge.STATUS.ERR_REJECTED)
          results[#results + 1] = c.name .. "=" .. statusName(ack.status)
          if not ok then
            allRejected = false
          end
          runNextServerCase()
        end,
      }
      sendRawSaveReq(c.reqId, c.declaredLen, c.checksum, c.data)
    end

    runNextServerCase()
  end)
  beginRequest(preReqId)
end

local function wireButton(name, normalColor, hoverColor, handler)
  local hit = root:FindChild(name .. "/hit")
  local bg = root:FindChild(name .. "/bg")
  if hit ~= nil then
    hit:AddCursorEventListener(Enum.CursorEventType.CursorClick, handler)
    if bg ~= nil then
      hit:AddCursorEventListener(Enum.CursorEventType.CursorEnter, function()
        bg.imageColor = hoverColor
      end)
      hit:AddCursorEventListener(Enum.CursorEventType.CursorExit, function()
        bg.imageColor = normalColor
      end)
    end
  end
end

function OnStart()
  root = script.object
  statusText = root:GetChild("statusText")
  statusLamp = root:GetChild("statusLamp")

  SaveBridge.bind(script)
  SaveBridge.setUnhandledSaveAckListener(function(ack)
    if activeProbe ~= nil and ack.reqId == activeProbe.reqId then
      local cb = activeProbe.onAck
      activeProbe = nil
      cb(ack)
    end
  end)

  wireButton("btnSave", Color(37, 99, 235), Color(59, 130, 246), doSave500)
  wireButton("btnLoad", Color(22, 163, 74), Color(34, 197, 94), function() doLoad("MANUAL") end)
  wireButton("btnClear", Color(217, 119, 6), Color(245, 158, 11), doClear)
  wireButton("btnGuard", Color(124, 58, 237), Color(139, 92, 246), runDoD4Guards)

  root:AddKeyEventListener(Enum.KeyEventType.KeyboardCraftspersonKey1Down, function()
    doSave500()
    return true
  end)
  root:AddKeyEventListener(Enum.KeyEventType.KeyboardCraftspersonKey2Down, function()
    doLoad("KEY2")
    return true
  end)
  root:AddKeyEventListener(Enum.KeyEventType.KeyboardCraftspersonKey3Down, function()
    doClear()
    return true
  end)
  root:AddKeyEventListener(Enum.KeyEventType.KeyboardCraftspersonKey4Down, function()
    runDoD4Guards()
    return true
  end)

  script:EnableUpdate(true)
  setHud(Color(148, 163, 184), "READY slot=1_chip_1 cap=5x100 expectedChecksum=" .. tostring(EXPECTED_CHECKSUM))
end

function OnUpdate(dt)
  elapsed = elapsed + dt
  if not bootLoadSent and elapsed >= 0.5 then
    bootLoadSent = true
    doLoad("BOOT")
    return
  end
  if activeProbe ~= nil and (elapsed - activeProbe.startedAt) >= 8.0 then
    local name = activeProbe.name
    activeProbe = nil
    endRequest()
    setHud(Color(240, 80, 80), "DOD4 TIMEOUT waiting for " .. name)
    return
  end
  if activeReqId ~= nil and (elapsed - activeStartedAt) >= 8.0 then
    local timedOutId = activeReqId
    SaveBridge.failTimedOut(timedOutId)
  end
end
`;
}

function buildHudControls() {
  const makeButton = (name, y, colour, labelText, keyNum) => ({
    name,
    kind: 'container',
    position: [0, y],
    size: [460, 56],
    children: [
      {name: 'bg', kind: 'image', image: 100001, colour, size: [460, 56]},
      {
        name: 'label',
        kind: 'text',
        position: [14, 0],
        size: [390, 48],
        text: {content: labelText, fontSize: 20, colour: '#ffffff', autoSize: true},
      },
      {name: 'key', kind: 'keyHint', position: [-198, 0], key: keyNum},
      {name: 'hit', kind: 'cursorArea', size: [460, 56]},
    ],
  });

  // All coordinates comfortably inside phone canvas (±640 x ±360).
  return [
    {name: 'panel', kind: 'image', image: 100001, colour: '#0f172a', opacity: 0.86, position: [0, 0], size: [540, 460]},
    {name: 'statusLamp', kind: 'image', image: 106025, colour: '#94a3b8', position: [-232, 194], size: [26, 26]},
    {
      name: 'titleText',
      kind: 'text',
      position: [18, 194],
      size: [460, 38],
      text: {content: 'CN 7.2 原生存档 5×100 int_list 验收 (1_chip_1)', fontSize: 20, colour: '#f8fafc', align: 'left', autoSize: true},
    },
    {
      name: 'statusText',
      kind: 'text',
      position: [0, 114],
      size: [496, 104],
      text: {
        content: '初始化中... 请等待 BOOT 读取结果或点击下方按钮',
        fontSize: 18,
        colour: '#e2e8f0',
        align: 'left',
        valign: 'top',
        background: '#1e293b',
        backgroundOpacity: 0.9,
        autoSize: true,
      },
    },
    makeButton('btnSave', 18, '#2563eb', '[1] 写入500整数 (Save 500)', 1),
    makeButton('btnLoad', -50, '#16a34a', '[2] 读取并校验 (Load & Verify)', 2),
    makeButton('btnClear', -118, '#d97706', '[3] 清空存档 (Clear)', 3),
    makeButton('btnGuard', -186, '#7c3aed', '[4] 异常保护测试 (DoD-4)', 4),
  ];
}

// ============================================================================
// Strict Readback Verification (Fails Non-Zero on Any Protocol Violation)
// ============================================================================

function verifyCandidateGil({candidatePath, expectedGraphId, expectedSlotKey, expectedStructId, expectedTemplateId}) {
  const bytesBuf = fs.readFileSync(candidatePath);
  const root = container(bytesBuf);

  // 1) inspectSaveConfig + validateSaveConfig
  const saveConfig = inspectSaveConfig({mapPath: candidatePath});
  if (saveConfig.issues.length !== 0) {
    throw new Error(`inspectSaveConfig reported issues: ${JSON.stringify(saveConfig.issues)}`);
  }
  const tpl = saveConfig.templates[0];
  const entry = tpl?.entries?.[0];
  const structure = saveConfig.structures[0];
  if (!tpl || tpl.templateId !== expectedTemplateId || tpl.enabled !== true || tpl.slotKey !== expectedSlotKey) {
    throw new Error(`Unexpected template config: ${JSON.stringify(tpl)}`);
  }
  if (!entry || entry.structId !== expectedStructId || entry.outerLength !== 5) {
    throw new Error(`Unexpected template entry: ${JSON.stringify(entry)}`);
  }
  if (tpl.totalIntCapacity !== 500) {
    throw new Error(`Expected totalIntCapacity === 500, got ${tpl.totalIntCapacity}`);
  }
  if (!structure || structure.fields.length !== 1 || structure.fields[0].name !== 'data' ||
      structure.fields[0].typeId !== 8 || structure.fields[0].encodedDefaultLength !== 100) {
    throw new Error(`Unexpected structure config: ${JSON.stringify(structure)}`);
  }

  const validated = validateSaveConfig({
    mapPath: candidatePath,
    expected: {
      structures: [{
        name: 'RunSave',
        structId: expectedStructId,
        internalId: EXPERIMENT_IDS.internalId,
        fields: [{name: 'data', memberId: 1, type: '整数列表', default: Array(100).fill(0)}],
      }],
      template: {
        name: 'RunSaveTemplate',
        templateId: expectedTemplateId,
        enabled: true,
        entries: [{structure: 'RunSave', structId: expectedStructId, outerLength: 5}],
      },
    },
  });
  if (validated.status !== 'verified') {
    throw new Error(`validateSaveConfig did not verify: ${JSON.stringify(validated.checks)}`);
  }

  // 2) service.inspectMap (player graph attached) + signals
  const mapService = new Service({workspace: path.dirname(candidatePath), saveRoots: [path.dirname(candidatePath)], allowLive: false});
  const inspected = mapService.inspectMap({mapPath: candidatePath});
  const playerGraph = inspected.graphs.find(g => g.id === expectedGraphId);
  if (!playerGraph || playerGraph.editorCount > 3000) {
    throw new Error(`Player graph ${expectedGraphId} missing or exceeds editor limit.`);
  }
  const listedSignals = listSignals({mapPath: candidatePath});
  for (const spec of SAVE_BRIDGE_SIGNALS) {
    if (!listedSignals.signals.includes(spec.name)) {
      throw new Error(`Missing registered signal ${spec.name}.`);
    }
  }

  // 3) Client scripts & Lua 5.3 check
  const clientCheck = checkClientScripts({mapPath: candidatePath});
  if (!clientCheck.ok || clientCheck.errors !== 0 || clientCheck.warnings !== 0) {
    throw new Error(`checkClientScripts failed: ${JSON.stringify(clientCheck.problems)}`);
  }
  const listedScripts = listClientScripts({mapPath: candidatePath, includeSource: true});
  if (listedScripts.scripts.length < 2) {
    throw new Error(`Expected SaveBridge and NS_TestDriver scripts, got ${listedScripts.scripts.length}.`);
  }
  for (const s of listedScripts.scripts) {
    const ast = luaparse.parse(s.source, {luaVersion: '5.3', locations: true, comments: false});
    if (ast.type !== 'Chunk' || ast.body.length === 0) {
      throw new Error(`luaparse failed on ${s.name}.`);
    }
  }
  const ui = listInterface({mapPath: candidatePath});
  if (!ui.clientInterfaces.some(c => c.name === 'NS_TestHud')) {
    throw new Error('NS_TestHud client interface missing on readback.');
  }

  // 4) Raw protobuf verification: zero synthetic stubs, exact 9 roles, exact f7 affiliations,
  //    exact 1_chip_1 slot key, 169 pin 3:0 === 5, pin.f7 on assemble/split, patched signals, NS_LAST_REQ_ID untouched.
  const syntheticNeedle = Buffer.from('opaque synthetic schema');
  if (bytesBuf.includes(syntheticNeedle)) {
    throw new Error('Found forbidden "opaque synthetic schema" stub bytes in candidate GIL.');
  }
  for (const marker of Object.values(nativeSaveBuildMarkers)) {
    if (bytesBuf.includes(Buffer.from(marker))) {
      throw new Error(`Leaked build marker ${marker} in candidate GIL.`);
    }
  }
  if (fields(root).some(part => part.id === 1000)) {
    throw new Error('Found forbidden synthetic root tag 1000 in candidate GIL.');
  }

  // Verify 9 structure role definitions in f10.f2 (server 8/25 + client 4/22) and 22 unique sequential f8 pin serials,
  // plus universal CompositeDef pin invariants across all f10.f2 entries (f2=1 on every indexed pin, f4 on flow pins).
  const f10 = one(root, 10);
  const allCompositeDefs = messages(f10, 2).map(r => one(r, 1));
  for (const def of allCompositeDefs) {
    const defId = Number(one(one(one(def, 4), 1), 5, 0));
    const pins = fields(def).filter(p => p.wire === 2 && p.id >= 100 && p.id <= 106);
    for (const p of pins) {
      const pf = fields(p.data);
      const hasIndex = pf.some(x => x.id === 3 && x.wire === 2);
      const hasVisible = pf.some(x => x.id === 2 && x.wire === 0 && x.value === 1n);
      if (hasIndex !== hasVisible) {
        throw new Error(`CompositeDef ${defId} pin tag=${p.id} violates f2=1/f3 invariant (hasIndex=${hasIndex}, hasVisible=${hasVisible}).`);
      }
      if ((p.id === 100 || p.id === 101) && !pf.some(x => x.id === 4 && x.wire === 2)) {
        throw new Error(`CompositeDef ${defId} flow pin tag=${p.id} is missing f4 field.`);
      }
    }
  }
  const roleDefs = allCompositeDefs
    .filter(def => {
      const link = fields(one(def, 107)).find(p => p.wire === 2);
      return link && [104, 105, 106].includes(link.id);
    });
  if (roleDefs.length !== 9) {
    throw new Error(`Expected 9 structure role definitions in f10.f2, got ${roleDefs.length}.`);
  }
  const roleSerials = [];
  for (const def of roleDefs) {
    const head = one(one(def, 4), 1);
    const gt = Number(one(head, 2, 0));
    const link = fields(one(def, 107)).find(p => p.wire === 2);
    const role = link.id;
    const pins = fields(def).filter(p => p.wire === 2 && p.id >= 100 && p.id <= 106);
    for (const p of pins) {
      roleSerials.push(Number(one(p.data, 8, 0)));
      const attr = fields(p.data).find(x => x.id === 5 && x.wire === 2);
      if (attr && Number(one(attr.data, 1, 0)) === 13) {
        const structPinName = utf8.decode(one(p.data, 1));
        if (structPinName !== 'RunSave') {
          throw new Error(`Role ${gt}/${role} struct pin name is "${structPinName}", expected "RunSave".`);
        }
      }
    }
    const expectedListType = gt === 20000 ? 8 : 4;
    const expectedStructType = gt === 20000 ? 25 : 22;
    if (role === 104 || role === 105) {
      const pIn = one(def, 102), pOut = one(def, 103);
      const listPin = role === 104 ? pIn : pOut;
      const structPin = role === 104 ? pOut : pIn;
      if (Number(one(one(listPin, 4), 3, 0)) !== expectedListType ||
          Number(one(one(structPin, 4), 3, 0)) !== expectedStructType) {
        throw new Error(`Role ${gt}/${role} has wrong PinTypeDef (${expectedListType}/${expectedStructType}).`);
      }
    }
  }
  const sortedSerials = [...roleSerials].sort((a, b) => a - b);
  if (sortedSerials.length !== 22 || !sortedSerials.every((v, i) => v === i + 1)) {
    throw new Error(`Expected 22 sequential role pin serials 1..22, got ${JSON.stringify(sortedSerials)}.`);
  }

  // Verify emitted player graph
  const graphBytes = graphSlot(root, expectedGraphId).bytes;
  const affiliations = messages(graphBytes, 7);
  if (affiliations.length !== 5) {
    throw new Error(`Expected 5 f7 affiliations on player graph, got ${affiliations.length}.`);
  }
  for (const aff of affiliations) {
    const f3 = one(aff, 3);
    if (fields(f3).some(p => p.id === 2000)) {
      throw new Error('Found forbidden synthetic tag 2000 in f7.f3 affiliation.');
    }
  }

  const graphNodes = messages(graphBytes, 3);
  let nativeGetCount = 0;
  let nativeSetCount = 0;
  let ordinaryLastReqGet = 0;
  let ordinaryLastReqSet = 0;
  const list169Counts = new Set();
  let assembleInstances = 0;
  let splitInstances = 0;
  const patchedSignalNodeIds = new Set();

  for (const node of graphNodes) {
    const generic = one(node, 2);
    const genericKind = optionalInt(generic, 3);
    const genericId = optionalInt(generic, 5);
    const concrete = messages(node, 3)[0] ?? null;
    const concreteId = concrete ? optionalInt(concrete, 5) : null;

    if (genericId === 300000 || genericId === 300001 || concreteId === 300000 || concreteId === 300001) {
      throw new Error(`Found unpatched signal placeholder node (${genericId}/${concreteId}).`);
    }
    if (genericKind === 22001) {
      patchedSignalNodeIds.add(genericId);
    }

    const pins = messages(node, 4);
    const isAffiliated = messages(node, 10).length > 0;

    if (isAffiliated) {
      for (const pin of pins) {
        const pinType = optionalInt(pin, 4);
        if (pinType === 25 || pinType === 26) {
          const val = one(pin, 3);
          if (fields(val).some(p => p.id === 4)) {
            throw new Error(`Affiliated node family ${genericId} pin type ${pinType} must not have outer f4 on pin.f3.`);
          }
        }
      }
    }

    if (genericId === 50 || genericId === 22) {
      const namePin = pins.find(pin => {
        const idx = one(pin, 1);
        return Number(one(idx, 1, 0)) === 3 && optionalInt(idx, 2) === 1;
      });
      const varName = namePin ? utf8.decode(one(one(one(namePin, 3), 105), 1)) : null;
      if (isAffiliated && !concrete) {
        if (varName !== expectedSlotKey) {
          throw new Error(`Native Get/Set (${genericId}) pin 3:1 is "${varName}", expected "${expectedSlotKey}".`);
        }
        if (genericId === 50) nativeGetCount++;
        else nativeSetCount++;
      } else if (varName === 'NS_LAST_REQ_ID') {
        if (!concrete || isAffiliated) {
          throw new Error('Ordinary NS_LAST_REQ_ID Get/Set must retain concrete header and have no f10 affiliation.');
        }
        if (genericId === 50) ordinaryLastReqGet++;
        else ordinaryLastReqSet++;
      }
    }

    if (genericId === 169 && isAffiliated) {
      const countPin = pins.find(pin => {
        const idx = one(pin, 1);
        return Number(one(idx, 1, 0)) === 3 && optionalInt(idx, 2) === 0;
      });
      if (!countPin) {
        throw new Error('Native 169 node is missing pin 3:0 count literal.');
      }
      const countBox = one(one(countPin, 3), 102);
      const countVal = optionalInt(countBox, 1);
      list169Counts.add(countVal);
    }

    if (genericKind === 22001 && genericId === EXPERIMENT_IDS.roleNodeIds[0]) {
      assembleInstances++;
      const p0 = pins[0];
      if (optionalInt(p0, 7) !== EXPERIMENT_IDS.assembleInputPinSerial) {
        throw new Error(`Assemble role instance pin.f7=${optionalInt(p0, 7)}, expected ${EXPERIMENT_IDS.assembleInputPinSerial}.`);
      }
    }
    if (genericKind === 22001 && genericId === EXPERIMENT_IDS.roleNodeIds[1]) {
      splitInstances++;
      const p0 = pins[0];
      if (optionalInt(p0, 7) !== EXPERIMENT_IDS.splitInputPinSerial) {
        throw new Error(`Split role instance pin.f7=${optionalInt(p0, 7)}, expected ${EXPERIMENT_IDS.splitInputPinSerial}.`);
      }
    }
  }

  if (nativeGetCount < 3 || nativeSetCount < 2) {
    throw new Error(`Expected >=3 native Get(50) and >=2 native Set(22), got ${nativeGetCount}/${nativeSetCount}.`);
  }
  if (ordinaryLastReqGet < 1 || ordinaryLastReqSet < 1) {
    throw new Error(`Ordinary NS_LAST_REQ_ID nodes missing (${ordinaryLastReqGet}/${ordinaryLastReqSet}).`);
  }
  if (!list169Counts.has(5)) {
    throw new Error(`Expected native 169 pin 3:0 === 5, observed counts: ${JSON.stringify([...list169Counts])}.`);
  }
  if (assembleInstances < 5 || splitInstances < 5) {
    throw new Error(`Expected >=5 assemble and >=5 split role instances, got ${assembleInstances}/${splitInstances}.`);
  }

  // Verify all 5 bridge signals are patched in the player graph
  const clientHeads = clientScriptSignalHeads(bytesBuf);
  const f10Reg = one(f10, 5);
  const listenByName = new Map();
  for (const regEntry of messages(f10Reg, 3)) {
    const name = utf8.decode(one(regEntry, 3));
    listenByName.set(name, Number(one(one(regEntry, 2), 5, 0)));
  }
  for (const listenSig of ['NS_SAVE_REQ', 'NS_LOAD_REQ', 'NS_CLEAR_REQ']) {
    const id = listenByName.get(listenSig);
    if (!id || !patchedSignalNodeIds.has(id)) {
      throw new Error(`Missing patched listen signal node for ${listenSig} (${id}).`);
    }
  }
  for (const sendClientSig of ['NS_SAVE_ACK', 'NS_LOAD_ACK']) {
    const id = clientHeads.get(sendClientSig)?.nodeId;
    if (!id || !patchedSignalNodeIds.has(id)) {
      throw new Error(`Missing patched client-script signal node for ${sendClientSig} (${id}).`);
    }
  }

  return {
    saveConfig: {
      slotKey: tpl.slotKey,
      templateId: tpl.templateId,
      structId: entry.structId,
      outerLength: entry.outerLength,
      innerLength: structure.fields[0].encodedDefaultLength,
      totalIntCapacity: tpl.totalIntCapacity,
      enabled: tpl.enabled,
      issues: saveConfig.issues.length,
    },
    validateStatus: validated.status,
    playerGraph: {
      graphId: expectedGraphId,
      name: playerGraph.name,
      editorCount: playerGraph.editorCount,
      nativeGetCount,
      nativeSetCount,
      ordinaryLastReqGet,
      ordinaryLastReqSet,
      list169Counts: [...list169Counts].sort((a, b) => a - b),
      affiliationsCount: affiliations.length,
      assembleInstances,
      splitInstances,
    },
    signals: listedSignals.signals,
    clientScripts: {
      ok: clientCheck.ok,
      errors: clientCheck.errors,
      warnings: clientCheck.warnings,
      scripts: listedScripts.scripts.map(s => ({name: s.name, file: s.file, lines: s.lines})),
    },
  };
}

function buildRunbookMarkdown({candidateSha256, candidateBytes, baseSha256, expectedChecksum, graphId}) {
  return `# CN 7.2 原生存档 5×100 \`int_list\` 实验包验收指南

- **候选文件**: \`${CANDIDATE_GIL_FILENAME}\`
- **SHA-256**: \`${candidateSha256}\`
- **字节大小**: \`${candidateBytes}\` bytes
- **官方底图 SHA-256**: \`${baseSha256}\`
- **结构契约**: \`RunSave { data: 整数列表[100] }\` × \`outerLength = 5\`（总容量 \`500\` 个有符号 int32，槽位键 \`1_chip_1\`）
- **玩家节点图 ID**: \`${graphId}\`（\`_GSTS_NativeSaveBridge\`）
- **确定性 500-int 测试向量预期校验和**: \`${expectedChecksum}\`
- **构建状态**: \`runtimeVerified: false\`（仅静态协议读回校验通过，待 CN 7.2 真机 3-Session 验收）

## 导入前完整性核对

\`\`\`bash
sha256sum --strict -c SHA256SUMS
\`\`\`

## CN 7.2 编辑器导入与 3-Session 无结算验收步骤

1. 打开 **CN 7.2 千星奇域编辑器**，导入 \`${CANDIDATE_GIL_FILENAME}\`。
   - 检查：导入无报错；存档模板 \`RunSaveTemplate\` 已启用，槽位 \`1_chip_1\` 绑定 \`RunSave\`（\`outerLength = 5\`，成员 \`data\` 为长度 100 的整数列表）；玩家模板挂有 \`_GSTS_NativeSaveBridge\` 与变量 \`NS_LAST_REQ_ID\`；客户端界面 \`NS_TestHud\` 挂有 \`NS_TestDriver.lua\`（依赖 \`SaveBridge.lua\`）。
2. 开启日志窗口并勾选 **客户端脚本**，进入 **试玩**。屏幕中央显示 HUD 面板与 4 个按钮（也可按键盘 \`1 / 2 / 3 / 4\` 触发）：

| 阶段 | 操作 | 预期 HUD / 日志输出 |
|---|---|---|
| **Session 1 (初始读取)** | 进入试玩等待 0.5s 自动 \`BOOT\` 读取 | \`BOOT LOAD_ACK req=1 status=OK_EMPTY len=0 checksum=0\`（严禁出现 \`ERR_READ_FAILED\`） |
| **Session 1 (写入 500)** | 点击 **\`[1] 写入500整数 (Save 500)\`**（或按 \`1\`） | \`SAVE_ACK req=2 status=OK_DATA len=500 checksum=${expectedChecksum} (PASS)\` |
| **Session 1 (本局读回)** | 点击 **\`[2] 读取并校验 (Load & Verify)\`**（或按 \`2\`） | \`MANUAL LOAD_ACK ... status=OK_DATA len=500 checksum=${expectedChecksum} mismatchCount=0 firstBad=-1 (PASS)\` |
| **Session 1 (DoD-4 异常保护)** | 点击 **\`[4] 异常保护测试 (DoD-4)\`**（或按 \`4\`） | 依次验证 \`nonInt\` / \`over501_cli\` / \`over501_srv\` / \`lenMismatch\` / \`badChecksum\` / \`staleReqId\` 全部 \`ERR_REJECTED\`，随后 \`load\` 仍为 \`OK_DATA len=500 mismatchCount=0\` -> \`DOD4 PASS\` |
| **Session 2 (无结算重进自动读取)** | **不触发局内结算**，直接退出试玩并重新开始试玩 | 自动 \`BOOT\` 读取立即返回 \`BOOT LOAD_ACK ... status=OK_DATA len=500 checksum=${expectedChecksum} mismatchCount=0 firstBad=-1 (PASS)\`（证明无结算跨局持久生效） |
| **Session 2 (清空存档)** | 点击 **\`[3] 清空存档 (Clear)\`**（或按 \`3\`） | \`CLEAR_ACK ... status=OK_EMPTY len=0 checksum=0 (PASS)\` |
| **Session 3 (清空后跨局验证)** | 再次无结算退出并重新开始试玩 | 自动 \`BOOT\` 读取返回 \`BOOT LOAD_ACK ... status=OK_EMPTY len=0 checksum=0\`（空态与 \`ERR_READ_FAILED\` 严格区分） |
`;
}

function resolveGitSha() {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {cwd: REPO_ROOT, encoding: 'utf8'}).trim();
  } catch {
    return 'unknown';
  }
}

export async function buildNativeSaveExperimentGil({outDir = DEFAULT_OUT_DIR, basePath = DEFAULT_BASE_GIL} = {}) {
  const resolvedBase = path.resolve(basePath);
  const resolvedOut = path.resolve(outDir);
  const baseBytes = fs.readFileSync(resolvedBase);
  const baseSha256 = sha(baseBytes);
  const baseRoot = container(baseBytes);
  const baseLevelIdentity = String(one(baseRoot, 1, 0));

  assertNoIdCollisions(baseRoot);

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'miliastra-ns-exp-'));
  try {
    const setupDir = path.join(scratch, 'setup');
    const buildDir = path.join(scratch, 'build');
    fs.mkdirSync(setupDir, {recursive: true});
    fs.mkdirSync(buildDir, {recursive: true});

    // Step 1: Synthesize clean protocol-complete CN 7.2 donor GIL on top of official base.
    const donor = synthesizeRegistrationGil(baseBytes, {
      levelIdentity: EXPERIMENT_IDS.donorLevelIdentity,
      templateId: EXPERIMENT_IDS.templateId,
      structId: EXPERIMENT_IDS.structId,
      internalId: EXPERIMENT_IDS.internalId,
      roleNodeIds: EXPERIMENT_IDS.roleNodeIds,
      outerLength: SAVE_BRIDGE_LIMITS.outerLength,
    });
    const donorPath = path.join(setupDir, 'protocol-donor.gil');
    fs.writeFileSync(donorPath, donor.bytes);

    // Step 2: Apply registration through real MCP copyNativeSaveRegistration pipeline.
    const registered = copyNativeSaveRegistration({
      target: {
        mapPath: resolvedBase,
        sourceSha256: baseSha256,
        levelIdentity: baseLevelIdentity,
      },
      donor: {
        mapPath: donorPath,
        sourceSha256: sha(donor.bytes),
        levelIdentity: EXPERIMENT_IDS.donorLevelIdentity,
        templateId: EXPERIMENT_IDS.templateId,
        structId: EXPERIMENT_IDS.structId,
      },
      testCopyConfirmed: true,
      outputName: 'step1-registered',
    }, setupDir);

    // Step 3: Declare ordinary per-session NS_LAST_REQ_ID integer variable on player prefab.
    let currentPath = addComponents({
      mapPath: registered.mapPath,
      prefab: 'player',
      variables: [{name: 'NS_LAST_REQ_ID', type: 'integer', value: 0}],
      outputName: 'step2-player-vars',
    }, setupDir).mapPath;

    // Step 4: Register all 5 SAVE_BRIDGE_SIGNALS via addSignal.
    for (let i = 0; i < SAVE_BRIDGE_SIGNALS.length; i++) {
      const sig = SAVE_BRIDGE_SIGNALS[i];
      currentPath = addSignal({
        mapPath: currentPath,
        name: sig.name,
        parameters: sig.parameters.map(p => ({name: p.name, type: p.type})),
        outputName: `step3-sig-${i}-${sig.name}`,
      }, setupDir).mapPath;
    }

    // Step 5: Attach empty server entity graph to player prefab via addGraph.
    const addedGraph = addGraph({
      mapPath: currentPath,
      name: '_GSTS_NativeSaveBridge',
      kind: 'server',
      attachToPrefab: 'player',
      outputName: 'step4-player-graph',
    }, setupDir);
    currentPath = addedGraph.mapPath;
    const targetGraphId = addedGraph.graphId;
    const targetGraphName = addedGraph.name;

    // Step 6: Build protocol-complete cross-level witness GIL on top of official base.
    const witnessSeed = synthesizeRegistrationGil(baseBytes, {
      levelIdentity: EXPERIMENT_IDS.witnessLevelIdentity,
      templateId: EXPERIMENT_IDS.templateId,
      structId: EXPERIMENT_IDS.structId,
      internalId: EXPERIMENT_IDS.internalId,
      roleNodeIds: EXPERIMENT_IDS.roleNodeIds,
      outerLength: SAVE_BRIDGE_LIMITS.outerLength,
    });
    const witnessSeedPath = path.join(setupDir, 'witness-seed.gil');
    fs.writeFileSync(witnessSeedPath, witnessSeed.bytes);
    const witnessAddedGraph = addGraph({
      mapPath: witnessSeedPath,
      name: '_GSTS_NativeSaveWitness',
      kind: 'server',
      attachToPrefab: 'player',
      outputName: 'witness-with-slot',
    }, setupDir);
    const witnessWithSlotBytes = fs.readFileSync(witnessAddedGraph.mapPath);
    const witnessSlot = graphSlot(container(witnessWithSlotBytes), witnessAddedGraph.graphId);
    const witnessBody = buildProtocolWitnessGraphBody({
      graphHeader: witnessSlot.header,
      graphName: witnessSlot.name,
      structId: EXPERIMENT_IDS.structId,
      assembleId: EXPERIMENT_IDS.roleNodeIds[0],
      splitId: EXPERIMENT_IDS.roleNodeIds[1],
      assembleInputPinSerial: witnessSeed.assembleInputPinSerial,
      splitInputPinSerial: witnessSeed.splitInputPinSerial,
    });
    const witnessFinalBytes = wrap(witnessWithSlotBytes, witnessSlot.withGraph(witnessBody));
    const witnessPath = path.join(setupDir, 'protocol-witness.gil');
    fs.writeFileSync(witnessPath, witnessFinalBytes);

    // Step 7: Compile & lower SaveBridge server TS through real Service.buildNativeSaveGraph.
    const serverTs = generateSaveBridgeServerTs({
      graphId: targetGraphId,
      graphName: targetGraphName,
    });
    const targetBytes = fs.readFileSync(currentPath);
    const service = new Service({workspace: buildDir, saveRoots: [setupDir], allowLive: false});
    const builtGraph = await service.buildNativeSaveGraph({
      protocol: 'native-save-v1',
      testCopyConfirmed: true,
      mapPath: currentPath,
      witnessMapPath: witnessPath,
      sourceSha256: sha(targetBytes),
      witnessSha256: sha(witnessFinalBytes),
      levelIdentity: baseLevelIdentity,
      witnessLevelIdentity: EXPERIMENT_IDS.witnessLevelIdentity,
      graphId: targetGraphId,
      witnessGraphId: witnessAddedGraph.graphId,
      binding: {
        templateId: EXPERIMENT_IDS.templateId,
        structId: EXPERIMENT_IDS.structId,
        member: 'data',
      },
      code: serverTs,
      outputName: 'step5-built-graph',
    });
    currentPath = builtGraph.mapPath;

    // Step 8: Mount SaveBridge.lua and NS_TestDriver.lua via setClientScript.
    const saveBridgeRes = setClientScript({
      mapPath: currentPath,
      name: 'SaveBridge',
      file: 'SaveBridge.lua',
      source: generateSaveBridgeLua(),
      outputName: 'step6-savebridge-lua',
    }, setupDir);
    if (saveBridgeRes.problems?.length) {
      throw new Error(`SaveBridge.lua client script problems: ${JSON.stringify(saveBridgeRes.problems)}`);
    }
    currentPath = saveBridgeRes.mapPath;

    const driverRes = setClientScript({
      mapPath: currentPath,
      name: 'NS_TestDriver',
      file: 'NS_TestDriver.lua',
      source: generateExperimentDriverLua(),
      outputName: 'step7-driver-lua',
    }, setupDir);
    if (driverRes.updateNotEnabled || driverRes.coloursLookLikeFractions || driverRes.fillNeedsMask) {
      throw new Error(`NS_TestDriver.lua static lint warning: ${JSON.stringify(driverRes)}`);
    }
    currentPath = driverRes.mapPath;

    // Step 9: Add NS_TestHud client UI via addClientUi.
    const uiRes = addClientUi({
      mapPath: currentPath,
      name: 'NS_TestHud',
      script: 'NS_TestDriver',
      showCursor: true,
      controls: buildHudControls(),
      outputName: 'step8-client-ui',
    }, setupDir);
    if (uiRes.offPhoneCanvas?.length) {
      throw new Error(`NS_TestHud has offPhoneCanvas controls: ${JSON.stringify(uiRes.offPhoneCanvas)}`);
    }
    if (uiRes.problems?.length) {
      throw new Error(`NS_TestHud client UI problems: ${JSON.stringify(uiRes.problems)}`);
    }
    currentPath = uiRes.mapPath;

    // Step 10: Write candidate GIL and perform full readback verification on disk.
    fs.mkdirSync(resolvedOut, {recursive: true});
    const candidatePath = path.join(resolvedOut, CANDIDATE_GIL_FILENAME);
    const candidateBuf = fs.readFileSync(currentPath);
    fs.writeFileSync(candidatePath, candidateBuf);

    const verification = verifyCandidateGil({
      candidatePath,
      expectedGraphId: targetGraphId,
      expectedSlotKey: nativeSaveSlotKey,
      expectedStructId: EXPERIMENT_IDS.structId,
      expectedTemplateId: EXPERIMENT_IDS.templateId,
    });

    const candidateSha256 = sha(candidateBuf);
    const expectedChecksum = computeSaveChecksum(generateDeterministicTestVector500());

    // Step 11: Emit SHA256SUMS, manifest.json, and RUNBOOK.md.
    const sha256SumsPath = path.join(resolvedOut, 'SHA256SUMS');
    fs.writeFileSync(sha256SumsPath, `${candidateSha256}  ${CANDIDATE_GIL_FILENAME}\n`, 'utf8');

    const manifest = {
      artifact: CANDIDATE_GIL_FILENAME,
      gitSha: resolveGitSha(),
      builtAtUtc: new Date().toISOString(),
      baseGil: path.relative(REPO_ROOT, resolvedBase),
      baseSha256,
      baseLevelIdentity,
      candidateSha256,
      byteLength: candidateBuf.length,
      expectedTestVector500Checksum: expectedChecksum,
      runtimeVerified: false,
      wireSource: 'protocol-synthesized-on-official-cn72-base',
      ids: {
        templateId: EXPERIMENT_IDS.templateId,
        structId: EXPERIMENT_IDS.structId,
        internalId: EXPERIMENT_IDS.internalId,
        roleNodeIds: [...EXPERIMENT_IDS.roleNodeIds],
        playerGraphId: targetGraphId,
      },
      checks: verification,
    };
    const manifestPath = path.join(resolvedOut, 'manifest.json');
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    const runbookPath = path.join(resolvedOut, 'RUNBOOK.md');
    fs.writeFileSync(runbookPath, buildRunbookMarkdown({
      candidateSha256,
      candidateBytes: candidateBuf.length,
      baseSha256,
      expectedChecksum,
      graphId: targetGraphId,
    }), 'utf8');

    return {
      outDir: resolvedOut,
      candidatePath,
      sha256SumsPath,
      manifestPath,
      runbookPath,
      manifest,
    };
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
}

function parseCliArgs(argv) {
  let outDir = DEFAULT_OUT_DIR;
  let basePath = DEFAULT_BASE_GIL;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out' && argv[i + 1]) {
      outDir = argv[++i];
    } else if (arg.startsWith('--out=')) {
      outDir = arg.slice('--out='.length);
    } else if (arg === '--base' && argv[i + 1]) {
      basePath = argv[++i];
    } else if (arg.startsWith('--base=')) {
      basePath = arg.slice('--base='.length);
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return {outDir, basePath};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {outDir, basePath} = parseCliArgs(process.argv.slice(2));
  const result = await buildNativeSaveExperimentGil({outDir, basePath});
  console.log(JSON.stringify({
    ok: true,
    candidatePath: result.candidatePath,
    candidateSha256: result.manifest.candidateSha256,
    byteLength: result.manifest.byteLength,
    baseSha256: result.manifest.baseSha256,
    expectedTestVector500Checksum: result.manifest.expectedTestVector500Checksum,
    runtimeVerified: result.manifest.runtimeVerified,
    wireSource: result.manifest.wireSource,
    checks: result.manifest.checks,
  }, null, 2));
}
