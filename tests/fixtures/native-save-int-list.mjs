import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {irToGia} from 'genshin-ts/compiler/ir_to_gia_transform/index';
import {packageRoot} from '../../src/adapter.mjs';
import {nativeSaveBuildMarkers} from '../../src/scene/native-save-build.mjs';
import {container, field, fields, one, replace, wrap} from '../../src/scene/wire.mjs';

export const terrainSamplePath = fileURLToPath(new URL('./editor-2026-11-18-terrain-sample.gil', import.meta.url));
export const signalSamplePath = fileURLToPath(new URL('./editor-2026-10-13-signal4.gil', import.meta.url));

export const intListIds = Object.freeze({
  level: '1073742001',
  donorLevel: '1073743011',
  witnessLevel: '1073743012',
  terrainLevel: '1073742706',
  template: 1073741825,
  structure: 1077936132,
  targetGraph: 1073741840,
  witnessGraph: 1073741837,
  player: 1086324737,
  assemble: 1610613100,
  split: 1610613101,
  modify: 1610613102,
});

export const intListTargetName = '_GSTS_RunSaveIntList';

const giaProtoPath = path.join(packageRoot, 'dist', 'src', 'thirdparty',
  'Genshin-Impact-Miliastra-Wonderland-Code-Node-Editor-Pack', 'protobuf', 'gia.proto');

const bytes = (...parts) => Buffer.concat(parts);
const num = (tag, value) => field(tag, 0, value);
const msg = (tag, ...parts) => field(tag, 2, bytes(...parts));
const str = (tag, value) => field(tag, 2, Buffer.from(value, 'utf8'));
const header = (klass, kind, id) => bytes(num(1, klass), num(2, 20000), num(3, kind), num(5, id));
const ref = (kind, index = 0) => bytes(num(1, kind), ...(index ? [num(2, index)] : []));
const link = (node, index = 0) => msg(5, num(1, node), msg(2, ref(4, index)), msg(3, ref(4, index)));
const pin = (kind, index, type, ...body) => msg(4, msg(1, ref(kind, index)), msg(2, ref(kind, index)), num(4, type), ...body);

const composite = (type, index, structId) => msg(3, num(1, 10000), num(2, 1), msg(110, num(1, index),
  msg(2, num(1, type === 25 ? 10001 : 10002), msg(4, num(1, 1),
    msg(100, num(1, type), num(2, 1), msg(100, num(1, structId)))), msg(type === 25 ? 108 : 109)),
  msg(5, num(4, 1))));

function memberValue(typeId, innerLength) {
  if (typeId === 3) return msg(13);
  if (typeId === 6) return msg(16, str(1, ''));
  if (typeId === 8) return msg(18, field(1, 2, Buffer.alloc(innerLength, 0)));
  throw new Error(`Unsupported synthetic member typeId ${typeId}.`);
}

function buildStructureRecord({structId, structName, memberName, memberTypeId, innerLength, includeClassBase = false}) {
  const member = msg(3,
    msg(1, num(1, memberTypeId), msg(2)),
    msg(3, num(1, memberTypeId), msg(2, num(1, memberTypeId), msg(2)), memberValue(memberTypeId, innerLength)),
    str(5, memberName), str(501, memberName), num(502, memberTypeId), num(503, 1));
  const mirror = tag => msg(tag, num(1, structId), num(2, 2), member, str(501, structName),
    ...(includeClassBase ? [num(502, 1)] : []), num(503, 13));
  return msg(6, mirror(1), mirror(2), num(3, 13), num(4, 1), ...(includeClassBase ? [num(5, 1)] : []));
}

