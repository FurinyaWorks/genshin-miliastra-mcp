import fs from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import {fail, inspectBytes, sha} from '../adapter.mjs';
import {achievementGraphBindingsSchema, validateAchievementGraphBindingsSource, verifyAchievementGraphBindings} from './achievement-graph-bindings.mjs';
import {crossLevelTemplates, verifyCrossLevelContext, verifyCrossLevelRoles, verifyEmittedWitnessReferences} from './native-save-cross-level.mjs';
import {graphSlot, playerTemplateOf, readLevel, verifyNativeContext} from './native-save-graph.mjs';
import {inspectSaveConfigBytes, nativeSaveSlotKey} from './save-config.mjs';
import {publishVerifiedSaveCopy} from './save-copy.mjs';
import {container, field, fields, one, replace, wrap} from './wire.mjs';

export const nativeSaveBuildMarkers = Object.freeze({read: '__MCP_NATIVE_SAVE_READ__', write: '__MCP_NATIVE_SAVE_WRITE__'});
const id = z.number().int().min(1).max(0xffffffff);
const checksum = z.string().regex(/^[a-f0-9]{64}$/);
const levelId = z.string().regex(/^[1-9]\d*$/);
const achievementPlanSchema = z.object({
  mapping: achievementGraphBindingsSchema,
  bindings: z.array(achievementGraphBindingsSchema.shape.serials.element.extend({
    nodeId: z.union([z.literal(644), z.literal(645), z.literal(646)]),
  })).min(1),
}).strict();
const input = z.object({
  mapPath: z.string().min(1), witnessMapPath: z.string().min(1), sourceSha256: checksum, witnessSha256: checksum,
  levelIdentity: levelId, witnessLevelIdentity: levelId.optional(), graphId: id, witnessGraphId: id,
  binding: z.object({templateId: id, structId: id, member: z.string().min(1).max(200)}).strict(),
  compiledGia: z.instanceof(Buffer), compiledIr: z.instanceof(Buffer),
  achievementPlan: achievementPlanSchema.optional(),
  outputName: z.string().regex(/^[A-Za-z0-9_-]{1,60}$/).optional(),
}).strict();
const empty = Buffer.alloc(0);
const utf8 = new TextDecoder('utf-8', {fatal: true});
const checked = (condition, reason) => { if (!condition) throw new Error(reason); };
const messages = (bytes, tag) => fields(bytes).filter(entry => entry.id === tag).map(entry => {
  checked(entry.wire === 2, `Expected message field ${tag}.`);
  return entry.data;
});
const int = (bytes, tag) => Number(one(bytes, tag, 0));
const optionalInt = (bytes, tag) => fields(bytes).some(entry => entry.id === tag) ? int(bytes, tag) : 0;
const same = (a, b, reason) => checked(isDeepStrictEqual(a, b), reason);
const family = node => int(one(node, 2), 5);
const nodeIndex = node => int(node, 1);
const readText = (bytes, tag) => utf8.decode(one(bytes, tag));

function verify(code, action) {
  try { return action(); }
  catch (error) {
    fail(`NATIVE_SAVE_BUILD_${code}`, 'Cannot verify the native save graph build.', {reason: error.details?.reason ?? error.message});
  }
}

function sourceFile(file, expected) {
  let bytes;
  try { bytes = fs.readFileSync(file); }
  catch (error) { fail('INVALID_MAP_PATH', 'Could not read the native save build input.', {reason: error.code ?? error.message}); }
  if (sha(bytes) !== expected) fail('NATIVE_SAVE_BUILD_STALE', 'The input GIL changed after inspection.', {reason: 'Input SHA-256 mismatch.'});
  return bytes;
}

function parseSignalLibrary(payload) {
  const parts = fields(one(payload, 10)).filter(entry => entry.id !== 1);
  const registries = parts.filter(entry => entry.id === 5);
  checked(registries.length <= 1, 'Expected at most one signal registry in f10.f5.');
  const registeredSignals = new Map();
  if (registries.length === 1) {
    checked(registries[0].wire === 2, 'Expected a message signal registry in f10.f5.');
    for (const entry of messages(registries[0].data, 3)) {
      const name = readText(entry, 3);
      checked(name.length > 0 && !registeredSignals.has(name), 'Invalid or duplicate registered signal name in f10.f5.');
      const sendHead = one(entry, 1), listenHead = one(entry, 2);
      const send = int(sendHead, 5), monitor = int(listenHead, 5);
      checked(int(sendHead, 1) === 10001 && int(sendHead, 2) === 20000 && int(sendHead, 3) === 22001 &&
        send > 0 && send <= 0xffffffff, 'Invalid signal send head in f10.f5.');
      checked(int(listenHead, 1) === 10001 && int(listenHead, 2) === 20000 && int(listenHead, 3) === 22001 &&
        monitor > 0 && monitor <= 0xffffffff, 'Invalid signal monitor head in f10.f5.');
      let sendServer;
      const clientHeads = messages(entry, 7);
      if (clientHeads.length) {
        checked(clientHeads.length === 1, 'Expected at most one client signal head in f10.f5.');
        const clientHead = clientHeads[0];
        sendServer = int(clientHead, 5);
        checked(int(clientHead, 1) === 10001 && int(clientHead, 2) === 20002 && int(clientHead, 3) === 22001 &&
          sendServer > 0 && sendServer <= 0xffffffff, 'Invalid signal client head in f10.f5.');
      }
      registeredSignals.set(name, {send, monitor, ...(sendServer !== undefined ? {sendServer} : {})});
    }
  }
  const seenDefIds = new Set();
  const signalDefsByNodeId = new Map();
  const nonSignalParts = [];
  for (const entry of parts) {
    if (entry.id === 5) continue;
    if (entry.id !== 2) {
      nonSignalParts.push(entry.raw);
      continue;
    }
    checked(entry.wire === 2, 'Expected a message composite definition in f10.f2.');
    const def = one(entry.data, 1);
    const head = one(one(def, 4), 1);
    const nodeId = int(head, 5);
    checked(nodeId > 0 && nodeId <= 0xffffffff && !seenDefIds.has(nodeId),
      'Duplicate or invalid composite definition ID in f10.f2.');
    seenDefIds.add(nodeId);
    const linksList = fields(def).filter(part => part.id === 107 && part.wire === 2);
    let signalMeta = null;
    if (linksList.length === 1) {
      const links = linksList[0].data;
      const linkCode = optionalInt(links, 1);
      const linkTags = fields(links).filter(part => part.wire === 2).map(part => part.id);
      if (linkTags.length === 1) {
        const tag = linkTags[0], headClass = optionalInt(head, 1), headType = optionalInt(head, 2), headKind = optionalInt(head, 3);
        if (headClass === 10001 && headKind === 22001) {
          if (linkCode === 1001 && tag === 101 && (headType === 20000 || headType === 20002)) {
            signalMeta = {name: readText(one(links, 101), 1), role: headType === 20000 ? 'send' : 'sendServer'};
          } else if (linkCode === 1002 && tag === 102 && headType === 20000) {
            signalMeta = {name: readText(one(links, 102), 1), role: 'monitor'};
          } else if (linkCode === 1006 && tag === 108 && headType === 20000) {
            const linkBody = one(links, 108);
            signalMeta = {
              name: readText(linkBody, 1),
              role: 'clientScript',
              sendRef: int(one(linkBody, 2), 5),
              monitorRef: int(one(linkBody, 4), 5),
            };
          }
        }
      }
    }
    if (signalMeta) {
      const reg = registeredSignals.get(signalMeta.name);
      checked(reg !== undefined, `Signal definition "${signalMeta.name}" is not registered in f10.f5.`);
      if (signalMeta.role === 'send') checked(reg.send === nodeId, 'Signal send definition ID disagrees with f10.f5.');
      else if (signalMeta.role === 'monitor') checked(reg.monitor === nodeId, 'Signal monitor definition ID disagrees with f10.f5.');
      else if (signalMeta.role === 'sendServer') {
        checked(reg.sendServer === undefined || reg.sendServer === nodeId, 'Signal client definition ID disagrees with f10.f5.');
      } else if (signalMeta.role === 'clientScript') {
        checked(signalMeta.sendRef === reg.send && signalMeta.monitorRef === reg.monitor,
          'Client-script signal definition links disagree with f10.f5.');
      }
      signalDefsByNodeId.set(nodeId, {name: signalMeta.name, role: signalMeta.role});
    } else {
      nonSignalParts.push(entry.raw);
    }
  }
  return {registeredSignals, signalDefsByNodeId, nonSignalParts};
}

