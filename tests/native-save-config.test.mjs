import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {applySaveConfig,inspectSaveConfig,validateSaveConfig} from '../src/scene/save-config.mjs';
import {container,field,fields,one,replace,wrap} from '../src/scene/wire.mjs';
import {nativeSaveConfigFixture} from './fixtures/native-save-config.mjs';

const trainingMap=fileURLToPath(new URL('../knowledge/samples/gil/mhg6ak9g62oy_字典与结构体.gil',import.meta.url));
const expectedRow={name:'TestRow',structId:1077936131,fields:[
  {name:'schema',type:'整数',default:7},{name:'flag',type:'布尔值',default:true},
  {name:'label',type:'字符串',default:'EXP-é-千'},{name:'samples',type:'整数列表',default:[0,22]},
]};
function fixture(t,options) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'miliastra-native-save-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const mapPath=path.join(dir,'input.gil');
  const bytes=nativeSaveConfigFixture(options);
  fs.writeFileSync(mapPath,bytes);
  return {mapPath,bytes};
}

test('an official teaching GIL with a basic structure has no native structures or templates',()=>{
  const result=inspectSaveConfig({mapPath:trainingMap});
  assert.equal(result.evidence.fileSha256,'370f5c3c0d57f363f9172c420981c85976e1ad2b1c7abe596b65a5b0ff3b84e5');
  assert.deepEqual(result.structures,[]);
  assert.equal(result.structureStatus,'observed');
  assert.equal(result.templateStatus,'absent');
  const domains=fields(container(fs.readFileSync(trainingMap))).filter(f=>f.id===31);
  assert.deepEqual(result.evidence.saveLibrary,{status:domains.length?'observed':'absent',sections:domains.map(domain=>({
    wireType:2,wireSha256:createHash('sha256').update(domain.raw).digest('hex'),fields:[],templateRecords:[],
  }))});
  const check=validateSaveConfig({mapPath:trainingMap,expected:{structures:[],template:null}});
  assert.equal(check.status,'verified');
  assert.equal(check.capacity.status,'unknown');
});

test('opaque template records expose wire shapes and fingerprints for export comparisons',t=>{
  const {mapPath,bytes}=fixture(t,{opaqueTemplate:true});
  const root=container(bytes),section=fields(root).find(f=>f.id===31);
  const [record]=fields(section.data);
  const digest=raw=>createHash('sha256').update(raw).digest('hex');
  const before=inspectSaveConfig({mapPath});
  assert.deepEqual(before.evidence.saveLibrary,{status:'observed',sections:[{
    wireType:2,wireSha256:digest(section.raw),
    fields:[{number:1,wireType:2,count:1},{number:3,wireType:2,count:1}],
    templateRecords:[{wireSha256:digest(record.raw),fields:[{number:90,wireType:2,count:1}]}],
  }]});
  const change=replace(section.data,1,2,field(90,2,Buffer.from('a single delta in another export')));
  const changed=wrap(bytes,replace(root,31,2,change));
  fs.writeFileSync(mapPath,changed);
  const after=inspectSaveConfig({mapPath});
  const beforeSection=before.evidence.saveLibrary.sections[0],afterSection=after.evidence.saveLibrary.sections[0];
  assert.deepEqual(afterSection.fields,beforeSection.fields);
  assert.deepEqual(afterSection.templateRecords[0].fields,beforeSection.templateRecords[0].fields);
  assert.notEqual(afterSection.templateRecords[0].wireSha256,beforeSection.templateRecords[0].wireSha256);
  assert.equal(after.templateStatus,'unknown');
  assert.deepEqual(after.templates,[]);
  assert.equal(after.enabledTemplateId,null);
  assert.ok(!JSON.stringify(after).includes('a single delta'));
  assert.deepEqual(fs.readFileSync(mapPath),changed);
});

test('an unreadable save-library section leaves independent structure evidence usable',t=>{
  const {mapPath,bytes}=fixture(t);
  const altered=wrap(bytes,replace(container(bytes),31,2,Buffer.from([0])));
  fs.writeFileSync(mapPath,altered);
  const result=validateSaveConfig({mapPath,expected:{structures:[expectedRow],template:null}});
  assert.equal(result.structureStatus,'observed');
  assert.equal(result.templateStatus,'unknown');
  assert.equal(result.evidence.templateRecordCount,null);
  assert.equal(result.evidence.saveLibrary.status,'unknown');
  assert.equal(result.evidence.saveLibrary.sections[0].fields,null);
  assert.equal(result.evidence.saveLibrary.sections[0].templateRecords,null);
  assert.equal(result.checks.find(c=>c.path==='structures.TestRow.fields.schema.default').status,'verified');
  assert.equal(result.checks.find(c=>c.path==='template').status,'unknown');
  assert.ok(result.issues.some(issue=>issue.code==='UNSUPPORTED_SAVE_LIBRARY_LAYOUT'));
  assert.deepEqual(fs.readFileSync(mapPath),altered);
});