function buildNineRoleDefinitions({structId, memberName, memberTypeId, startNodeId = intListIds.assemble}) {
  const roleNames = {104: '拼装结构体', 105: '拆分结构体', 106: '修改结构体'};
  const memberClass = memberTypeId === 8 ? 10002 : memberTypeId === 6 ? 5 : 2;
  let nodeId = startNodeId;
  let pinSerial = 1;
  const head = (tag, graphType, variant, id) => msg(tag, num(1, 10001), num(2, graphType), num(3, variant), num(5, id));
  const plainPin = (tag, isStruct = false) => msg(tag, msg(4, ...(isStruct ? [msg(104, num(2, structId))] : [])), num(8, pinSerial++));
  const memberPin = (tag, kind) => msg(tag, str(1, memberName), msg(3, ref(kind, 0)),
    msg(4, num(1, memberClass), num(3, memberTypeId), num(4, memberTypeId)), num(8, pinSerial++));
  const makeRole = (graphType, role) => {
    const id = nodeId++;
    const heads = msg(4,
      head(1, graphType, 22001, id),
      head(2, graphType, graphType === 20000 ? 22001 : 22000, graphType === 20000 ? id : role === 104 ? 1060 : 1061),
      msg(4));
    let rolePins;
    if (role === 106) {
      rolePins = [plainPin(100), plainPin(101), plainPin(102, true), plainPin(102), plainPin(102), plainPin(102)];
    } else if (graphType === 20000 && role === 104) {
      rolePins = [memberPin(102, 3), plainPin(103, true)];
    } else if (graphType === 20000 && role === 105) {
      rolePins = [plainPin(102, true), memberPin(103, 4)];
    } else {
      rolePins = [plainPin(102, role === 105), plainPin(103, role === 104)];
    }
    return msg(2, msg(1, heads, ...rolePins,
      msg(107, num(1, 999 + role - 100), msg(role, num(1, structId))),
      str(200, roleNames[role]), num(203, role === 106 ? 1 : 5), num(204, role === 106 ? 3 : 4)));
  };
  return [20000, 20001, 20002, 20007].flatMap(graphType =>
    (graphType === 20000 ? [104, 105, 106] : [104, 105]).map(role => makeRole(graphType, role)));
}

function buildTemplateSection({templateId, templateName = 'RunSaveTemplate', templateEnabled = true,
  boundTemplate = true, structId, outerLength = 5, slotKey = '1_chip_1'}) {
  return msg(31, msg(1, num(1, templateId), msg(2,
    ...(templateEnabled ? [num(1, 1)] : []),
    msg(2, num(1, 1), msg(2, ...(boundTemplate ? [num(1, 1), num(2, structId)] : [])), num(3, outerLength), str(4, slotKey)),
    str(501, templateName))));
}

function wrapGil(payload) {
  const hdr = Buffer.alloc(20);
  hdr.writeUInt32BE(payload.length + 20, 0);
  hdr.writeUInt32BE(1, 4);
  hdr.writeUInt32BE(0x326, 8);
  hdr.writeUInt32BE(2, 12);
  hdr.writeUInt32BE(payload.length, 16);
  return bytes(hdr, payload, Buffer.from('00000679', 'hex'));
}

export function nativeSaveIntListConfigFixture({
  structId = intListIds.structure,
  templateId = intListIds.template,
  levelIdentity = intListIds.level,
  structName = 'RunSave',
  memberName = 'data',
  memberTypeId = 8,
  innerLength = 100,
  outerLength = 5,
  templateEnabled = true,
  boundTemplate = true,
  slotKey = '1_chip_1',
  editorVersion = 'CNRELWin7.2.0',
  startNodeId = intListIds.assemble,
} = {}) {
  const structure = buildStructureRecord({structId, structName, memberName, memberTypeId, innerLength, includeClassBase: true});
  const roles = buildNineRoleDefinitions({structId, memberName, memberTypeId, startNodeId});
  const payload = bytes(
    num(1, BigInt(levelIdentity)),
    str(2, 'Synthetic RunSave int_list sample'),
    msg(6,
      msg(1, num(1, 33), msg(2), msg(3, msg(5, num(1, 4600), num(2, structId)))),
      msg(1, num(1, 31), msg(2), msg(3, msg(5, num(1, 4400), num(2, templateId))))),
    msg(10, ...roles, structure),
    msg(29, str(1, editorVersion)),
    buildTemplateSection({templateId, templateEnabled, boundTemplate, structId, outerLength, slotKey}),
    str(1000, 'unknown fixture bytes'),
  );
  return wrapGil(payload);
}