function targetContext(args, targetBytes, witnessBytes) {
  const target = readLevel(targetBytes), witness = readLevel(witnessBytes);
  const crossLevel = args.witnessLevelIdentity !== undefined;
  const {levelIdentity, witnessLevelIdentity = levelIdentity} = args;
  checked(!crossLevel || witnessLevelIdentity !== levelIdentity, 'The cross-level witness identity must differ from the target.');
  same([target.levelIdentity, witness.levelIdentity], [levelIdentity, witnessLevelIdentity], 'Declared level identity does not match the inputs.');
  const targetSlot = graphSlot(target.payload, args.graphId), witnessSlot = graphSlot(witness.payload, args.witnessGraphId);
  checked(fields(targetSlot.bytes).every(entry => entry.id === 1 || entry.id === 2), 'The player graph slot is not empty.');
  const targetOwner = playerTemplateOf(target.payload, args.graphId);
  same(playerTemplateOf(witness.payload, args.witnessGraphId), targetOwner, 'Player template identity differs.');
  const targetSignals = parseSignalLibrary(target.payload), witnessSignals = parseSignalLibrary(witness.payload);
  same(targetSignals.nonSignalParts, witnessSignals.nonSignalParts, 'Native graph library definitions differ.');
  for (const [name, reg] of witnessSignals.registeredSignals) {
    same(targetSignals.registeredSignals.get(name), reg, 'Witness signal registry differs from target.');
  }
  for (const [nodeId, def] of witnessSignals.signalDefsByNodeId) {
    same(targetSignals.signalDefsByNodeId.get(nodeId), def, 'Witness signal definitions differ from target.');
  }
  if (crossLevel) verifyCrossLevelContext(target.payload, witness.payload, args.binding);
  else same(one(target.payload, 31), one(witness.payload, 31), 'Native save domain differs.');
  return {targetSlot, witnessSlot, target, witness, targetOwner, crossLevel, targetSignals};
}

function nativeBinding(args, context, targetBytes, witnessBytes) {
  const {binding} = args;
  const a = inspectSaveConfigBytes(args.mapPath, targetBytes), b = inspectSaveConfigBytes(args.witnessMapPath, witnessBytes);
  checked(!a.issues.length && !b.issues.length && a.templates.length === 1 && b.templates.length === 1,
    'Both files must expose a single unambiguous template.');
  if (context.crossLevel) {
    same(crossLevelTemplates(a.templates), crossLevelTemplates(b.templates), 'Template registration or slot binding differs.');
    verifyCrossLevelRoles(a.structures);
  } else same(a.templates, b.templates, 'Template registration or slot binding differs.');
  same(a.structures, b.structures, 'Native structure registration differs.');
  const anchor = verifyNativeContext({bytes: targetBytes, ...context.target}, context.witnessSlot.bytes,
    args.mapPath, args.graphId, {allowLegacySlotAlias: true});
  same([anchor.templateId, anchor.structId], [binding.templateId, binding.structId], 'Binding does not match the enabled registered slot.');
  const structure = a.structures.find(item => item.structId === binding.structId);
  checked(structure.fields.length === 1 && structure.fields[0].name === binding.member &&
    [3, 8].includes(structure.fields[0].typeId), 'Expected one integer or integer-list member with the declared name.');
  const memberTypeId = structure.fields[0].typeId;
  const outerLength = a.templates[0].entries[0].outerLength;
  const slotKey = a.templates[0].slotKey ?? nativeSaveSlotKey;
  const roles = structure.nodeReferencesByGraphType[20000];
  return {anchor, structure, roles, library: one(context.target.payload, 10), memberTypeId, outerLength, slotKey};
}

function pins(node) {
  const found = new Map();
  for (const pin of messages(node, 4)) {
    const index = one(pin, 1), key = `${int(index, 1)}:${optionalInt(index, 2)}`;
    checked(!found.has(key), `Repeated pin ${key}.`);
    found.set(key, pin);
  }
  return found;
}

function nodes(graph) {
  const found = new Map();
  for (const node of messages(graph, 3)) {
    const index = nodeIndex(node);
    checked(index > 0 && index <= 0x7fffffff && !found.has(index), 'Invalid or repeated graph node index.');
    found.set(index, node);
  }
  return found;
}

function matchHeader(bytes, expectedFamily, kind) {
  same([int(bytes, 1), int(bytes, 2), int(bytes, 3), int(bytes, 5)], [10001, 20000, kind, expectedFamily], 'Unexpected native node header.');
}

function typedPin(pin, type, index, structId) {
  const outer = one(pin, 3), concrete = one(outer, 110), value = one(concrete, 2);
  const itemType = one(value, 4), server = one(itemType, 100);
  same([int(pin, 4), int(outer, 1), int(concrete, 1), int(value, 1), int(itemType, 1),
    int(server, 1), int(server, 2), int(one(server, 100), 1)],
  [type, 10000, index, type === 25 ? 10001 : 10002, 1, type, 1, structId], 'Unexpected native composite pin typing.');
  checked(one(concrete, 5).length > 0, 'Missing concrete container descriptor.');
  checked(one(value, type === 25 ? 108 : 109).length === 0, 'Expected an empty native container placeholder.');
}

function affiliationSchema(bytes, nodeFamily, structId) {
  const expected = new Map([
    [50, [[3, 0, 1], [3, 1, 6], [3, 2, 4], [4, 0, 26]]],
    [142, [[3, 0, 26], [4, 0, 3]]],
    [128, [[3, 0, 26], [3, 1, 3], [4, 0, 25]]],
    [169, [[3, 0, 3], ...Array.from({length: 100}, (_, i) => [3, i + 1, 25]), [4, 0, 26]]],
    [22, [[3, 0, 1], [3, 1, 6], [3, 2, 26], [3, 3, 4], [3, 4, 4]]],
  ]).get(nodeFamily);
  const actual = [102, 103].flatMap((tag, i) => messages(bytes, tag).map(pin => {
    const index = one(pin, 3), info = one(pin, 4), kind = int(index, 1), type = int(info, 3);
    checked(kind === i + 3 && type === int(info, 4), 'Witness affiliation pin direction or type differs.');
    if (type === 25 || type === 26) {
      const struct = type === 25 ? info : one(one(info, 102), 1);
      checked(int(one(struct, 104), 2) === structId, 'Witness affiliation embeds a different structure ID.');
    }
    return [kind, optionalInt(index, 2), type];
  }));
  same(actual, expected, 'Witness affiliation pin schema differs.');
}