test('CN 7.2 reads a unique template beside opaque playtest records without admitting them to the writer',t=>{
  const {mapPath,bytes}=fixture(t,{editorVersion:'CNRELWin7.2.0',readableTemplate:true,integerStructure:true,boundTemplate:true,outerLength:2});
  const before=inspectSaveConfig({mapPath}),payload=container(bytes),template=one(payload,31);
  const previews=[field(3,2,Buffer.from([0])),field(3,2,field(102,2,Buffer.from([255])))];
  const inputFor=(...siblings)=>wrap(bytes,replace(payload,31,2,Buffer.concat([template,...siblings])));
  const input=inputFor(...previews);
  fs.writeFileSync(mapPath,input);

  const result=inspectSaveConfig({mapPath});
  assert.deepEqual(result.templates,before.templates);
  assert.equal(result.enabledTemplateId,before.enabledTemplateId);
  assert.equal(result.templateStatus,'observed');
  const [previousSection]=before.evidence.saveLibrary.sections,[section]=result.evidence.saveLibrary.sections;
  assert.deepEqual(section.templateRecords,previousSection.templateRecords);
  assert.notEqual(section.wireSha256,previousSection.wireSha256);
  assert.deepEqual(section.fields,[{number:1,wireType:2,count:1},{number:3,wireType:2,count:2}]);
  const expected={template:{name:'TestTemplate',enabled:true,entries:[{structure:'TestRow',outerLength:2}]}};
  assert.equal(validateSaveConfig({mapPath,expected}).status,'verified');
  assert.equal(result.capacity.status,'unknown');
  assert.equal(result.evidence.persistence,'unknown');
  assert.throws(()=>applySaveConfig({mapPath,mapping:{sourceSha256:result.evidence.fileSha256,levelIdentity:result.mapId},
    template:{templateId:result.enabledTemplateId,enabled:false},testCopyConfirmed:true},path.dirname(mapPath)),
  {code:'SAVE_CONFIG_LAYOUT_UNSUPPORTED'});
  assert.deepEqual(fs.readFileSync(mapPath),input);

  for(const extra of [field(3,0,1),field(4,2,Buffer.alloc(0)),template]){
    fs.writeFileSync(mapPath,inputFor(...previews,extra));
    const unsupported=inspectSaveConfig({mapPath});
    assert.equal(unsupported.templateStatus,'unknown');
    assert.equal(unsupported.enabledTemplateId,null);
    assert.ok(unsupported.templates.every(item=>item.entries===null));
    assert.equal(validateSaveConfig({mapPath,expected}).status,'unknown');
  }
});