// Grafts real registered signals (f10.f2 + f10.f5) from signal4.gil onto the unregistered CN 7.2 terrain target.
export function unregisteredTargetWithSignals() {
  const baseBytes = fs.readFileSync(terrainSamplePath);
  const signalBytes = fs.readFileSync(signalSamplePath);
  const baseRoot = container(baseBytes);
  const signalGraph = fields(one(container(signalBytes), 10));
  const signalDefs = signalGraph.filter(part => part.id === 2);
  const signalRegistry = signalGraph.filter(part => part.id === 5);
  const baseGraph = fields(one(baseRoot, 10));
  const mergedGraph = Buffer.concat([
    ...baseGraph.filter(part => part.id < 2).map(part => part.raw),
    ...signalDefs.map(part => part.raw),
    ...baseGraph.filter(part => part.id > 2 && part.id < 5).map(part => part.raw),
    ...signalRegistry.map(part => part.raw),
    ...baseGraph.filter(part => part.id > 5).map(part => part.raw),
  ]);
  return {
    bytes: wrap(baseBytes, replace(baseRoot, 10, 2, mergedGraph)),
    signalDefs: signalDefs.map(part => part.raw),
    signalRegistry: signalRegistry.map(part => part.raw),
  };
}

export function nativeSaveIntListRegistrationWitness({
  levelIdentity = intListIds.donorLevel,
  templateId = intListIds.template,
  structId = intListIds.structure,
  structName = 'RunSave',
  memberName = 'data',
  memberTypeId = 8,
  innerLength = 100,
  outerLength = 5,
  enabled = true,
  startNodeId = intListIds.assemble,
} = {}) {
  const target = fs.readFileSync(terrainSamplePath);
  const root = container(target);
  const structure = buildStructureRecord({structId, structName, memberName, memberTypeId, innerLength, includeClassBase: true});
  const roles = buildNineRoleDefinitions({structId, memberName, memberTypeId, startNodeId});
  const targetGraphFields = fields(one(root, 10));
  const graphs = Buffer.concat([
    ...targetGraphFields.filter(f => f.id === 1).map(f => f.raw),
    ...roles,
    ...targetGraphFields.filter(f => f.id === 3).map(f => f.raw),
    structure,
    ...targetGraphFields.filter(f => f.id === 7).map(f => f.raw),
  ]);
  const registrations = new Map([[31n, [4400, templateId]], [33n, [4600, structId]]]);
  const library = Buffer.concat(fields(one(root, 6)).map(part => {
    const kind = part.id === 1 ? fields(part.data).find(p => p.id === 1 && p.wire === 0)?.value : undefined;
    const item = registrations.get(kind);
    return item === undefined ? part.raw : msg(1, replace(part.data, 3, 2,
      Buffer.concat([one(part.data, 3), msg(5, num(1, item[0]), num(2, item[1]))])));
  }));
  const templateSection = one(buildTemplateSection({templateId, templateEnabled: enabled, boundTemplate: true, structId, outerLength}), 31);
  let witness = replace(root, 1, 0, BigInt(levelIdentity));
  witness = replace(witness, 6, 2, library);
  witness = replace(witness, 10, 2, graphs);
  return wrap(target, replace(witness, 31, 2, templateSection));
}

function affiliationSchema(family, structId) {
  const descriptors = {
    50: [[3, 0, 1], [3, 1, 6], [3, 2, 4], [4, 0, 26]],
    142: [[3, 0, 26], [4, 0, 3]],
    128: [[3, 0, 26], [3, 1, 3], [4, 0, 25]],
    169: [[3, 0, 3], ...Array.from({length: 100}, (_, i) => [3, i + 1, 25]), [4, 0, 26]],
    22: [[3, 0, 1], [3, 1, 6], [3, 2, 26], [3, 3, 4], [3, 4, 4]],
  }[family];
  const structure = msg(104, num(2, structId));
  return msg(3, ...descriptors.map(([kind, index, type]) => msg(kind === 3 ? 102 : 103, msg(3, ref(kind, index)),
    msg(4, num(3, type), num(4, type), ...(type === 25 ? [structure] : type === 26 ?
      [msg(102, msg(1, num(1, 10001), structure))] : [])))),
  str(2000, 'opaque synthetic schema'));
}