function witnessProfile(graph, binding, member) {
  const {structure, roles, library, memberTypeId, slotKey} = binding, structId = structure.structId;
  const roleIds = [roles.assemble[0], roles.split[0]];
  const profiles = new Map([[50, [175, 23]], [142, [10, 79]], [128, [10, 73]], [169, [10, 47]], [22, [175, 27]]]);
  const known = new Map();
  for (const node of nodes(graph).values()) {
    const nodeFamily = family(node);
    if ((!profiles.has(nodeFamily) || !messages(node, 10).length) && !roleIds.includes(nodeFamily)) continue;
    checked(!known.has(nodeFamily), `Ambiguous witness node family ${nodeFamily}.`);
    known.set(nodeFamily, node);
  }
  const affiliations = new Map();
  for (const entry of messages(graph, 7)) {
    const info = one(entry, 1), header = one(info, 1), nodeFamily = int(header, 5);
    checked(profiles.has(nodeFamily) && !affiliations.has(nodeFamily), 'Unexpected or duplicate witness affiliation.');
    const [subtype, graphType] = profiles.get(nodeFamily);
    const node = known.get(nodeFamily);
    matchHeader(header, nodeFamily, 22000);
    same([int(info, 2), int(info, 3), int(one(info, 100), 1), int(one(entry, 2), 1)],
      [subtype, 1, structId, graphType], 'Witness affiliation identity differs.');
    affiliationSchema(one(entry, 3), nodeFamily, structId);
    checked(node && one(node, 2).equals(header) && one(node, 10).equals(info) && !messages(node, 3).length,
      'Witness native node and affiliation disagree.');
    affiliations.set(nodeFamily, entry);
  }
  checked(affiliations.size === profiles.size, 'Incomplete native save graph witness.');
  for (const [nodeFamily, pin, type, index] of [[50, '4:0', 26, 22], [142, '3:0', 26, 10], [128, '3:0', 26, 10],
    [128, '4:0', 25, 10], [169, '3:1', 25, 10], [169, '4:0', 26, 10], [22, '3:2', 26, 22]]) {
    typedPin(pins(known.get(nodeFamily)).get(pin), type, index, structId);
  }
  const acceptedAliases = new Set([slotKey, structure.name]);
  for (const nodeFamily of [50, 22]) {
    const namePin = pins(known.get(nodeFamily)).get('3:1');
    checked(acceptedAliases.has(readText(one(one(namePin, 3), 105), 1)),
      'Witness variable alias differs from the confirmed slot key or legacy bound structure name.');
    checked(!messages(namePin, 5).length && int(namePin, 4) === 6, 'Witness variable alias must be a fixed string.');
  }
  same(int(pins(known.get(128)).get('3:1'), 4), 3, 'Witness index has the wrong scalar type.');
  same(optionalInt(one(one(pins(known.get(128)).get('3:1'), 3), 102), 1), 0, 'Witness index is not zero.');
  const listPins = pins(known.get(169));
  const listCountPin = listPins.get('3:0');
  if (listCountPin !== undefined) {
    checked(int(listCountPin, 4) === 3 && !messages(listCountPin, 5).length,
      'Witness list count pin must be an unconnected integer literal.');
    const countValue = one(listCountPin, 3);
    same(int(countValue, 1), 2, 'Witness list count pin must be a signed integer scalar.');
    same(optionalInt(one(countValue, 102), 1), 1, 'Witness list count pin must match the single populated row.');
  }
  const listInputs = [...listPins].filter(([pin]) => pin.startsWith('3:') && pin !== '3:0');
  checked(listInputs.length === 100 && listInputs.every(([key], index) => key === `3:${index + 1}`), 'Unexpected list assembly input slots.');
  for (const [, pin] of listInputs) typedPin(pin, 25, 10, structId);
  same(listInputs.filter(([, pin]) => messages(pin, 5).length).map(([pin]) => pin), ['3:1'], 'Witness list has multiple populated rows.');
  same([...pins(known.get(22)).keys()].filter(key => key.startsWith('3:')).sort(), ['3:0', '3:1', '3:2'],
    'Unexpected native Set input pins.');
  const expectedClass = memberTypeId === 8 ? 10002 : 2;
  const expectedValueTag = memberTypeId === 8 ? 109 : 102;
  for (const [nodeFamily, direction, kind] of [[roleIds[0], 102, 3], [roleIds[1], 103, 4]]) {
    const node = known.get(nodeFamily);
    matchHeader(one(node, 2), nodeFamily, 22001);
    matchHeader(one(node, 3), nodeFamily, 22001);
    const definitions = messages(library, 2).flatMap(record => messages(record, 1)).filter(definition =>
      messages(definition, 4).flatMap(head => messages(head, 1)).some(head =>
        optionalInt(head, 2) === 20000 && optionalInt(head, 5) === nodeFamily));
    checked(definitions.length === 1, 'Expected exactly one server structure definition.');
    const scalar = one(definitions[0], direction), index = one(scalar, 3), type = one(scalar, 4);
    same([readText(scalar, 1), int(index, 1), optionalInt(index, 2), int(type, 1), int(type, 3), int(type, 4)],
      [member, kind, 0, expectedClass, memberTypeId, memberTypeId], 'Structure member has an unverified pin declaration.');
  }
  const assemblyValue = pins(known.get(roleIds[0])).get('3:0'), scalar = one(assemblyValue, 3);
  same([int(assemblyValue, 4), int(scalar, 1), messages(scalar, expectedValueTag).length],
    [memberTypeId, expectedClass, 1], 'Assembly witness needs a matching member input.');
  same(int(pins(known.get(roleIds[1])).get('3:0'), 4), 25, 'Split witness needs a structure input.');
  return {known, affiliations: [...affiliations.values()], roleIds};
}

function verifyCrossLevelWiring(graph, {known, roleIds}) {
  const [assemble, split] = roleIds;
  const expected = [
    [50, {'3:0': 71}], [142, {'3:0': 50}], [128, {'3:0': 50}],
    [assemble, {}], [split, {'3:0': 128}], [169, {'3:1': assemble}],
    [22, {'3:0': 71, '3:2': 169}],
  ];
  const witnessNodes = nodes(graph), playerSources = new Set();
  for (const [nodeFamily, links] of expected) {
    const connected = [...pins(known.get(nodeFamily))].filter(([, pin]) => messages(pin, 5).length);
    same(connected.map(([key]) => key).sort(), Object.keys(links).sort(),
      `Unexpected connected pins on witness node family ${nodeFamily}.`);
    for (const [key, pin] of connected) {
      const link = one(pin, 5), target = int(link, 1), source = witnessNodes.get(target);
      const sourceFamily = links[key];
      checked(source && family(source) === sourceFamily &&
        (sourceFamily === 71 || target === nodeIndex(known.get(sourceFamily))), 'Witness edge does not match its expected source node.');
      if (sourceFamily === 71) playerSources.add(target);
      same(fields(link).map(({id, wire}) => [id, wire]), [[1, 0], [2, 2], [3, 2]],
        'Witness edge contains unrecognized fields.');
      const output = one(link, 2);
      checked(output.equals(one(link, 3)) && int(output, 1) === 4 && optionalInt(output, 2) === 0 &&
        fields(output).every(({id, wire}) => [1, 2].includes(id) && wire === 0), 'Witness edge uses an unrecognized output pin.');
    }
  }
  checked(playerSources.size === 1, 'Witness Get and Set must use the same observed player output.');
}