test('CN 7.2 reads the witnessed mixed single slot and keeps the inner length and write eligibility unverified',t=>{
  const {mapPath,bytes}=fixture(t,{editorVersion:'CNRELWin7.2.0',readableTemplate:true,boundTemplate:true});
  const root=container(bytes),graph=one(root,10),templateId=1073741825;
  let record=one(graph,6);
  for(const side of [1,2]){
    const mirror=fields(one(record,side));
    const [integer,,,list]=mirror.filter(part=>part.id===3);
    let second=replace(integer.data,5,2,Buffer.from('revision'));
    second=replace(second,501,2,Buffer.from('revision'));
    second=replace(second,503,0,2);
    const third=replace(list.data,503,0,3);
    const retained=mirror.filter(part=>part.id!==3||part===integer);
    const revised=retained.map(part=>part.raw);
    revised.splice(retained.indexOf(integer)+1,0,field(3,2,second),field(3,2,third));
    record=replace(record,side,2,Buffer.concat(revised));
  }
  record=replace(record,4,0,3);
  const mixed=replace(root,10,2,replace(graph,6,2,record));
  const source=wrap(bytes,mixed);
  fs.writeFileSync(mapPath,source);
  const result=inspectSaveConfig({mapPath});
  const entry={structure:'TestRow',structId:1077936131,outerLength:1};
  assert.equal(result.enabledTemplateId,templateId);
  assert.deepEqual(result.templates[0].entries,[entry]);
  assert.deepEqual(result.configurationLimits.outerLength.observations,[{
    templateId,structId:entry.structId,limit:200,observed:1,knownLowerBound:1,status:'within-limit',
  }]);
  const declared={template:{name:'TestTemplate',templateId,enabled:true,entries:[entry]},structures:[{
    name:'TestRow',fields:[expectedRow.fields[0],{name:'revision',type:'整数',default:7},expectedRow.fields[3]],
  }]};
  assert.equal(validateSaveConfig({mapPath,expected:declared}).status,'verified');
  const withLength={...declared,structures:[{name:'TestRow',fields:[
    ...declared.structures[0].fields.slice(0,2),{...expectedRow.fields[3],innerLength:2},
  ]}]};
  const checked=validateSaveConfig({mapPath,expected:withLength});
  assert.equal(checked.status,'unknown');
  assert.deepEqual(checked.checks.filter(check=>check.status==='unknown'),[{path:'structures.TestRow.fields.samples.innerLength',status:'unknown'}]);
  assert.equal(result.capacity.status,'unknown');
  assert.equal(result.evidence.persistence,'unknown');
  assert.throws(()=>applySaveConfig({mapPath,mapping:{sourceSha256:result.evidence.fileSha256,levelIdentity:result.mapId},
    template:{templateId,enabled:false},testCopyConfirmed:true},path.dirname(mapPath)),{code:'SAVE_CONFIG_LAYOUT_UNSUPPORTED'});
  assert.deepEqual(fs.readFileSync(mapPath),source);

  const nativeTabRemoved=fields(one(root,6)).filter(part=>!fields(part.data).some(inner=>inner.id===1&&inner.value===33n));
  fs.writeFileSync(mapPath,wrap(bytes,replace(mixed,6,2,Buffer.concat(nativeTabRemoved.map(part=>part.raw)))));
  const unregistered=inspectSaveConfig({mapPath});
  assert.equal(unregistered.templates[0].libraryRegistered,true);
  assert.equal(unregistered.enabledTemplateId,null);
  assert.equal(unregistered.templates[0].entries,null);

  const library=one(root,31),template=one(library,1),body=one(template,2),slot=one(body,2);
  for(const [outerLength,readable] of [[2,true],[106,true],[107,true],[3,false]]){
    const resized=replace(body,2,2,replace(slot,3,0,outerLength));
    const saves=replace(library,1,2,replace(template,2,2,resized));
    fs.writeFileSync(mapPath,wrap(bytes,replace(mixed,31,2,saves)));
    const inspected=inspectSaveConfig({mapPath});
    assert.deepEqual(inspected.templates[0].entries,readable?[{...entry,outerLength}]:null);
    assert.equal(inspected.capacity.status,'unknown');
  }
});

test('validation checks dynamic structure and member IDs when supplied',t=>{
  const {mapPath,bytes}=fixture(t);
  const row={...expectedRow,internalId:13,fields:expectedRow.fields.map((member,i)=>({...member,memberId:i+1}))};
  const checked=expected=>validateSaveConfig({mapPath,expected:{structures:[expected]}});
  assert.equal(checked(row).status,'verified');
  assert.equal(checked({...row,internalId:14}).checks.find(c=>c.path==='structures.TestRow.internalId').status,'mismatch');
  const changed={...row,fields:row.fields.map((member,i)=>i?member:{...member,memberId:8})};
  assert.equal(checked(changed).checks.find(c=>c.path==='structures.TestRow.fields.schema.memberId').status,'mismatch');
  const duplicate={...row,fields:row.fields.map((member,i)=>i?member:{...member,memberId:2})};
  assert.throws(()=>checked(duplicate),{code:'INVALID_SAVE_CONFIG'});
  assert.throws(()=>checked({...row,internalId:0}),{code:'INVALID_SAVE_CONFIG'});
  assert.deepEqual(fs.readFileSync(mapPath),bytes);
});