function ordinaryCustomVarNodes(startNodeId, varNames) {
  const out = [];
  let id = startNodeId;
  for (const varName of varNames) {
    const getGeneric = header(10001, 22000, 50);
    const getConcrete = header(10001, 22000, 1050);
    const setGeneric = header(10001, 22000, 22);
    const setConcrete = header(10001, 22000, 1022);
    const alias = msg(3, num(1, 5), msg(105, str(1, varName)));
    // Ordinary Get(50) and Set(22): HAVE f3 concrete header, NO f10 usingStruct, scalar int pin type 3 (NOT 26).
    out.push(msg(3, num(1, id++), msg(2, getGeneric), msg(3, getConcrete),
      pin(3, 0, 1, link(90)), pin(3, 1, 6, alias), pin(4, 0, 3, msg(3, num(1, 2), msg(102)))));
    out.push(msg(3, num(1, id++), msg(2, setGeneric), msg(3, setConcrete),
      pin(3, 0, 1, link(90)), pin(3, 1, 6, alias), pin(3, 2, 3, msg(3, num(1, 2), msg(102, num(1, 7))))));
  }
  return out;
}

export function buildWitnessGraphBody({
  graphId = intListIds.witnessGraph,
  graphName = 'Synthetic RunSave Witness',
  structId = intListIds.structure,
  assembleId = intListIds.assemble,
  splitId = intListIds.split,
  memberTypeId = 8,
  getSlotKey = '1_chip_1',
  setSlotKey = getSlotKey,
  includeOrdinaryCustomVars = false,
  ordinaryVarNames = ['score', 'RunSave'],
  includeListCountPin = false,
  listCountPinValue = 1,
  foreignId,
} = {}) {
  const nativeFamily = (nodeId, family, subtype, affType, ...ports) => {
    const generic = header(10001, 22000, family);
    const info = bytes(msg(1, generic), num(2, subtype), num(3, 1), msg(100, num(1, structId)));
    return {
      node: msg(3, num(1, nodeId), msg(2, generic), ...ports, msg(10, info)),
      aff: msg(7, msg(1, info), msg(2, num(1, affType)), affiliationSchema(family, structId)),
    };
  };
  const roleNode = (nodeId, family, ...ports) => {
    const h = header(10001, 22001, family);
    return msg(3, num(1, nodeId), msg(2, h), msg(3, h), ...ports);
  };
  const getAlias = msg(3, num(1, 5), msg(105, str(1, getSlotKey)));
  const setAlias = msg(3, num(1, 5), msg(105, str(1, setSlotKey)));
  const countPin = msg(4,
    msg(1, ref(3, 0)),
    msg(2, ref(3, 0)),
    msg(3, num(1, 2), num(2, 1), msg(4, num(1, 1)), msg(102, ...(listCountPinValue ? [num(1, listCountPinValue)] : []))),
    num(4, 3));
  const pairs = [
    nativeFamily(91, 50, 175, 23, pin(3, 0, 1, link(90)), pin(3, 1, 6, getAlias), pin(4, 0, 26, composite(26, 22, structId))),
    nativeFamily(92, 142, 10, 79, pin(3, 0, 26, composite(26, 10, structId), link(91))),
    nativeFamily(93, 128, 10, 73, pin(3, 0, 26, composite(26, 10, structId), link(91)),
      pin(3, 1, 3, msg(3, num(1, 2), msg(102))), pin(4, 0, 25, composite(25, 10, structId))),
    nativeFamily(95, 169, 10, 47,
      ...(includeListCountPin ? [countPin] : []),
      ...Array.from({length: 100}, (_, i) =>
        pin(3, i + 1, 25, composite(25, 10, structId), ...(i === 0 ? [link(94)] : []))),
      pin(4, 0, 26, composite(26, 10, structId))),
    nativeFamily(96, 22, 175, 27, pin(3, 0, 1, link(90)), pin(3, 1, 6, setAlias),
      pin(3, 2, 26, composite(26, 22, structId), link(95))),
  ];
  if (foreignId) {
    const aff = one(pairs[0].aff, 7);
    pairs[0].aff = msg(7, replace(aff, 3, 2, bytes(one(aff, 3), num(1900, foreignId))));
  }
  const assembleInputPin = memberTypeId === 8
    ? pin(3, 0, 8, msg(3, num(1, 10002), msg(109)))
    : pin(3, 0, 3, msg(3, num(1, 2), msg(102, num(1, 101))));
  return bytes(
    msg(1, header(10000, 21001, graphId)),
    str(2, graphName),
    roleNode(90, 71),
    ...pairs.map(({node}) => node),
    roleNode(94, assembleId, assembleInputPin),
    roleNode(97, splitId, pin(3, 0, 25, link(93))),
    ...(includeOrdinaryCustomVars ? ordinaryCustomVarNodes(200, ordinaryVarNames) : []),
    ...pairs.map(({aff}) => aff),
  );
}