const dependency = arg => arg?.type === 'conn' ? arg.value.node_id : null;
const isListLiteralArg = arg => typeof arg?.type === 'string' && arg.type.endsWith('_list') && Array.isArray(arg.value);
const isIntIntListDictArg = arg => arg?.type === 'conn' && arg.value.type === 'dict' &&
  arg.value.dict?.k === 'int' && arg.value.dict?.v === 'int_list';

function readGiaInt32Literal(pin) {
  checked(pin && int(pin, 4) === 3 && !messages(pin, 5).length, 'Expected an unconnected integer literal pin.');
  const outer = one(pin, 3);
  const scalar = fields(outer).some(entry => entry.id === 110) ? one(one(outer, 110), 2) : outer;
  checked(int(scalar, 1) === 2, 'Expected a signed integer scalar pin.');
  const box = one(scalar, 102);
  const raw = fields(box).find(entry => entry.id === 1 && entry.wire === 0)?.value ?? 0n;
  return Number(BigInt.asIntN(32, raw));
}

function readGiaStringLiteral(pin) {
  checked(pin && int(pin, 4) === 6 && !messages(pin, 5).length, 'Expected an unconnected string literal pin.');
  let value = one(pin, 3);
  while (fields(value).some(entry => entry.id === 110)) value = one(one(value, 110), 2);
  return readText(one(value, 105), 1);
}

function stockEdges(raw, irNode, stock, synthLists) {
  const flow = [], data = [];
  for (const [key, pin] of pins(raw)) {
    const [kind, index] = key.split(':').map(Number);
    for (const link of messages(pin, 5)) {
      const target = int(link, 1), end = one(link, 2);
      checked(stock.has(target) && end.equals(one(link, 3)), 'Stock graph contains an ambiguous or dangling edge.');
      if (kind === 2 && int(end, 1) === 1) flow.push([target, index, optionalInt(end, 2)]);
      else if (kind === 3 && int(end, 1) === 4) data.push([target, optionalInt(end, 2)]);
      else throw new Error('Unsupported stock pin edge.');
    }
  }
  const expectedFlow = (irNode.next ?? []).map(edge => typeof edge === 'number' ? [edge, 0, 0] :
    [edge.node_id, edge.source_index ?? 0, edge.target_index ?? 0]);
  const expectedData = (irNode.args ?? []).filter(arg => arg.type === 'conn').map(arg => [dependency(arg), arg.value.index]);
  const listLiteralCount = (irNode.args ?? []).filter(isListLiteralArg).length;
  const synthData = data.filter(([target, outIdx]) => synthLists.has(target) && outIdx === 0);
  const regularData = data.filter(([target, outIdx]) => !(synthLists.has(target) && outIdx === 0));
  checked(synthData.length <= listLiteralCount, 'Stock GIA data edges reference unexpected synthesized list nodes.');
  for (const [target] of synthData) synthLists.set(target, (synthLists.get(target) ?? 0) + 1);
  same(flow.sort(), expectedFlow.sort(), 'Stock GIA execution edges differ from compiled IR.');
  same(regularData.sort(), expectedData.sort(), 'Stock GIA data edges differ from compiled IR.');
}