test('native structure readback exposes the wire ID, exact node references and decoded defaults',t=>{
  const {mapPath,bytes}=fixture(t);
  const result=inspectSaveConfig({mapPath});
  assert.equal(result.mapId,'1073742001');
  assert.equal(result.evidence.fileSha256,createHash('sha256').update(bytes).digest('hex'));
  assert.equal(result.structures[0].structId,1077936131);
  assert.equal(result.structures[0].internalId,13);
  assert.deepEqual(result.structures[0].fields.map(({name,type,default:value})=>({name,type,default:value})),expectedRow.fields);
  assert.equal(result.structures[0].fields[3].encodedDefaultLength,2);
  assert.deepEqual(result.structures[0].nodeReferences,{assemble:[1610613000],split:[1610613001],modify:[1610613002]});
  assert.equal(result.structures[0].libraryRegistered,true);
  assert.equal(validateSaveConfig({mapPath,expected:{structures:[expectedRow]}}).status,'verified');
  assert.equal(validateSaveConfig({mapPath,expected:{structures:[{...expectedRow,structId:1}]}}).status,'mismatch');
  const reordered={...expectedRow,fields:[...expectedRow.fields].reverse()};
  assert.equal(validateSaveConfig({mapPath,expected:{structures:[reordered]}}).status,'mismatch');
  assert.deepEqual(fs.readFileSync(mapPath),bytes);
});

test('Ayaya-shaped structure conflicts expose wire counts and registration without verifying the structure',t=>{
  const {mapPath,bytes}=fixture(t,{editorVersion:'CNRELWin7.2.0',registration:false,invalidMemberCount:true});
  const root=container(bytes),library=one(root,10);
  let record=one(library,6);
  for(const side of [1,2]){
    const mirror=one(record,side);
    const firstMember=fields(mirror).find(part=>part.id===3).data;
    let fifthMember=replace(firstMember,5,2,Buffer.from('revision'));
    fifthMember=replace(fifthMember,501,2,Buffer.from('revision'));
    fifthMember=replace(fifthMember,503,0,5);
    record=replace(record,side,2,Buffer.concat([mirror,field(3,2,fifthMember)]));
  }
  record=replace(record,3,0,11);
  const diagnostic=replace(root,10,2,replace(library,6,2,record));

  for(const [payload,libraryRegistered] of [
    [diagnostic,false],
    [Buffer.concat(fields(diagnostic).filter(part=>part.id!==6).map(part=>part.raw)),null],
  ]){
    const input=wrap(bytes,payload);
    fs.writeFileSync(mapPath,input);
    const inspected=inspectSaveConfig({mapPath});
    const rejected=inspected.issues.find(issue=>issue.code==='UNSUPPORTED_STRUCTURE_RECORD');
    assert.equal(rejected.index,0);
    assert.deepEqual(rejected.structureRecord,{
      structId:1077936131,internalId:{outer:'11',mirrors:['13','13']},
      memberCount:{outer:'3',mirrors:[5,5]},conflicts:['internalId','memberCount'],libraryRegistered,
    });
    assert.equal(inspected.structureStatus,'unknown');
    assert.deepEqual(inspected.structures,[]);
    assert.equal(inspected.templateStatus,'absent');
    assert.equal(inspected.capacity.status,'unknown');
    assert.equal(inspected.evidence.persistence,'unknown');
    const checked=validateSaveConfig({mapPath,expected:{structures:[expectedRow]}});
    assert.equal(checked.status,'unknown');
    assert.deepEqual(checked.issues,inspected.issues);
    assert.deepEqual(fs.readFileSync(mapPath),input);
  }
});

test('opaque templates, inner lengths, and platform evidence never match by assumption',t=>{
  const {mapPath}=fixture(t,{opaqueTemplate:true});
  const result=inspectSaveConfig({mapPath});
  assert.equal(result.templateStatus,'unknown');
  assert.equal(result.evidence.templateRecordCount,1);
  assert.deepEqual(result.templates,[]);
  assert.equal(result.evidence.persistence,'unknown');
  const template={name:'Experiment',enabled:true,entries:[{structure:'TestRow',outerLength:1}]};
  assert.equal(validateSaveConfig({mapPath,expected:{template}}).status,'unknown');
  assert.equal(validateSaveConfig({mapPath,expected:{template:null}}).status,'mismatch');
  const row={...expectedRow,fields:expectedRow.fields.map(f=>f.name==='samples'?{...f,innerLength:2}:f)};
  assert.equal(validateSaveConfig({mapPath,expected:{structures:[row]}}).status,'unknown');
});

test('template identity and 4400 registration are readable while the switch and slots stay unknown',t=>{
  const {mapPath,bytes}=fixture(t,{readableTemplate:true});
  const result=inspectSaveConfig({mapPath});
  const template={templateId:1073741825,name:'TestTemplate'};
  assert.equal(result.templateStatus,'observed');
  assert.deepEqual(result.templates,[{...template,libraryRegistered:true,enabled:null,entries:null}]);
  assert.equal(result.enabledTemplateId,null);
  assert.equal(result.capacity.observedUsage,null);
  assert.equal(validateSaveConfig({mapPath,expected:{template}}).status,'verified');
  assert.equal(validateSaveConfig({mapPath,expected:{template:{...template,name:'Other'}}}).status,'mismatch');
  assert.equal(validateSaveConfig({mapPath,expected:{template:{...template,enabled:true,entries:[]}}}).status,'unknown');
  assert.deepEqual(fs.readFileSync(mapPath),bytes);
});