// Builds a matched (target, witness) pair sharing context for scene_copy_native_save_graph tests.
export function nativeSaveGraphPair({
  mode = 'int_list',
  outerLength = mode === 'int_list' ? 5 : 1,
  innerLength = 100,
  getSlotKey = '1_chip_1',
  setSlotKey = getSlotKey,
  includeOrdinaryCustomVars = false,
  ordinaryVarNames = ['score', 'RunSave'],
  graphId = intListIds.witnessGraph,
  graphName = 'Player Graph',
} = {}) {
  const memberTypeId = mode === 'int_list' ? 8 : 3;
  const structName = mode === 'int_list' ? 'RunSave' : 'TestRow';
  const memberName = mode === 'int_list' ? 'data' : 'value';
  const seed = nativeSaveIntListConfigFixture({structName, memberName, memberTypeId, innerLength, outerLength});
  const basePayload = container(seed);
  const emptyGraph = bytes(msg(1, header(10000, 21001, graphId)), str(2, graphName));
  const witnessGraph = buildWitnessGraphBody({
    graphId, graphName, memberTypeId, getSlotKey, setSlotKey, includeOrdinaryCustomVars, ordinaryVarNames,
  });
  const buildLevel = (graphBody, f46Pair) => wrap(seed, bytes(
    replace(basePayload, 10, 2, bytes(msg(1, field(1, 2, graphBody)), one(basePayload, 10))),
    msg(4, msg(1, num(1, intListIds.player), num(2, 1000000),
      msg(7, num(1, 3), msg(13, msg(1, msg(1, num(1, 1), num(2, graphId), num(501, 20000))))))),
    msg(46, msg(1, num(1, f46Pair[0]), num(2, f46Pair[1])), msg(1, num(1, 20), num(2, 21))),
  ));
  return {
    target: buildLevel(emptyGraph, [100, 101]),
    witness: buildLevel(witnessGraph, [200, 201]),
    witnessGraph,
    levelIdentity: intListIds.level,
    graphId,
    structId: intListIds.structure,
    templateId: intListIds.template,
  };
}

// Builds a synthetic GIL for buildNativeSaveGraph (same-level or cross-level) for RunSave { data: int[100] } or single-int.
export function syntheticIntListSaveBuild({
  mode = 'int_list',
  levelIdentity = intListIds.level,
  outerLength = mode === 'int_list' ? 5 : 1,
  innerLength = 100,
  witnessSlotKey = '1_chip_1',
  setSlotKey = witnessSlotKey,
  includeOrdinaryCustomVars = false,
  includeListCountPin = false,
  listCountPinValue = 1,
  foreignId,
  entityId,
} = {}) {
  const memberTypeId = mode === 'int_list' ? 8 : 3;
  const structName = mode === 'int_list' ? 'RunSave' : 'TestRow';
  const memberName = mode === 'int_list' ? 'data' : 'value';
  const seed = nativeSaveIntListConfigFixture({levelIdentity, structName, memberName, memberTypeId, innerLength, outerLength});
  const root = container(seed);
  const emptyTarget = bytes(msg(1, header(10000, 21001, intListIds.targetGraph)), str(2, intListTargetName));
  const witnessGraph = buildWitnessGraphBody({
    graphId: intListIds.witnessGraph,
    graphName: 'Synthetic RunSave Witness',
    memberTypeId,
    getSlotKey: witnessSlotKey,
    setSlotKey,
    includeOrdinaryCustomVars,
    includeListCountPin,
    listCountPinValue,
    foreignId,
  });
  const locator = id => msg(1, msg(1, num(1, 1), num(2, id), num(501, 20000)));
  const player = msg(4, msg(1, num(1, intListIds.player), num(2, 1000000),
    msg(7, num(1, 3), msg(13, locator(intListIds.witnessGraph), locator(intListIds.targetGraph)))));
  const payload = bytes(
    replace(root, 10, 2, bytes(one(root, 10), msg(1, msg(1, emptyTarget)), msg(1, msg(1, witnessGraph)))),
    player,
    ...(entityId ? [msg(5, msg(1, num(1, entityId)))] : []),
  );
  return wrap(seed, payload);
}