function stockProgram(gia, irBytes, slot, graphId, {memberTypeId, outerLength}, targetSignals) {
  const root = container(gia);
  checked(gia.readUInt32BE(12) === 3 && !messages(root, 2).length, 'Expected a standalone compiled graph GIA.');
  const graph = [1, 13, 1, 1].reduce((body, tag) => one(body, tag), root);
  checked(fields(graph).every(entry => [1, 2, 3, 5, 6].includes(entry.id)), 'Stock graph has unsupported graph metadata.');
  same(one(graph, 1), slot.header, 'Compiled graph header differs from its target.');
  same(one(graph, 2), slot.name, 'Compiled graph name differs from its target.');
  const documents = JSON.parse(utf8.decode(irBytes));
  checked(Array.isArray(documents) && documents.length === 1, 'Expected one compiled IR document.');
  const [ir] = documents, stock = nodes(graph);
  checked(ir.ir_version === 1 && ir.ir_type === 'node_graph' && ir.graph.type === 'server' && ir.graph.sub_type === 'entity' &&
    ir.graph.mode === 'beyond' && ir.graph.id === graphId && ir.graph.name === utf8.decode(slot.name), 'Compiled IR identity differs.');
  checked(stock.size <= 2998, 'Compiled node count exceeds the supported limit.');
  const byId = new Map(ir.nodes.map(node => [node.id, node]));
  checked(byId.size === ir.nodes.length && stock.size >= byId.size, 'Compiled node counts disagree or contain repeated IR node IDs.');
  const synthLists = new Map();
  for (const [index, raw] of stock) {
    if (byId.has(index)) continue;
    const nodeFamily = family(raw);
    checked(nodeFamily === 169 && int(one(raw, 2), 3) === 22000 && !messages(raw, 10).length,
      'Stock graph contains an unexpected non-IR node.');
    const concrete = int(one(raw, 3), 5);
    checked(concrete > 0 && concrete < 200000, 'Stock graph includes an unresolved concrete node ID.');
    matchHeader(one(raw, 2), nodeFamily, 22000);
    matchHeader(one(raw, 3), concrete, 22000);
    checked([...pins(raw).values()].every(pin => messages(pin, 5).length === 0),
      'Synthesized list-literal node must not carry incoming or outgoing pin edges.');
    synthLists.set(index, 0);
  }
  for (const [index, irNode] of byId) {
    const raw = stock.get(index);
    checked(raw !== undefined, 'Compiled IR node is missing from the GIA graph.');
    checked(typeof irNode.type === 'string' && !/structure|composite/i.test(irNode.type),
      'Stock code includes unsupported node metadata.');
    const nodeFamily = family(raw);
    const isSignal = irNode.type === 'send_signal' || irNode.type === 'monitor_signal';
    if (isSignal) {
      checked(!messages(raw, 10).length, 'Signal node must not carry native struct affiliation metadata.');
      const genericHead = one(raw, 2), concreteHead = one(raw, 3);
      const concrete = int(concreteHead, 5);
      checked(nodeFamily !== 300000 && nodeFamily !== 300001 && concrete !== 300000 && concrete !== 300001 &&
        nodeFamily === concrete, 'Signal node retains an unpatched or mismatched placeholder ID.');
      matchHeader(genericHead, nodeFamily, 22001);
      matchHeader(concreteHead, concrete, 22001);
      const def = targetSignals.signalDefsByNodeId.get(nodeFamily);
      checked(def !== undefined && targetSignals.registeredSignals.has(def.name),
        'Signal node references an unknown or unregistered signal definition ID.');
      if (irNode.type === 'monitor_signal') {
        checked(def.role === 'monitor', 'monitor_signal node does not reference a monitor signal definition.');
      } else {
        checked(def.role === 'send' || def.role === 'clientScript',
          'send_signal node does not reference a send or clientScript signal definition.');
      }
      const namePins = [...pins(raw)].filter(([key]) => key.startsWith('5:')).map(([, pin]) => pin);
      checked(namePins.length === 1, 'Signal node must carry one signal-name pin.');
      const pinName = readGiaStringLiteral(namePins[0]);
      checked(pinName === def.name, 'Signal node name pin disagrees with its registered signal definition.');
      const expectedIrName = def.role === 'clientScript' ? `client:${def.name}` : def.name;
      checked(irNode.args?.[0]?.type === 'str' && irNode.args[0].value === expectedIrName,
        'Compiled IR signal name disagrees with the patched GIA signal definition.');
    } else {
      checked(!/signal/i.test(irNode.type) &&
        nodeFamily > 0 && nodeFamily < 200000 && int(one(raw, 2), 3) === 22000 && !messages(raw, 10).length,
      'Stock code includes unsupported node metadata.');
      const concrete = int(one(raw, 3), 5);
      checked(concrete > 0 && concrete < 200000, 'Stock graph includes an unresolved concrete node ID.');
      matchHeader(one(raw, 2), nodeFamily, 22000);
      matchHeader(one(raw, 3), concrete, 22000);
    }
    stockEdges(raw, irNode, stock, synthLists);
  }
  checked([...synthLists.values()].every(count => count > 0), 'Stock graph contains an unreferenced synthesized list node.');
  const consumers = source => ir.nodes.filter(node => node.args?.some(arg => dependency(arg) === source));
  const markedGets = ir.nodes.filter(node => node.type === 'get_custom_variable' &&
    node.args?.[1]?.type === 'str' && node.args[1].value === nativeSaveBuildMarkers.read);
  const markedSets = ir.nodes.filter(node => node.type === 'set_custom_variable' &&
    node.args?.[1]?.type === 'str' && node.args[1].value === nativeSaveBuildMarkers.write);
  checked(markedGets.every(node => family(stock.get(node.id)) === 50) &&
    markedSets.every(node => family(stock.get(node.id)) === 22), 'Marked Get/Set nodes have unexpected GIA families.');

  if (memberTypeId === 3) {
    checked(markedGets.length === 1 && markedSets.length === 1, 'Expected one marked Get and one marked Set.');
    const [get] = markedGets, [set] = markedSets;
    const list = byId.get(dependency(set.args[2]));
    checked(list?.type === 'assembly_list' && family(stock.get(list.id)) === 169 && list.args.length === 1, 'Expected one integer row expression.');
    same(set.args[3], {type: 'bool', value: false}, 'Trigger-event Set is unsupported.');
    const token = list.args[0];
    checked(token.type === 'int' || (token.type === 'conn' && token.value.type === 'int'), 'The write expression must produce a signed integer.');
    checked(consumers(list.id).length === 1 && consumers(list.id)[0] === set, 'The write placeholder has an unrelated consumer.');
    const readers = consumers(get.id);
    same(readers.map(reader => reader.type).sort(), ['get_corresponding_value_from_list', 'get_list_length'], 'Unexpected native list consumers.');
    const length = readers.find(reader => reader.type === 'get_list_length'), at = readers.find(reader => reader.type === 'get_corresponding_value_from_list');
    checked(family(stock.get(length.id)) === 142 && family(stock.get(at.id)) === 128 &&
      [length, at].every(node => dependency(node.args[0]) === get.id && node.args[0].value.type === 'int_list'), 'Expected typed length and index nodes.');
    same(at.args[1], {type: 'int', value: 0}, 'Only index zero is supported.');
    return {
      mode: 'int', graph, stock, ir, gets: [get],
      lengths: [{node: length, getId: get.id, argType: 'int_list'}],
      ats: [{node: at, getId: get.id, rowIndex: 0, argType: 'int_list'}],
      writes: [{kind: 'single-int', set, list, token}],
    };
  }

  checked(markedGets.length >= 1 && markedSets.length >= 1, 'Expected at least one marked Get and one marked Set for int_list save.');
  const lengths = [], ats = [];
  for (const get of markedGets) {
    const readers = consumers(get.id);
    checked(readers.length > 0, 'Marked native save read has no consumers.');
    for (const reader of readers) {
      if (reader.type === 'query_dictionary_s_length') {
        checked(family(stock.get(reader.id)) === 1648 && isIntIntListDictArg(reader.args?.[0]) &&
          dependency(reader.args[0]) === get.id && reader.args[0].value.index === 0,
        'Expected typed query_dictionary_s_length consumer on native int_list read.');
        lengths.push({node: reader, getId: get.id, argType: 'dict'});
      } else if (reader.type === 'query_dictionary_value_by_key') {
        checked(family(stock.get(reader.id)) === 1158 && isIntIntListDictArg(reader.args?.[0]) &&
          dependency(reader.args[0]) === get.id && reader.args[0].value.index === 0,
        'Expected typed query_dictionary_value_by_key consumer on native int_list read.');
        const keyArg = reader.args?.[1];
        checked(keyArg?.type === 'int' && Number.isInteger(keyArg.value) && keyArg.value >= 0 && keyArg.value < outerLength,
          `Native int_list read row index must be a literal integer in 0..${outerLength - 1}.`);
        const giaRowIndex = readGiaInt32Literal(pins(stock.get(reader.id)).get('3:1'));
        same(giaRowIndex, keyArg.value, 'Compiled row index literal differs from IR.');
        ats.push({node: reader, getId: get.id, rowIndex: keyArg.value, argType: 'dict'});
      } else {
        throw new Error(`Unexpected native int_list read consumer: ${reader.type}.`);
      }
    }
  }

  const mutatedLocals = new Set(ir.nodes.filter(node => node.type === 'set_local_variable' && node.args?.[0]?.type === 'conn')
    .map(node => dependency(node.args[0])));
  const isEmptyListWriteArg = (arg, set) => {
    if (arg?.type === 'int_list' && Array.isArray(arg.value) && arg.value.length === 0) return true;
    if (arg?.type !== 'conn' || arg.value.type !== 'int_list') return false;
    const src = byId.get(dependency(arg));
    if (!src) return false;
    const srcConsumers = consumers(src.id);
    if (srcConsumers.length !== 1 || srcConsumers[0] !== set) return false;
    if (src.type === 'get_local_variable' && arg.value.index === 1 && !mutatedLocals.has(src.id) &&
        src.args?.length === 1 && src.args[0]?.type === 'int_list' && Array.isArray(src.args[0].value) && src.args[0].value.length === 0) {
      return true;
    }
    return src.type === 'assembly_list' && arg.value.index === 0 && (src.args?.length ?? 0) === 0;
  };

  const writes = [];
  for (const set of markedSets) {
    same(set.args?.[3], {type: 'bool', value: false}, 'Trigger-event Set is unsupported.');
    const valueArg = set.args?.[2];
    if (isEmptyListWriteArg(valueArg, set)) {
      writes.push({kind: 'clear', set});
      continue;
    }
    checked(isIntIntListDictArg(valueArg) && valueArg.value.index === 0,
      'Native int_list write expects a dict<int, int_list> assembly_dictionary or an empty int_list clear.');
    const dict = byId.get(dependency(valueArg));
    checked(dict?.type === 'assembly_dictionary' && family(stock.get(dict.id)) === 1788,
      'Native int_list write value must come from assembly_dictionary.');
    checked(consumers(dict.id).length === 1 && consumers(dict.id)[0] === set,
      'The write dictionary placeholder has an unrelated consumer.');
    const args = dict.args ?? [];
    checked(args.length >= 2 && args.length % 2 === 0, 'Write dictionary must provide key/value pairs.');
    const writeCount = args.length / 2;
    checked(writeCount >= 1 && writeCount <= outerLength && writeCount <= 100,
      `Write row count ${writeCount} exceeds allowed outerLength ${outerLength}.`);
    const dictPins = pins(stock.get(dict.id));
    const rowsByKey = new Map();
    for (let i = 0; i < writeCount; i++) {
      const keyArg = args[2 * i], valArg = args[2 * i + 1];
      checked(keyArg?.type === 'int' && Number.isInteger(keyArg.value) && keyArg.value >= 0 && keyArg.value < writeCount &&
        !rowsByKey.has(keyArg.value), 'Write dictionary keys must be contiguous integers 0..N-1.');
      const giaKey = readGiaInt32Literal(dictPins.get(`3:${2 * i + 1}`));
      same(giaKey, keyArg.value, 'Compiled write dictionary key differs from IR.');
      checked(valArg?.type === 'conn' && valArg.value.type === 'int_list' && stock.has(dependency(valArg)),
        'Each write dictionary value must be an int_list expression.');
      rowsByKey.set(keyArg.value, {key: keyArg.value, valArg, valPinKey: `3:${2 * i + 2}`});
    }
    const rows = Array.from({length: writeCount}, (_, i) => rowsByKey.get(i));
    writes.push({kind: 'rows', set, dict, rows});
  }

  return {mode: 'int_list', graph, stock, ir, gets: markedGets, lengths, ats, writes};
}