test('an opaque record keeps independently readable template identities visible',t=>{
  const {mapPath}=fixture(t,{readableTemplate:true,opaqueTemplate:true});
  const result=inspectSaveConfig({mapPath});
  assert.equal(result.templateStatus,'unknown');
  assert.equal(result.evidence.templateRecordCount,2);
  assert.equal(result.templates[0].name,'TestTemplate');
  assert.ok(result.issues.some(issue=>issue.code==='UNSUPPORTED_SAVE_TEMPLATE_RECORD'));
  assert.equal(validateSaveConfig({mapPath,expected:{template:{name:'TestTemplate'}}}).status,'unknown');
});

test('a readable template with no 4400 library registration fails validation',t=>{
  const {mapPath}=fixture(t,{readableTemplate:true,templateRegistered:false});
  const result=validateSaveConfig({mapPath,expected:{template:{name:'TestTemplate'}}});
  assert.equal(result.templateStatus,'observed');
  assert.equal(result.templates[0].libraryRegistered,false);
  assert.equal(result.checks.find(c=>c.path==='template.libraryRegistered').status,'mismatch');
});

test('a 4400 registration prevents validating template absence when the template section is empty',t=>{
  const {mapPath,bytes}=fixture(t,{readableTemplate:true});
  const altered=wrap(bytes,replace(container(bytes),31,2,Buffer.alloc(0)));
  fs.writeFileSync(mapPath,altered);
  const result=validateSaveConfig({mapPath,expected:{template:null}});
  assert.equal(result.templateStatus,'unknown');
  assert.equal(result.evidence.templateRecordCount,0);
  assert.equal(result.checks.find(c=>c.path==='template').status,'unknown');
  assert.ok(result.issues.some(issue=>issue.code==='ORPHAN_SAVE_TEMPLATE_REGISTRATION'));
  assert.deepEqual(fs.readFileSync(mapPath),altered);
});

test('CN 7.2 reads the observed empty template switch both ways',t=>{
  for(const enabled of [false,true]){
    const {mapPath}=fixture(t,{readableTemplate:true,editorVersion:'CNRELWin7.2.0',templateEnabled:enabled});
    const template={name:'TestTemplate',templateId:1073741825,enabled};
    const result=validateSaveConfig({mapPath,expected:{template}});
    assert.equal(result.status,'verified');
    assert.equal(result.templates[0].enabled,enabled);
    assert.equal(result.enabledTemplateId,enabled?template.templateId:null);
    assert.deepEqual(result.templates[0].entries,[]);
    assert.equal(validateSaveConfig({mapPath,expected:{template:{...template,enabled:!enabled}}}).status,'mismatch');
  }
});

test('a supported single-slot linked template keeps its native structure identity through a switch',t=>{
  const sample={readableTemplate:true,editorVersion:'CNRELWin7.2.0',integerStructure:true,boundTemplate:true};
  const {mapPath,bytes}=fixture(t,sample);
  const template={name:'TestTemplate',templateId:1073741825,enabled:true,
    entries:[{structure:'TestRow',structId:1077936131,outerLength:1}]};
  const observed=validateSaveConfig({mapPath,expected:{template}});
  assert.equal(observed.status,'verified');
  assert.deepEqual(observed.templates[0].entries,template.entries);
  const args={mapPath,testCopyConfirmed:true,mapping:{sourceSha256:observed.evidence.fileSha256,levelIdentity:observed.mapId},
    template:{templateId:template.templateId,enabled:false}};
  const output=applySaveConfig(args,path.dirname(mapPath));
  assert.deepEqual(output.templates[0].entries,template.entries);
  assert.deepEqual(fs.readFileSync(output.mapPath),nativeSaveConfigFixture({...sample,templateEnabled:false}));
  assert.deepEqual(fs.readFileSync(mapPath),bytes);
});

