import { describe, expect, it } from 'vitest';
import { importBatch, previewImport } from '../import-preview.js';

describe('local staging preview', () => {
  it('reads TSV and quoted CSV with multiline notes and optional field order', async()=>{
    const rows=previewImport('\ufeff电话,姓名,备注,地址\r\n+86 13800000000,合成甲,"保单,检视\n周五","地址""1"""');
    expect(rows[0]!.draft).toEqual({name:'合成甲',primary_phone:'13800000000',address:'地址"1"',note:'保单,检视\n周五'});
    const table=previewImport('合成甲\t13800000000\t区县\t备注\n合成乙\t\t地址');
    expect(table[1]!.warnings).toEqual(['电话待补']);
    expect(await importBatch(rows)).toBe(await importBatch(structuredClone(rows)));
    expect(await importBatch(rows)).not.toBe(await importBatch(table));
  });
  it('quarantines ambiguous numbers, duplicate rows and malformed data',()=>{
    const rows=previewImport('甲，13800000000\n乙，13800000000\n丙，13900000000\n丙，13900000000\n丁，错误电话');
    expect(rows.map(r=>r.blocked)).toEqual([true,true,false,true,true]);
    expect(()=>previewImport('姓名,未知列\n甲,不要静默遗漏')).toThrow();
    expect(()=>previewImport('甲,13800000000,,"未闭合')).toThrow();
  });
});