function verifyIndexGuard({ir, stock, lengths, ats}) {
  const byId = new Map(ir.nodes.map(node => [node.id, node]));
  const lengthsByGet = new Map();
  for (const entry of lengths) {
    const set = lengthsByGet.get(entry.getId) ?? new Set();
    set.add(entry.node.id);
    lengthsByGet.set(entry.getId, set);
  }
  for (const {node: at, getId, rowIndex} of ats) {
    const lengthIds = lengthsByGet.get(getId) ?? new Set();
    const validBranchIds = new Set();
    for (const cond of ir.nodes) {
      let minThreshold, expectedFamily;
      if (cond.type === 'greater_than') { minThreshold = rowIndex; expectedFamily = 232; }
      else if (cond.type === 'greater_than_or_equal_to') { minThreshold = rowIndex + 1; expectedFamily = 233; }
      else continue;
      const lenId = dependency(cond.args?.[0]);
      if (!lengthIds.has(lenId)) continue;
      if (cond.args?.[1]?.type !== 'int' || !Number.isInteger(cond.args[1].value) || cond.args[1].value < minThreshold) continue;
      const comparison = stock.get(cond.id);
      if (family(comparison) !== expectedFamily) continue;
      const giaThreshold = readGiaInt32Literal(pins(comparison).get('3:1'));
      if (giaThreshold !== cond.args[1].value || giaThreshold < minThreshold) continue;
      if (int(one(pins(comparison).get('3:0'), 5), 1) !== lenId) continue;
      for (const branchNode of ir.nodes) {
        if (branchNode.type !== 'double_branch' || dependency(branchNode.args?.[0]) !== cond.id) continue;
        const branch = stock.get(branchNode.id);
        if (family(branch) === 2 && int(one(pins(branch).get('3:0'), 5), 1) === cond.id) {
          validBranchIds.add(branchNode.id);
        }
      }
    }
    checked(validBranchIds.size >= 1, `Expected a row-count guard branch for row index ${rowIndex}.`);
    const dependent = new Set([at.id]);
    for (let size = 0; size !== dependent.size;) {
      size = dependent.size;
      for (const node of ir.nodes) if (node.args?.some(arg => dependent.has(dependency(arg)))) dependent.add(node.id);
    }
    const reachesConsumer = skipTrue => {
      const pending = ir.nodes.filter(node => node.type.startsWith('when_') || node.type === 'monitor_signal').map(node => node.id), visited = new Set();
      while (pending.length) {
        const current = pending.pop();
        if (visited.has(current)) continue;
        visited.add(current);
        if (dependent.has(current)) return true;
        for (const edge of byId.get(current).next ?? []) {
          const target = typeof edge === 'number' ? edge : edge.node_id;
          checked(byId.has(target), 'Dangling IR flow edge.');
          if (!(skipTrue && validBranchIds.has(current) && (edge.source_index ?? 0) === 0)) pending.push(target);
        }
      }
      return false;
    };
    checked(reachesConsumer(false) && !reachesConsumer(true), `A consumer of row ${rowIndex} bypasses its bounds guard.`);
  }
}

function instantiate(node, index, editPin) {
  const stock = fields(replace(node, 1, 0, index)).filter(entry => entry.id !== 5 && entry.id !== 6);
  const float = (tag, value) => { const b = Buffer.alloc(4); b.writeFloatLE(value); return field(tag, 5, b); };
  return Buffer.concat([...stock.map(entry => {
    if (entry.id !== 4) return entry.raw;
    const pin = one(entry.data, 1), key = `${int(pin, 1)}:${optionalInt(pin, 2)}`;
    return field(4, 2, editPin(key, entry.data));
  }),
    float(5, (index - 1) % 8 * 400), float(6, Math.floor((index - 1) / 8) * 200)]);
}

function rebindSlotPin(pin, slotKey) {
  const value = one(pin, 3), textBox = one(value, 105);
  return replace(pin, 3, 2, replace(value, 105, 2, replace(textBox, 1, 2, Buffer.from(slotKey, 'utf8'))));
}

function setPinInt32(pin, numberValue) {
  checked(Number.isInteger(numberValue) && numberValue >= -2147483648 && numberValue <= 2147483647, 'Invalid signed integer literal.');
  const value = one(pin, 3), integer = numberValue ? field(1, 0, BigInt.asUintN(64, BigInt(numberValue))) : empty;
  return replace(pin, 3, 2, replace(value, 102, 2, integer));
}

function makeAssemblyListCountPin(count) {
  checked(Number.isInteger(count) && count >= 0 && count <= 100, 'Invalid assembly_list element count.');
  const pinIdx = field(1, 0, 3);
  const integer = count ? field(1, 0, BigInt.asUintN(64, BigInt(count))) : empty;
  const value = Buffer.concat([
    field(1, 0, 2),
    field(2, 0, 1),
    field(4, 2, field(1, 0, 1)),
    field(102, 2, integer),
  ]);
  return Buffer.concat([
    field(1, 2, pinIdx),
    field(2, 2, pinIdx),
    field(3, 2, value),
    field(4, 0, 3),
  ]);
}