test('first binding requires the observed registered integer structure and keeps the template state',t=>{
  const sample={readableTemplate:true,editorVersion:'CNRELWin7.2.0',integerStructure:true,templateEnabled:false};
  const {mapPath,bytes}=fixture(t,sample);
  const workspace=path.dirname(mapPath);
  const observed=inspectSaveConfig({mapPath});
  const args={mapPath,testCopyConfirmed:true,mapping:{sourceSha256:observed.evidence.fileSha256,levelIdentity:observed.mapId},
    template:{templateId:1073741825,entry:{structId:1077936131}}};
  assert.throws(()=>applySaveConfig({...args,template:{...args.template,entry:{structId:1}}},workspace),{code:'SAVE_CONFIG_STRUCTURE_UNSUPPORTED'});
  const bound=applySaveConfig(args,workspace);
  assert.equal(bound.templates[0].enabled,false);
  assert.deepEqual(fs.readFileSync(bound.mapPath),nativeSaveConfigFixture({...sample,boundTemplate:true}));
  const conflicting={...args,mapPath:bound.mapPath,mapping:bound.mapping,template:{...args.template,entry:{structId:1}}};
  assert.throws(()=>applySaveConfig(conflicting,workspace),{code:'SAVE_CONFIG_BINDING_CHANGE_UNSUPPORTED'});
  assert.deepEqual(fs.readFileSync(mapPath),bytes);
});

test('length one and two round-trip on a bound slot and length three remains unsupported',t=>{
  const sample={readableTemplate:true,editorVersion:'CNRELWin7.2.0',integerStructure:true,boundTemplate:true};
  const {mapPath,bytes}=fixture(t,sample);
  const workspace=path.dirname(mapPath);
  const observed=inspectSaveConfig({mapPath});
  const template={templateId:1073741825,entry:{structId:1077936131,outerLength:2}};
  const args={mapPath,testCopyConfirmed:true,mapping:{sourceSha256:observed.evidence.fileSha256,levelIdentity:observed.mapId},template};
  const larger=applySaveConfig(args,workspace);
  assert.equal(larger.templates[0].enabled,true);
  assert.equal(larger.templates[0].entries[0].outerLength,2);
  assert.deepEqual(fs.readFileSync(larger.mapPath),nativeSaveConfigFixture({...sample,outerLength:2}));
  const smaller=applySaveConfig({...args,mapPath:larger.mapPath,mapping:larger.mapping,
    template:{...template,entry:{...template.entry,outerLength:1}}},workspace);
  assert.deepEqual(fs.readFileSync(smaller.mapPath),bytes);
  assert.throws(()=>applySaveConfig({...args,template:{...template,entry:{...template.entry,outerLength:3}}},workspace),{code:'INVALID_SAVE_CONFIG'});
  const unsupported=fixture(t,{...sample,outerLength:3});
  assert.equal(inspectSaveConfig({mapPath:unsupported.mapPath}).templates[0].entries,null);
});

test('CN 7.2 uses the 4600 registration and verifies structure node roles in server graph type 20000',t=>{
  for(const registration of [true,false]){
    const {mapPath}=fixture(t,{editorVersion:'CNRELWin7.2.0',otherGraphContexts:true,registration});
    const result=validateSaveConfig({mapPath,expected:{structures:[expectedRow]}});
    assert.equal(result.status,registration?'verified':'mismatch');
    assert.equal(result.structures[0].libraryRegistered,registration);
    assert.deepEqual(result.structures[0].nodeReferences,{assemble:[1610613000,1610613003],split:[1610613001,1610613004],modify:[1610613002]});
    assert.deepEqual(result.structures[0].nodeReferencesByGraphType['20000'],{assemble:[1610613000],split:[1610613001],modify:[1610613002]});
    assert.deepEqual(result.structures[0].nodeReferencesByGraphType['20001'],{assemble:[1610613003],split:[1610613004],modify:[]});
  }
});

test('the observed CN 7.2 template switch produces a reversible, idempotent isolated copy',t=>{
  const options={readableTemplate:true,editorVersion:'CNRELWin7.2.0'};
  const {mapPath,bytes}=fixture(t,options);
  const workspace=path.dirname(mapPath);
  const args={mapPath,testCopyConfirmed:true,mapping:{sourceSha256:inspectSaveConfig({mapPath}).evidence.fileSha256,
    levelIdentity:'1073742001'},template:{templateId:1073741825,enabled:false}};
  const off=applySaveConfig(args,workspace);
  assert.equal(off.templates[0].enabled,false);
  assert.equal(off.verification.status,'static-readback-verified');
  assert.equal(path.dirname(off.mapPath),path.join(fs.realpathSync(workspace),'scenes','saves'));
  assert.notEqual(off.mapPath,mapPath);
  assert.deepEqual(fs.readFileSync(off.mapPath),nativeSaveConfigFixture({...options,templateEnabled:false}));
  const retry=applySaveConfig(args,workspace);
  assert.equal(retry.mapPath,off.mapPath);
  assert.equal(retry.outputSha256,off.outputSha256);
  const on=applySaveConfig({...args,mapPath:off.mapPath,mapping:off.mapping,template:{...args.template,enabled:true}},workspace);
  assert.equal(on.templates[0].enabled,true);
  assert.deepEqual(fs.readFileSync(on.mapPath),bytes);
  assert.deepEqual(fs.readFileSync(mapPath),bytes);
});