export function crossLevelIntListSaveBuild({
  mode = 'int_list',
  targetLength = 5,
  witnessLength = 1,
  witnessSlotKey = '1_chip_1',
  innerLength = 100,
  ...witnessOptions
} = {}) {
  const target = syntheticIntListSaveBuild({mode, levelIdentity: intListIds.level, outerLength: targetLength, innerLength});
  const witness = syntheticIntListSaveBuild({
    mode,
    levelIdentity: intListIds.witnessLevel,
    outerLength: witnessLength,
    innerLength,
    witnessSlotKey,
    entityId: intListIds.structure,
    ...witnessOptions,
  });
  return {target, witness, witnessLevelIdentity: intListIds.witnessLevel};
}

// Builds a matched (donor, witness) pair derived from terrain-sample.gil for end-to-end createNativeSave tests.
export function createNativeSaveBundle({
  mode = 'int_list',
  outerLength = mode === 'int_list' ? 5 : 1,
  innerLength = 100,
  witnessSlotKey = '1_chip_1',
} = {}) {
  const memberTypeId = mode === 'int_list' ? 8 : 3;
  const structName = mode === 'int_list' ? 'RunSave' : 'TestRow';
  const memberName = mode === 'int_list' ? 'data' : 'value';
  const donor = nativeSaveIntListRegistrationWitness({
    levelIdentity: intListIds.donorLevel,
    structName,
    memberName,
    memberTypeId,
    innerLength,
    outerLength,
  });
  const donorRoot = container(donor);
  const witnessGraph = buildWitnessGraphBody({
    graphId: intListIds.witnessGraph,
    graphName: 'Synthetic RunSave Witness',
    memberTypeId,
    getSlotKey: witnessSlotKey,
  });
  const graphLibrary = fields(one(donorRoot, 10));
  const firstGroupIdx = graphLibrary.findIndex(part => part.id === 1);
  const updatedGroup = bytes(graphLibrary[firstGroupIdx].data, field(1, 2, witnessGraph));
  const updatedLibrary = bytes(...graphLibrary.map((part, i) => i === firstGroupIdx ? field(1, 2, updatedGroup) : part.raw));
  const locator = msg(1, msg(1, num(1, 1), num(2, intListIds.witnessGraph), num(501, 20000)));
  const templates = fields(one(donorRoot, 4)).map(part => {
    if (part.id !== 1 || one(part.data, 1, 0) !== BigInt(intListIds.player)) return part.raw;
    const body = fields(part.data);
    const hasGraphComp = body.some(f => f.id === 7 && fields(f.data).some(c => c.id === 1 && c.value === 3n));
    if (hasGraphComp) {
      const updatedBody = body.map(f => {
        if (f.id !== 7 || !fields(f.data).some(c => c.id === 1 && c.value === 3n)) return f.raw;
        const comp = fields(f.data);
        const f13 = comp.find(c => c.id === 13);
        const updatedF13 = f13 ? field(13, 2, bytes(f13.data, locator)) : msg(13, locator);
        return field(7, 2, bytes(...comp.filter(c => c.id !== 13).map(c => c.raw), updatedF13));
      });
      return field(1, 2, bytes(...updatedBody));
    }
    return field(1, 2, bytes(part.data, msg(7, num(1, 3), msg(13, locator))));
  });
  let witnessRoot = replace(donorRoot, 1, 0, BigInt(intListIds.witnessLevel));
  witnessRoot = replace(witnessRoot, 4, 2, bytes(...templates));
  witnessRoot = replace(witnessRoot, 10, 2, updatedLibrary);
  return {
    target: fs.readFileSync(terrainSamplePath),
    donor,
    witness: wrap(donor, witnessRoot),
    member: memberName,
    targetLevelIdentity: intListIds.terrainLevel,
    donorIdentity: {levelIdentity: intListIds.donorLevel, templateId: intListIds.template, structId: intListIds.structure},
    witnessIdentity: {levelIdentity: intListIds.witnessLevel, graphId: intListIds.witnessGraph},
  };
}

