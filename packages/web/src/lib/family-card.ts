import { FAMILY_CARD_MAX_BYTES, FAMILY_CARD_MAX_SIDE, type FamilyCardFields } from '@insurance-crm/shared';
import { req } from '../api.js';

type FamilyCardStatus = { enabled:boolean; reason?:string; providers:{id:string;label:string}[] };
type FamilyCardDraft = { draft_id:string; fields:FamilyCardFields; warnings:string[] };
type FamilyCardMatch = { id:string; name:string; phone_tail:string|null };
type FamilyCardCheck = { duplicates:FamilyCardMatch[]; review_id?:string };
type Receipt = { customer_id:string };

const root = 'api/v1/family-card/';
function post<T>(route:string, body:object, signal = AbortSignal.timeout(30_000)) {
  return req<T>(root + route, {method:'POST', body:JSON.stringify(body), cache:'no-store', signal});
}

export const familyCardApi = {
  status: () => req<FamilyCardStatus>(root + 'status', {cache:'no-store',signal:AbortSignal.timeout(30_000)}),
  recognize(image:string, provider:string, signal:AbortSignal) {
    return post<FamilyCardDraft>('recognize', {image, provider, full_image_authorized:true, model_authorized:true},
      AbortSignal.any([signal, AbortSignal.timeout(220_000)]));
  },
  check: (draft_id:string, fields:FamilyCardFields) => post<FamilyCardCheck>('check', {draft_id, fields}),
  commit: (draft_id:string, review_id:string, fields:FamilyCardFields) =>
    post<Receipt>('commit', {draft_id,review_id,fields,review_status:'USER_CONFIRMED'}),
  readback: (draft_id:string, review_id:string, fields:FamilyCardFields) =>
    post<Receipt>('readback', {draft_id,review_id,fields}),
};

// Render the entire oriented photo on white, including the address continuation.
// The JPEG sent for recognition is exactly the preview, without camera EXIF.
export async function prepareFamilyCard(file:File):Promise<string> {
  if (!/^image\/(?:jpeg|png|webp|heic|heif)$/i.test(file.type) || !file.size) {
    throw new Error('请选择一张 JPG、PNG、WebP 或设备支持的 HEIC 家庭卡照片。');
  }
  if (file.size > 32 * 1024 * 1024) throw new Error('原图超过 32 MB，请重新选择。');
  const image = new Image();
  const url = URL.createObjectURL(file);
  try {
    image.src = url;
    try { await image.decode(); } catch { throw new Error('浏览器无法打开这张照片，请转成 JPG 或 PNG。'); }
    const width = image.naturalWidth, height = image.naturalHeight;
    if (Math.min(width,height) < 64 || width * height > 50_000_000) {
      throw new Error('请使用短边至少 64 像素、总像素不超过 5000 万的清晰照片。');
    }
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d',{alpha:false});
    if (!ctx) throw new Error('浏览器无法处理这张照片，请更换设备。');
    // A conservative bound keeps the full canvas usable on mobile devices.
    let scale = Math.min(1,FAMILY_CARD_MAX_SIDE/Math.max(width,height),Math.sqrt(15_000_000/(width*height)));
    for (let pass = 0; pass < 5; pass++) {
      canvas.width = Math.round(width*scale);
      canvas.height = Math.round(height*scale);
      if (Math.min(canvas.width,canvas.height) < 64) break;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0,0,canvas.width,canvas.height);
      ctx.drawImage(image,0,0,canvas.width,canvas.height);
      const jpg = canvas.toDataURL('image/jpeg',pass ? 0.89 : 0.95);
      if (!jpg.startsWith('data:image/jpeg;base64,')) throw new Error('照片处理失败，请重新选图。');
      const padding = jpg.endsWith('==') ? 2 : jpg.endsWith('=') ? 1 : 0;
      const bytes = (jpg.length - 'data:image/jpeg;base64,'.length) * 3/4 - padding;
      if (bytes <= FAMILY_CARD_MAX_BYTES) return jpg;
      scale *= 0.84;
    }
    throw new Error('无法在保留整张卡片的前提下处理此图，请重新拍摄。');
  } finally {
    URL.revokeObjectURL(url);
  }
}