test('template apply rejects unproven slots, stale bindings and conflicting output files',t=>{
  const {mapPath,bytes}=fixture(t,{readableTemplate:true,editorVersion:'CNRELWin7.2.0'});
  const workspace=path.dirname(mapPath);
  const mapping={sourceSha256:inspectSaveConfig({mapPath}).evidence.fileSha256,levelIdentity:'1073742001'};
  const args={mapPath,testCopyConfirmed:true,mapping,template:{templateId:1073741825,enabled:false},outputName:'collision'};
  assert.throws(()=>applySaveConfig({...args,testCopyConfirmed:false},workspace),{code:'INVALID_SAVE_CONFIG'});
  assert.throws(()=>applySaveConfig({...args,mapping:{...mapping,sourceSha256:'0'.repeat(64)}},workspace),{code:'SAVE_CONFIG_SOURCE_CHANGED'});
  assert.throws(()=>applySaveConfig({...args,mapping:{...mapping,levelIdentity:'1073742999'}},workspace),{code:'SAVE_CONFIG_LEVEL_MISMATCH'});
  assert.throws(()=>applySaveConfig({...args,template:{...args.template,templateId:3}},workspace),{code:'SAVE_CONFIG_LAYOUT_UNSUPPORTED'});
  const root=container(bytes),section=one(root,31),record=one(section,1),body=one(record,2),slot=one(body,2);
  const alteredSlot=replace(slot,2,2,field(1,0,1077936131));
  const altered=wrap(bytes,replace(root,31,2,replace(section,1,2,replace(record,2,2,replace(body,2,2,alteredSlot)))));
  const otherPath=path.join(workspace,'unknown-slot.gil');
  fs.writeFileSync(otherPath,altered);
  const unknown=validateSaveConfig({mapPath:otherPath,expected:{template:{name:'TestTemplate',enabled:false}}});
  assert.equal(unknown.status,'unknown');
  assert.equal(unknown.templates[0].enabled,null);
  assert.throws(()=>applySaveConfig({...args,mapPath:otherPath,mapping:{...mapping,sourceSha256:unknown.evidence.fileSha256}},
    workspace),{code:'SAVE_CONFIG_LAYOUT_UNSUPPORTED'});
  const saves=path.join(workspace,'scenes','saves');
  assert.equal(fs.existsSync(saves),false);
  fs.mkdirSync(saves,{recursive:true});
  const collision=path.join(saves,'collision.gil');
  fs.writeFileSync(collision,Buffer.from('other bytes'));
  assert.throws(()=>applySaveConfig(args,workspace),{code:'SAVE_CONFIG_OUTPUT_CONFLICT'});
  assert.equal(fs.readFileSync(collision,'utf8'),'other bytes');
  assert.deepEqual(fs.readFileSync(mapPath),bytes);
});

test('conflicting mirror records, duplicate IDs and unknown kinds never validate',t=>{
  for(const options of [{inconsistent:true},{duplicate:true},{unknownKind:true},{invalidMemberCount:true}]){
    const {mapPath}=fixture(t,options);
    assert.equal(inspectSaveConfig({mapPath}).structureStatus,'unknown');
    assert.equal(validateSaveConfig({mapPath,expected:{structures:[expectedRow]}}).status,'unknown');
  }
});

test('missing library registrations and missing, wrong or unparseable node references leave a structure unverified',t=>{
  const checks=[
    [{registration:false},'libraryRegistered','mismatch'],
    [{nodes:false},'nodeReferences.assemble','mismatch'],
    [{wrongPin:true},'nodeReferences.modify','mismatch'],
    [{nodes:false,unsupportedNode:true},'nodeReferences.assemble','unknown'],
  ];
  for(const [options,property,status] of checks){
    const {mapPath}=fixture(t,options);
    const result=validateSaveConfig({mapPath,expected:{structures:[expectedRow]}});
    assert.equal(result.status,status);
    assert.equal(result.checks.find(c=>c.path===`structures.TestRow.${property}`).status,status);
  }
});

