import {sha} from '../adapter.mjs';
import {field,fields} from './wire.mjs';

const unknownCapacity={status:'unknown',documentedLimit:10000,observedUsage:null,unit:null};

// CN 7.2 official panel readings. Each pair pins the exact native configuration
// projection and the entire official GIL associated with the panel.
const observations=new Map([
  ['a0211876b8881c42cb8a031ef6f9734607822373bd5ac22d0efcdb87851387cb',
    {observedUsage:0,sourceSha256:'c8617e61acb6b10412e8380c3fa48a5d6a5adc0c36f37bf106f3b5193af53775'}],
  ['7bfcf48ae46e1d35d20d5cf5e91a18979a8b1b60b5be7d631e23dd03a56f0db3',
    {observedUsage:0,sourceSha256:'0710fd0eed3f2e330c5093d3185a9192237be91e460f0056d940877515e64c2a'}],
  ['10156f5cce8a77c53e61e6197abf9778210f1ec86e0de5b45569584b6a52730c',
    {observedUsage:0,sourceSha256:'52670e81ea70ee62bf2e13d9d4b5639f38a793c2e522ec8674f0ae441998a5a6'}],
  ['7eaf8d393723943f7a603a6cc67ea47ea23f3e4eb8ed95c8d92d2500b4d2e1b3',
    {observedUsage:42,sourceSha256:'ba68cedca8594d7cf82c79a6464d043ab457d1e2f4479d5af603fbd65decb042'}],
  ['84af3ca182551a9bc4ab5f82e58f75c9e4283e9548dbbda5d36580cd5828391b',
    {observedUsage:42,sourceSha256:'79bcaed3d5f122d39d85affe63fe970424b1a8361716d6df9adc64cc006d479e'}],
  ['ea11cd5ba3f4a2d32aaba539310571405ab9c9eb4d758ab69a66ee4ed87d4549',
    {observedUsage:84,sourceSha256:'f22380868803fd4b0fa1bea54ec73f0956dff8210aba9adf01dfc301ebefb6fa'}],
  ['a47752c234d749b75589a15f4ff251b1ec4552c9ed3bc29d211d403fd12767de',
    {observedUsage:94,sourceSha256:'156856dd0fdea61864ad50f7fdce6887589058991d9b1ee38a6c0c21ce47e49b'}],
  ['69d5a7a08b51b86124ca9ce89ff07d26096835e709cc1f588f7dc49f86cf694d',
    {observedUsage:188,sourceSha256:'374f871e1c9fe7253d74fd69e66d9c4204784384b9773c2869ce535bf2e192ea'}],
  ['f9068787823719b46ed56077ed7e6c6bcef8980b6124a644b6680a9061234454',
    {observedUsage:9964,sourceSha256:'dcdfb3469ea66648a1d330fbc7a2fe42a3f8766ec707b2ef8b1f9def979edab0'}],
  ['d866104d931f18a63a1277ab64df7983069964850678fc33ec93011f1a375ff4',
    {observedUsage:10058,sourceSha256:'4346fa2055f021758c785605503d974540898c4033701c4507083c3dfc3948b1'}],
]);

function singularMessage(parts,id){
  const matches=parts.filter(part=>part.id===id);
  return matches.length===1&&matches[0].wire===2?matches[0]:null;
}

export function saveCapacityProfileSha256(root){
  const template=singularMessage(root,31),graphLibrary=singularMessage(root,10),registration=singularMessage(root,6);
  if(!template||!graphLibrary||!registration)return null;
  try{
    const graphFields=fields(graphLibrary.data);
    if(graphFields.some(part=>part.id===1&&part.wire!==2))return null;
    const definitions=graphFields.filter(part=>part.id!==1).map(part=>part.raw);
    const tabs=[],nativeKinds=new Set();
    for(const tab of fields(registration.data)){
      if(tab.id!==1||tab.wire!==2)return null;
      const kinds=fields(tab.data).filter(part=>part.id===1),[kind]=kinds;
      if(kinds.length>1||(kind&&kind.wire!==0))return null;
      if(kind?.value===31n||kind?.value===33n){
        if(nativeKinds.has(kind.value))return null;
        nativeKinds.add(kind.value);
        tabs.push(tab.raw);
      }else{
        // Keep tab order and types. Only ordinary typed tabs may vary in their payload.
        tabs.push(kind?field(1,2,kind.raw):tab.raw);
      }
    }
    if(nativeKinds.size!==2)return null;
    return sha(Buffer.concat([template.raw,field(10,2,Buffer.concat(definitions)),field(6,2,Buffer.concat(tabs))]));
  }catch{
    return null;
  }
}

export function measuredSaveCapacity(root,{recognized,editorVersion,gilSchema,fileSha256}){
  if(!recognized||editorVersion!=='CNRELWin7.2.0'||gilSchema!==1)return {...unknownCapacity};
  const profileSha256=saveCapacityProfileSha256(root);
  const observation=observations.get(profileSha256);
  if(!observation)return {...unknownCapacity};
  const {observedUsage,sourceSha256}=observation;
  return {...unknownCapacity,status:'measured-profile',observedUsage,evidence:{
    kind:'official-panel-observation',sourceSha256,profileSha256,inputPanel:fileSha256===sourceSha256?'observed':'unknown',
  }};
}
