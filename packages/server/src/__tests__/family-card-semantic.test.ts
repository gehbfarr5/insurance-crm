import {describe, expect, it, vi} from 'vitest';
import {extractFamilyCard, FamilyCardModelError, FamilyCardOcrError} from '../services/family-card-semantic.js';

const sampleId = ['110105', '19491231', '002X'].join('');
const fields = {
  name:'林样例', gender:'女', mobile:'13800000001', identity_number:sampleId,
  birthday:'1949-12-31', address:'示例村第3组1号',
};
const evidence = {name:[1],gender:[2],mobile:[3],identity_number:[4],birthday:[5],address:[6,7]};
const model = {...fields,review_status:'PENDING_USER_CONFIRMATION',primary_confirmed:true,evidence};
const lines = [
  '投保人姓名：林样例','性别：□男 ☑女','手机：+86 138-0000-0001','身份证号：'+sampleId,
  '生日：1949年12月31日','常住地址：示例村','第3组1号','单位地址：公司路','保费：123元',
  '家庭成员','配偶：林家属','13900000002',
];
const ocr = (rows=lines) => ({ok:true,words_result:rows.map(words=>({words})),words_result_num:rows.length});
const extract = (patch:object={},rows=lines) => extractFamilyCard(ocr(rows),async()=>JSON.stringify({...model,...patch}));