function insertPinBefore(node, targetKey, newPin) {
  const pinField = field(4, 2, newPin);
  const parts = [];
  let inserted = false;
  for (const entry of fields(node)) {
    if (!inserted && entry.id === 4) {
      const idx = one(entry.data, 1);
      if (`${int(idx, 1)}:${optionalInt(idx, 2)}` === targetKey) {
        parts.push(pinField);
        inserted = true;
      }
    }
    parts.push(entry.raw);
  }
  checked(inserted, `Missing target pin ${targetKey} for insertion.`);
  return Buffer.concat(parts);
}

function setPinLink(pin, link) {
  return Buffer.concat([...fields(pin).filter(entry => entry.id !== 5).map(entry => entry.raw), field(5, 2, link)]);
}

function stripPinLinks(pin) {
  return Buffer.concat(fields(pin).filter(entry => entry.id !== 5).map(entry => entry.raw));
}

function lower(program, profile, binding) {
  const {stock, graph, gets, lengths, ats, writes} = program;
  const {known, affiliations, roleIds} = profile;
  const {memberTypeId, slotKey} = binding;
  let nextIndex = Math.max(...stock.keys()) + 1;
  const allocIndex = () => {
    const assigned = nextIndex++;
    checked(assigned <= 0x7fffffff, 'Native node indices exceed the range.');
    return assigned;
  };
  const reference = (pin, arg) => {
    const link = one(pin, 5);
    for (const tag of [2, 3]) {
      const end = one(link, tag);
      same([int(end, 1), optionalInt(end, 2)], [4, arg.value.index], 'Compiled edge output does not match IR.');
    }
    same(int(link, 1), dependency(arg), 'Compiled edge source does not match IR.');
    return link;
  };
  const argsLink = (node, pin, argument, type) => {
    const arg = node.args[argument], stockPin = pins(stock.get(node.id)).get(pin);
    checked(arg?.type === 'conn' && arg.value.type === type && stock.has(dependency(arg)), 'Unexpected compiled parameter type.');
    return reference(stockPin, arg);
  };
  const retarget = (pin, target) => replace(pin, 5, 2, replace(one(pin, 5), 1, 0, target));
  checked([...pins(known.get(22)).keys()].every(key => !key.startsWith('2:')), 'The witness Set already has unsupported execution wiring.');

  const replacements = new Map();
  const assembleNodes = [];
  const splitNodes = [];
  const splitByAtId = new Map();

  for (const get of gets) {
    const entityLink = argsLink(get, '3:0', 0, 'entity');
    replacements.set(get.id, instantiate(known.get(50), get.id, (key, pin) => {
      if (key === '3:0') return setPinLink(pin, entityLink);
      if (key === '3:1') return rebindSlotPin(pin, slotKey);
      return pin;
    }));
  }

  for (const {node: length, argType} of lengths) {
    const listLink = argsLink(length, '3:0', 0, argType);
    replacements.set(length.id, instantiate(known.get(142), length.id,
      (key, pin) => key === '3:0' ? setPinLink(pin, listLink) : pin));
  }

  for (const {node: at, rowIndex, argType} of ats) {
    const listLink = argsLink(at, '3:0', 0, argType);
    replacements.set(at.id, instantiate(known.get(128), at.id, (key, pin) => {
      if (key === '3:0') return setPinLink(pin, listLink);
      if (key === '3:1') return setPinInt32(pin, rowIndex);
      return pin;
    }));
  }

  const listTemplatePins = pins(known.get(169));
  const listHasCountPin = listTemplatePins.has('3:0');
  const listTemplateLink = one(listTemplatePins.get('3:1'), 5);
  const attachSetFlow = (setId, body) => {
    const stockSetFlow = [...pins(stock.get(setId))].filter(([key]) => key.startsWith('2:')).map(([, pin]) => field(4, 2, pin));
    return Buffer.concat([body, ...stockSetFlow]);
  };

  for (const op of writes) {
    const entityLink = argsLink(op.set, '3:0', 0, 'entity');
    if (op.kind === 'single-int') {
      const assembleIndex = allocIndex();
      const valueLink = argsLink(op.set, '3:2', 2, 'int_list');
      replacements.set(op.set.id, attachSetFlow(op.set.id, instantiate(known.get(22), op.set.id, (key, pin) => {
        if (key === '3:0') return setPinLink(pin, entityLink);
        if (key === '3:1') return rebindSlotPin(pin, slotKey);
        if (key === '3:2') return setPinLink(pin, valueLink);
        return pin;
      })));
      replacements.set(op.list.id, instantiate(known.get(169), op.list.id, (key, pin) => {
        if (key === '3:0') return setPinInt32(pin, 1);
        if (key === '3:1') return retarget(pin, assembleIndex);
        return pin;
      }));
      assembleNodes.push(instantiate(known.get(roleIds[0]), assembleIndex, (key, pin) => {
        checked(key === '3:0', 'Unexpected assembly instance member pin.');
        if (op.token.type === 'conn') {
          const linked = [...pins(stock.get(op.list.id)).values()].filter(input => messages(input, 5).length);
          checked(linked.length === 1, 'Expected one compiled integer input edge.');
          return Buffer.concat([...fields(pin).filter(entry => entry.id !== 3 && entry.id !== 5).map(entry => entry.raw),
            field(5, 2, reference(linked[0], op.token))]);
        }
        return setPinInt32(pin, op.token.value);
      }));
    } else if (op.kind === 'clear') {
      replacements.set(op.set.id, attachSetFlow(op.set.id, instantiate(known.get(22), op.set.id, (key, pin) => {
        if (key === '3:0') return setPinLink(pin, entityLink);
        if (key === '3:1') return rebindSlotPin(pin, slotKey);
        if (key === '3:2') return stripPinLinks(pin);
        return pin;
      })));
    } else {
      const valueLink = argsLink(op.set, '3:2', 2, 'dict');
      replacements.set(op.set.id, attachSetFlow(op.set.id, instantiate(known.get(22), op.set.id, (key, pin) => {
        if (key === '3:0') return setPinLink(pin, entityLink);
        if (key === '3:1') return rebindSlotPin(pin, slotKey);
        if (key === '3:2') return setPinLink(pin, valueLink);
        return pin;
      })));
      const dictPins = pins(stock.get(op.dict.id));
      const assembleIndices = op.rows.map(() => allocIndex());
      for (const {key, valArg, valPinKey} of op.rows) {
        const memberLink = reference(dictPins.get(valPinKey), valArg);
        assembleNodes.push(instantiate(known.get(roleIds[0]), assembleIndices[key], (pinKey, pin) => {
          checked(pinKey === '3:0', 'Unexpected assembly instance member pin.');
          return Buffer.concat([...fields(pin).filter(entry => entry.id !== 3 && entry.id !== 5).map(entry => entry.raw),
            field(5, 2, memberLink)]);
        }));
      }
      let assembled = instantiate(known.get(169), op.dict.id, (key, pin) => {
        if (key === '3:0') return setPinInt32(pin, assembleIndices.length);
        if (!key.startsWith('3:')) return pin;
        const slotIndex = Number(key.slice(2));
        if (slotIndex >= 1 && slotIndex <= assembleIndices.length) {
          return setPinLink(pin, replace(listTemplateLink, 1, 0, assembleIndices[slotIndex - 1]));
        }
        return stripPinLinks(pin);
      });
      if (!listHasCountPin && assembleIndices.length > 1) {
        assembled = insertPinBefore(assembled, '3:1', makeAssemblyListCountPin(assembleIndices.length));
      }
      replacements.set(op.dict.id, assembled);
    }
  }

  for (const {node: at} of ats) {
    const splitIndex = allocIndex();
    splitByAtId.set(at.id, splitIndex);
    splitNodes.push(instantiate(known.get(roleIds[1]), splitIndex, (key, pin) => {
      checked(key === '3:0', 'Unexpected split instance pin.');
      return retarget(pin, at.id);
    }));
  }

  function useSplit(pin) {
    return Buffer.concat(fields(pin).map(entry => {
      if (entry.id !== 5) return entry.raw;
      const splitIndex = splitByAtId.get(int(entry.data, 1));
      if (splitIndex === undefined) return entry.raw;
      checked(entry.wire === 2 && int(pin, 4) === memberTypeId && [2, 3].every(tag =>
        int(one(entry.data, tag), 1) === 4 && optionalInt(one(entry.data, tag), 2) === 0), 'Unexpected compiled read consumer.');
      return field(5, 2, replace(entry.data, 1, 0, splitIndex));
    }));
  }

  const finalAdded = [
    ...assembleNodes.map(node => instantiate(node, nodeIndex(node), (_key, pin) => useSplit(pin))),
    ...splitNodes,
  ];
  const output = Buffer.concat([...fields(graph).map(entry => {
    if (entry.id !== 3) return entry.raw;
    const index = nodeIndex(entry.data);
    return field(3, 2, replacements.get(index) ?? instantiate(entry.data, index, (_key, pin) => useSplit(pin)));
  }), ...finalAdded.map(node => field(3, 2, node)), ...affiliations.map(body => field(7, 2, body))]);
  checked(!Object.values(nativeSaveBuildMarkers).some(marker => output.includes(Buffer.from(marker))), 'A reserved compiler marker leaked into the native graph.');
  same(messages(output, 7), affiliations, 'Native graph affiliations changed during lowering.');
  checked(nodes(output).size === stock.size + finalAdded.length, 'Native graph node count differs from the plan.');
  return output;
}