// Compiles a stock IR + GIA for RunSave { data: int[100] } multi-row read, multi-row write, clear, and ordinary custom vars.
export function stockIntListSaveBuild({
  readRows = [0, 4],
  guardThresholds = readRows,
  guarded = true,
  writeCount = 5,
  includeClear = true,
  includeOrdinaryCustomVars = false,
  graphId = intListIds.targetGraph,
  graphName = intListTargetName,
} = {}) {
  const literal = (type, value) => ({type, value});
  const data = (node_id, index, type, extra) => ({type: 'conn', value: {node_id, index, type, ...(extra ?? {})}});
  const dictConn = (node_id, index = 0) => data(node_id, index, 'dict', {dict: {k: 'int', v: 'int_list'}});
  let nextId = 1;
  const alloc = () => nextId++;
  const nodes = [];
  const evtId = alloc();
  const getId = alloc();
  const lenId = alloc();
  const flowChain = [];

  nodes.push({id: evtId, type: 'when_ui_control_group_is_triggered', next: []});
  nodes.push({id: getId, type: 'get_custom_variable', args: [data(evtId, 0, 'entity'), literal('str', nativeSaveBuildMarkers.read)]});
  nodes.push({id: lenId, type: 'query_dictionary_s_length', args: [dictConn(getId)]});

  if (includeOrdinaryCustomVars) {
    const ordGet = alloc(), ordAdd = alloc(), ordSet = alloc();
    nodes.push({id: ordGet, type: 'get_custom_variable', args: [data(evtId, 0, 'entity'), literal('str', 'score')]});
    nodes.push({id: ordAdd, type: 'addition', args: [data(ordGet, 0, 'int'), literal('int', 1)]});
    nodes.push({id: ordSet, type: 'set_custom_variable',
      args: [data(evtId, 0, 'entity'), literal('str', 'score'), data(ordAdd, 0, 'int'), literal('bool', false)], next: []});
    flowChain.push({entry: ordSet, exits: [{id: ordSet}]});

    const ordSameNameGet = alloc(), ordSameNameSet = alloc();
    nodes.push({id: ordSameNameGet, type: 'get_custom_variable', args: [data(evtId, 0, 'entity'), literal('str', 'RunSave')]});
    nodes.push({id: ordSameNameSet, type: 'set_custom_variable',
      args: [data(evtId, 0, 'entity'), literal('str', 'RunSave'), data(ordSameNameGet, 0, 'int'), literal('bool', false)], next: []});
    flowChain.push({entry: ordSameNameSet, exits: [{id: ordSameNameSet}]});
  }

  for (let i = 0; i < readRows.length; i++) {
    const rowIndex = readRows[i];
    const threshold = guardThresholds[i];
    const atId = alloc(), elemId = alloc(), strId = alloc(), printId = alloc();
    nodes.push({id: atId, type: 'query_dictionary_value_by_key', args: [dictConn(getId), literal('int', rowIndex)]});
    nodes.push({id: elemId, type: 'get_corresponding_value_from_list', args: [data(atId, 0, 'int_list'), literal('int', 0)]});
    nodes.push({id: strId, type: 'data_type_conversion_str', args: [data(elemId, 0, 'int')]});
    nodes.push({id: printId, type: 'print_string', args: [data(strId, 0, 'str')], next: []});
    if (guarded) {
      const cmpId = alloc(), brId = alloc();
      nodes.push({id: cmpId, type: 'greater_than', args: [data(lenId, 0, 'int'), literal('int', threshold)]});
      nodes.push({id: brId, type: 'double_branch', args: [data(cmpId, 0, 'bool')], next: [{node_id: printId, source_index: 0}]});
      flowChain.push({entry: brId, exits: [{id: brId, sourceIndex: 1}, {id: printId}]});
    } else {
      flowChain.push({entry: printId, exits: [{id: printId}]});
    }
  }

  if (writeCount > 0) {
    const dictArgs = [];
    for (let i = 0; i < writeCount; i++) {
      const chunkId = alloc();
      nodes.push({id: chunkId, type: 'assembly_list', args: [literal('int', i * 10 + 1), literal('int', i * 10 + 2)]});
      dictArgs.push(literal('int', i), data(chunkId, 0, 'int_list'));
    }
    const dictId = alloc(), setId = alloc();
    nodes.push({id: dictId, type: 'assembly_dictionary', args: dictArgs});
    nodes.push({id: setId, type: 'set_custom_variable',
      args: [data(evtId, 0, 'entity'), literal('str', nativeSaveBuildMarkers.write), dictConn(dictId), literal('bool', false)], next: []});
    flowChain.push({entry: setId, exits: [{id: setId}]});
  }

  if (includeClear) {
    const emptyLocalId = alloc(), clearSetId = alloc();
    nodes.push({id: emptyLocalId, type: 'get_local_variable', args: [{type: 'int_list', value: []}]});
    nodes.push({id: clearSetId, type: 'set_custom_variable',
      args: [data(evtId, 0, 'entity'), literal('str', nativeSaveBuildMarkers.write), data(emptyLocalId, 1, 'int_list'), literal('bool', false)], next: []});
    flowChain.push({entry: clearSetId, exits: [{id: clearSetId}]});
  }

  const byId = new Map(nodes.map(n => [n.id, n]));
  let prevExits = [{id: evtId}];
  for (const step of flowChain) {
    for (const exit of prevExits) {
      const node = byId.get(exit.id);
      if (exit.sourceIndex !== undefined) node.next.push({node_id: step.entry, source_index: exit.sourceIndex});
      else node.next.push(step.entry);
    }
    prevExits = step.exits;
  }

  const ir = {
    ir_version: 1,
    ir_type: 'node_graph',
    graph: {type: 'server', mode: 'beyond', sub_type: 'entity', id: graphId, name: graphName},
    variables: [],
    nodes,
  };
  const compiledGia = Buffer.from(irToGia(structuredClone(ir), {protoPath: giaProtoPath}));
  return {compiledGia, compiledIr: Buffer.from(JSON.stringify([ir]))};
}