describe('family card semantic review',()=>{
  it('sends numbered, bounded OCR geometry and candidates to the model, then returns only six fields and review warnings',async()=>{
    const location = {left:0,top:10,width:50,height:12};
    const data = {...ocr(),log_id:'opaque-log',image:'unrelated-image'};
    const extra = {location,probability:{min:0.96,average:0.99,variance:0.01},
      chars:[{char:'林',location,candidates:[{word:'林',prob:'0.99'}]}]};
    Object.assign(data.words_result[0],extra,{notes:'unrelated-notes'});
    const prompt = vi.fn(async (instructions:string,text:string)=>{
      expect(instructions).toContain('主客户');
      expect(instructions).toContain('不得从身份证');
      expect(instructions).toContain('PENDING_USER_CONFIRMATION');
      expect(JSON.parse(text).blocks[0]).toMatchObject({...extra,id:1,words:lines[0]});
      expect(text).not.toMatch(/opaque-log|unrelated|林家属|13900000002|公司路|123元/);
      return JSON.stringify(model);
    });
    expect(await extractFamilyCard(data,prompt)).toEqual({fields,warnings:[]});
    expect(prompt).toHaveBeenCalledOnce();
  });

  it('keeps handwritten values with separate label blocks and semantically joined address fragments',async()=>{
    const rows = [...lines.slice(0,7),'出生日期','1949.12.31','手机','138','0000','0001'];
    const draft = await extract({evidence:{...evidence,birthday:[8,9],mobile:[10,11,12,13]}},rows);
    expect(draft.fields).toEqual(fields);
  });

  it('clears every candidate when the main customer is unclear, a relative or a model invention',async()=>{
    for(const patch of [{primary_confirmed:false},{name:'林家属',evidence:{...evidence,name:[11]}},{name:'林样'}]){
      const draft = await extract(patch);
      expect(draft.fields).toEqual({name:'',gender:'未知',mobile:'',identity_number:'',birthday:'',address:''});
      expect(draft.warnings.join('')).toContain('主客户');
    }
  });

  it('leaves a missing phone for manual review and excludes a relative’s number',async()=>{
    for (const patch of [{mobile:'',evidence:{...evidence,mobile:[]}},
      {mobile:'13900000002',evidence:{...evidence,mobile:[12]}}]){
      const draft = await extract(patch);
      expect(draft.fields.mobile).toBe('');
      expect(draft.fields.name).toBe(fields.name);
      expect(draft.warnings.join('')).toContain('手机');
    }
  });

  it('isolates a relative’s split fields even without a family table header',async()=>{
    const rows=['投保人姓名：林样例','配偶手机','13800000009','被保险人身份证号',sampleId,'受益人姓名','雷样本'];
    const draft=await extractFamilyCard(ocr(rows),async(_rules,text)=>{
      expect(text).not.toMatch(/13800000009|002X|雷样本/);
      return JSON.stringify({...model,mobile:'13800000009',evidence:{...evidence,mobile:[3],identity_number:[5]}});
    });
    expect(draft.fields).toMatchObject({name:'林样例',mobile:'',identity_number:''});
    const wrong=await extract({name:'雷样本',evidence:{...evidence,name:[7]}},rows);
    expect(wrong.fields.name).toBe('');
  });

  it('requires name, mobile and ID labels even when an unlabelled value looks valid',async()=>{
    const rows=['投保人姓名：林样例','林样本','13800000001',sampleId,'主客户手机','13800000001'];
    const draft=await extract({},rows);
    expect(draft.fields).toMatchObject({mobile:'',identity_number:''});
    expect((await extract({name:'林样本',evidence:{...evidence,name:[2]}},rows)).fields.name).toBe('');
    expect((await extract({evidence:{...evidence,mobile:[5,6]}},rows)).fields.mobile).toBe(fields.mobile);
  });

  it('rejects ungrounded data and partial addresses, ignoring candidate characters as proof',async()=>{
    const data = ocr();
    Object.assign(data.words_result[5],{chars:[{char:'村',candidates:[{word:'镇',prob:'0.01'}]}]});
    for(const address of ['示例村','示例镇第3组1号','示例村第3组11号']){
      const draft = await extractFamilyCard(data, async()=>JSON.stringify({...model,address,mobile:'13800000002',identity_number:sampleId.slice(0,-1)+'1'}));
      expect(draft.fields).toMatchObject({address:'',mobile:'',identity_number:''});
      expect(draft.warnings.join('')).toContain('地址');
    }
  });

  it('never borrows an address from work or a value from policy data',async()=>{
    for(const [address,id] of [['公司路',8],['123元',9]] as const){
      const draft = await extract({address,evidence:{...evidence,address:[id]}});
      expect(draft.fields.address).toBe('');
    }
    const rows=[...lines.slice(0,7),'工作地址','示例工业园'];
    const draft=await extract({address:'示例工业园',evidence:{...evidence,address:[9]}},rows);
    expect(draft.fields.address).toBe('');
  });

  it('does not infer a birthday from an ID, an unrelated date, missing evidence or a nonexistent day',async()=>{
    for(const [birthday,ids] of [['1949-12-31',[4]],['1949-12-31',[8]],['1949-12-31',[]],['1949-02-30',[9]]] as const){
      const rows=[...lines.slice(0,7),'投保日期：1949-12-31','生日：1949/2/30'];
      const draft = await extract({birthday,evidence:{...evidence,birthday:ids}},rows);
      expect(draft.fields.birthday).toBe('');
      expect(draft.fields.identity_number).toBe(sampleId);
    }
  });

  it('requires a single explicit gender checkmark, even for a checksum-valid ID',async()=>{
    for(const gender of ['性别：男 女','性别：女','性别：☑男 ☑女','性别：男√女','性别：☑男 □女']){
      const rows=[...lines]; rows[1]=gender;
      expect((await extract({},rows)).fields.gender).toBe('未知');
    }
  });

  it('accepts a complete date in birthday boxes, but leaves an ambiguous digit sequence blank',async()=>{
    const rows = [...lines]; rows[4]='出生年月日：19491231';
    expect((await extract({},rows)).fields.birthday).toBe('1949-12-31');
    rows[4]='出生年月日：1949112';
    expect((await extract({birthday:'1949-11-02'},rows)).fields.birthday).toBe('');
  });

  it('uses vertical geometry when a family section is listed before the main customer',async()=>{
    const rows=['家庭成员','投保人姓名：林样例','13900000002'];
    const payload=ocr(rows);
    for(const [index,top] of [200,20,235].entries()){
      Object.assign(payload.words_result[index],{location:{left:10,top,width:100,height:20}});
    }
    const draft=await extractFamilyCard(payload,async()=>JSON.stringify({...model,mobile:'13900000002',
      evidence:{...evidence,name:[2],mobile:[3]}}));
    expect(draft.fields.name).toBe('林样例');
    expect(draft.fields.mobile).toBe('');
  });

  it('flags gender and explicit date conflicts without replacing either from the ID',async()=>{
    const rows=[...lines]; rows[1]='男√ 女□'; rows[4]='生日：1949-12-03';
    const draft=await extract({gender:'男',birthday:'1949-12-03'},rows);
    expect(draft.fields).toMatchObject({gender:'男',birthday:'1949-12-03'});
    expect(draft.warnings.join('')).toContain('性别');
    expect(draft.warnings.join('')).toContain('生日');
  });

  it('requires visual review if a top character candidate differs from the recognized glyph',async()=>{
    const data = ocr();
    Object.assign(data.words_result[0],{chars:[{char:'林',candidates:[{word:'朱',prob:0.87}]}]});
    const draft=await extractFamilyCard(data,async()=>JSON.stringify(model));
    expect(draft.fields.name).toBe('林样例');
    expect(draft.warnings.join('')).toContain('姓名');
  });

  it('flags weak confidence only on referenced lines, without echoing their values',async()=>{
    const data=ocr();
    Object.assign(data.words_result[6],{probability:{min:0.28,average:0.92}});
    const draft=await extractFamilyCard(data,async()=>JSON.stringify(model));
    expect(draft.warnings.join('')).toContain('地址');
    expect(draft.warnings.join('')).not.toContain('第3组');
  });

  it('fails before model invocation for malformed, empty or oversized OCR replies',async()=>{
    const prompt=vi.fn(async()=>JSON.stringify(model));
    for(const payload of [null,{...ocr(),ok:false},ocr([]),ocr([' ']),ocr(['文'.repeat(3000)]),
      {...ocr(),words_result_num:1},ocr(Array(1025).fill('行')),
      {ok:true,words_result:[{words:'样例',probability:{average:1.1}}]},
      {ok:true,words_result:[{words:'样例',location:{left:-1}}]},
      {ok:true,words_result:[{words:'样例',chars:[{char:'样',candidates:[{}]}]}]}]){
      await expect(extractFamilyCard(payload,prompt)).rejects.toBeInstanceOf(FamilyCardOcrError);
    }
    expect(prompt).not.toHaveBeenCalled();
  });

  it('fails on malformed or privileged model replies and does not forward provider details',async()=>{
    for(const raw of ['{','{}',JSON.stringify({...model,review_status:'USER_CONFIRMED'}),
      JSON.stringify({...model,action:'create'}),JSON.stringify({...model,evidence:{...evidence,name:['1']}})]){
      await expect(extractFamilyCard(ocr(),async()=>raw)).rejects.toBeInstanceOf(FamilyCardModelError);
    }
    await expect(extractFamilyCard(ocr(),async()=>{throw new Error('provider-private')})).rejects.not.toThrow('provider-private');
  });
});