test('declaration limits, conflicting field names and invalid GILs fail explicitly',t=>{
  const {mapPath,bytes}=fixture(t);
  const template={name:'Experiment',enabled:true,entries:[{structure:'TestRow',outerLength:201}]};
  const expectations=[
    {},{template}, {template:{...template,entries:[{structure:'TestRow',outerLength:1},{structure:'TestRow',outerLength:2}]}},
    {structures:[{...expectedRow,fields:[{name:'a',type:'实体',default:0}]}]},
    {structures:[{...expectedRow,fields:[{name:'a',type:'整数',default:true}]}]},
    {structures:[{...expectedRow,fields:[{name:'a',type:'整数列表',default:[1,2],innerLength:1}]}]},
    {structures:[{...expectedRow,fields:[{name:'a',type:'整数',default:1},{name:'a',type:'整数',default:2}]}]},
    {structures:[{...expectedRow,fields:Array.from({length:51},(_,i)=>({name:`f${i}`,type:'整数',default:0}))}]},
  ];
  for(const expected of expectations){
    assert.throws(()=>validateSaveConfig({mapPath,expected}),{code:'INVALID_SAVE_CONFIG'});
  }
  assert.deepEqual(fs.readFileSync(mapPath),bytes);
  const wrongKind=Buffer.from(bytes);wrongKind.writeUInt32BE(3,12);
  fs.writeFileSync(mapPath,wrongKind);
  assert.throws(()=>inspectSaveConfig({mapPath}),{code:'INVALID_GIL'});
});

test('a RunSave integer-list member binds the first slot and preserves the unknown platform inner limit', t => {
  const options={editorVersion:'CNRELWin7.2.0',readableTemplate:true,integerListStructure:true,boundTemplate:true};
  const {mapPath}=fixture(t,options);
  const config=inspectSaveConfig({mapPath});
  assert.deepEqual(config.templates[0].entries,[{structure:'RunSave',structId:1077936131,outerLength:1}]);
  assert.deepEqual(config.nativeSaveSlot,{templateId:1073741825,structId:1077936131,slotKey:'1_chip_1',outerLength:1});
  assert.deepEqual(config.structures[0].fields[0],{
    memberId:1,name:'data',typeId:8,type:'整数列表',defaultStatus:'observed',default:[],innerLength:null,encodedDefaultLength:0,
  });
  for(const invalid of [{outerLength:2},{slotKey:'1_chip_2'},{templateEnabled:false}]){
    assert.equal(inspectSaveConfig({mapPath:fixture(t,{...options,...invalid}).mapPath}).nativeSaveSlot,null);
  }
});

test('save configuration can bind a registered RunSave but cannot expand its outer list', t => {
  const {mapPath}=fixture(t,{editorVersion:'CNRELWin7.2.0',readableTemplate:true,integerListStructure:true});
  const dir=path.dirname(mapPath);
  const input=inspectSaveConfig({mapPath});
  const args={mapPath,testCopyConfirmed:true,mapping:{
    sourceSha256:input.evidence.fileSha256,levelIdentity:input.mapId,
  },template:{templateId:1073741825,entry:{structId:1077936131}}};
  assert.throws(()=>applySaveConfig({...args,template:{...args.template,entry:{structId:1077936131,outerLength:2}}},dir),{
    code:'SAVE_CONFIG_STRUCTURE_UNSUPPORTED',
  });
  const result=applySaveConfig(args,dir);
  assert.deepEqual(result.nativeSaveSlot,{
    templateId:1073741825,structId:1077936131,slotKey:'1_chip_1',outerLength:1,
  });
  assert.equal(inspectSaveConfig({mapPath}).nativeSaveSlot,null);
});

test('official-style zero-filled RunSave defaults remain distinct from the unknown declared inner length', t => {
  const options={editorVersion:'CNRELWin7.2.0',readableTemplate:true,integerListStructure:true,boundTemplate:true};
  const {mapPath}=fixture(t,{...options,listDefault:[0,0]});
  const result=inspectSaveConfig({mapPath});
  assert.equal(result.nativeSaveSlot?.slotKey,'1_chip_1');
  assert.deepEqual(result.structures[0].fields[0].default,[0,0]);
  assert.equal(result.structures[0].fields[0].encodedDefaultLength,2);
  assert.equal(result.structures[0].fields[0].innerLength,null);
  const nonzero=inspectSaveConfig({mapPath:fixture(t,{...options,listDefault:[0,1]}).mapPath});
  assert.equal(nonzero.nativeSaveSlot,null);
});