export function buildNativeSaveGraph(args, workspace) {
  const parsed = input.safeParse(args);
  if (!parsed.success) fail('INVALID_ARGUMENT', 'Invalid native save build arguments.', {issues: parsed.error.issues});
  const options = parsed.data;
  const {mapPath, witnessMapPath, sourceSha256, witnessSha256, graphId, witnessGraphId, levelIdentity, witnessLevelIdentity, outputName} = options;
  const targetBytes = sourceFile(mapPath, sourceSha256), witnessBytes = sourceFile(witnessMapPath, witnessSha256);
  const context = verify('CONTEXT_MISMATCH', () => targetContext(options, targetBytes, witnessBytes));
  const binding = verify('UNSUPPORTED', () => nativeBinding(options, context, targetBytes, witnessBytes));
  const profile = verify('UNSUPPORTED', () => witnessProfile(context.witnessSlot.bytes, binding, options.binding.member));
  if (context.crossLevel) {
    verify('WITNESS_WIRING', () => verifyCrossLevelWiring(context.witnessSlot.bytes, profile));
  }
  const achievementPlan = options.achievementPlan;
  let stockAchievements;
  if (achievementPlan) {
    const {mapping, bindings} = achievementPlan;
    validateAchievementGraphBindingsSource({mapPath, mapBytes: targetBytes, mapping});
    const serials = new Map(mapping.serials.map(({key, serial}) => [key, serial]));
    if (bindings.some(({key, serial}) => serials.get(key) !== serial) ||
        new Set(bindings.map(({key}) => key)).size !== serials.size) {
      fail('ACHIEVEMENT_BINDING_COMPILED_MISMATCH', 'The compilation plan differs from the pinned achievement mapping.', {graphId});
    }
    stockAchievements = verifyAchievementGraphBindings({gia: options.compiledGia, graphId, bindings});
  }
  const program = verify('INVALID_STOCK', () => stockProgram(options.compiledGia, options.compiledIr, context.targetSlot, graphId, binding, context.targetSignals));
  verify('UNGUARDED_READ', () => verifyIndexGuard(program));
  const replacement = verify('INVALID_STOCK', () => lower(program, profile, binding));
  if (context.crossLevel) {
    verify('WITNESS_REFERENCE', () => verifyEmittedWitnessReferences(replacement,
      {...context.witness, bytes: witnessBytes}, binding.structure, profile.roleIds));
  }
  const bytes = wrap(targetBytes, context.targetSlot.withGraph(replacement)), outputSha256 = sha(bytes), graphSha256 = sha(replacement);
  const rest = context.targetSlot.withGraph(empty);
  const graph = verify('READBACK_MISMATCH', () => {
    const inspected = inspectBytes(bytes).graphs.find(row => row.id === graphId);
    checked(inspected && inspected.editorCount <= 3000, 'Native graph exceeds the editor node limit.');
    return inspected;
  });
  return publishVerifiedSaveCopy({workspace, outputName, bytes, outputSha256, basename: 'native-save-build', errorPrefix: 'NATIVE_SAVE_BUILD',
    verify(output, staged) {
      sourceFile(mapPath, sourceSha256);
      sourceFile(witnessMapPath, witnessSha256);
      if (fs.existsSync(output) && [mapPath, witnessMapPath].some(file => fs.realpathSync.native(file) === fs.realpathSync.native(output))) {
        fail('NATIVE_SAVE_BUILD_OUTPUT_CONFLICT', 'The output must be separate from both inputs.');
      }
      const {readback, slot} = verify('READBACK_MISMATCH', () => {
        const readback = readLevel(staged), slot = graphSlot(readback.payload, graphId);
        checked(sha(staged) === outputSha256 && readback.levelIdentity === levelIdentity &&
          slot.bytes.equals(replacement) && slot.withGraph(empty).equals(rest), 'The staged GIL differs from the compiled graph or target context.');
        return {readback, slot};
      });
      let achievementReceipt;
      if (achievementPlan) {
        const {bindings, mapping} = achievementPlan;
        const actual = verifyAchievementGraphBindings({graphBytes: slot.bytes, graphId, bindings});
        if (!isDeepStrictEqual(actual, stockAchievements) || !one(readback.payload, 25).equals(one(context.target.payload, 25))) {
          fail('NATIVE_SAVE_BUILD_READBACK_MISMATCH', 'The written GIL changed the verified achievement pins or configuration.', {graphId});
        }
        achievementReceipt = {
          achievementBindings: {...mapping, sourceSha256: outputSha256},
          achievementBindingVerification: {status: 'static-readback-verified', sourceSha256, outputSha256,
            graphs: [actual], officialImport: 'unknown', runtime: 'unknown'},
        };
      }
      return {mapPath: output, outputSha256, sourceSha256, witnessSha256, levelIdentity, graphId, witnessGraphId, graphSha256,
        ...(context.crossLevel ? {witnessLevelIdentity} : {}),
        graph, ...binding.anchor, member: options.binding.member, ...achievementReceipt,
        verification: {status: 'static-readback-verified', officialImport: 'unknown', runtime: 'unknown', persistence: 'unknown'}};
    }});
}