export function runSaveCreateTsCode({mode = 'int_list'} = {}) {
  if (mode === 'int') {
    return `import { g } from 'genshin-ts/runtime/core';
g.server({ id: __MCP_GRAPH_ID__, name: __MCP_GRAPH_NAME__ })
  .on('whenUiControlGroupIsTriggered', (event, f) => {
    const player = event.eventSourceEntity;
    f.setCustomVariable(player, '__MCP_NATIVE_SAVE_WRITE__', [97n - event.uiControlGroupIndex], false);
    const rows = f.getCustomVariable(player, '__MCP_NATIVE_SAVE_READ__').asType('int_list');
    const rowCount = f.getListLength(rows);
    if (rowCount > 0n) {
      const row = f.getCorrespondingValueFromList(rows, 0n);
      f.printString(f.dataTypeConversion(row + 11n, 'str'));
    }
  });`;
  }
  return `import { g } from 'genshin-ts/runtime/core';
g.server({ id: __MCP_GRAPH_ID__, name: __MCP_GRAPH_NAME__ })
  .on('whenUiControlGroupIsTriggered', (event, f) => {
    const player = event.eventSourceEntity;
    const score = f.getCustomVariable(player, 'score').asType('int');
    f.setCustomVariable(player, 'score', score + 1n, false);
    const rows = f.getCustomVariable(player, '__MCP_NATIVE_SAVE_READ__').asDict('int', 'int_list');
    if (f.queryDictionarySLength(rows) > 0n) {
      const row0 = f.queryDictionaryValueByKey(rows, 0n);
      f.printString(f.dataTypeConversion(f.getCorrespondingValueFromList(row0, 0n), 'str'));
    }
    if (f.queryDictionarySLength(rows) > 4n) {
      const row4 = f.queryDictionaryValueByKey(rows, 4n);
      f.printString(f.dataTypeConversion(f.getCorrespondingValueFromList(row4, 0n), 'str'));
    }
    if (event.uiControlGroupIndex === 0n) {
      f.setCustomVariable(player, '__MCP_NATIVE_SAVE_WRITE__', [] as bigint[], false);
    } else {
      const c0 = f.assemblyList([1n, 2n], 'int');
      const c1 = f.assemblyList([3n, 4n], 'int');
      const c2 = f.assemblyList([5n, 6n], 'int');
      const c3 = f.assemblyList([7n, 8n], 'int');
      const c4 = f.assemblyList([9n, 10n], 'int');
      f.setCustomVariable(player, '__MCP_NATIVE_SAVE_WRITE__', f.assemblyDictionary([
        { k: 0n, v: c0 }, { k: 1n, v: c1 }, { k: 2n, v: c2 }, { k: 3n, v: c3 }, { k: 4n, v: c4 },
      ]), false);
    }
  });`;
}
