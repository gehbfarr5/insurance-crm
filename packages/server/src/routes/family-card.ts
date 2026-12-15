import {createHmac, randomBytes, randomUUID} from 'node:crypto';
import {familyCardFields, familyCardIssues, normalizeFamilyCard, type CreateCustomerInput,
  type FamilyCardFields} from '@insurance-crm/shared';
import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify';
import {z} from 'zod';
import {configuredJsonPrompt, intakeProviderStatus} from '../services/intake-model.js';
import {extractFamilyCard, FamilyCardModelError, FamilyCardOcrError} from '../services/family-card-semantic.js';
import {cardImage, MAX_IMAGE_STRING, seoulOcr} from '../services/family-card-ocr.js';
import type {ActorContext, CrmStore} from '../services/store.js';

const recognition = z.object({
  provider:z.enum(['custom','antigravity','deepseek']), image:z.string().max(MAX_IMAGE_STRING),
  full_image_authorized:z.literal(true), model_authorized:z.literal(true),
}).strict();
const check = z.object({draft_id:z.string().uuid(), fields:familyCardFields}).strict();
const readback = check.extend({review_id:z.string().uuid()});
const commit = readback.extend({review_status:z.literal('USER_CONFIRMED')});

type Review = {id:string; digest:string; submitted:boolean; customerId?:string};
type Ticket = {actor:string; expires:number; review?:Review; checking?:boolean};
const ttl = 30 * 60_000;

function settings(bearer:boolean) {
  const ocr = seoulOcr(process.env.CRM_FAMILY_CARD_OCR_CLI?.trim() ?? '');
  const approved = new Set(process.env.CRM_FAMILY_CARD_MODELS?.split(',').map(s=>s.trim()));
  const providers = intakeProviderStatus().filter(p => recognition.shape.provider.safeParse(p.id).success && approved.has(p.id) && p.configured)
    .map(({id,label})=>({id,label}));
  const enc = process.env.ID_VAULT_ENC_KEY_HEX, hmac = process.env.ID_VAULT_HMAC_KEY_HEX;
  const reason = !ocr ? '尚未连接百度手写识别服务，可先手动填写。'
    : !bearer ? '请先启用顾问登录。'
    : !enc || !hmac || enc === '00'.repeat(32) || hmac === '11'.repeat(32) || enc === hmac
      ? '尚未配置独立的证件加密服务。'
    : !providers.length ? '当前没有可用于家庭卡的语义模型，请检查模型连接。' : undefined;
  return {ocr, providers, reason};
}

function crmInput(fields:FamilyCardFields):CreateCustomerInput {
  const f = normalizeFamilyCard(fields);
  return {name:f.name, primary_phone:f.mobile, id_no:f.identity_number || null, gender:f.gender,
    address:f.address || null, birthday:f.birthday || null, birthday_source:f.birthday?'handwritten_card':'unknown',
    source_type:'family_card_ocr'};
}

async function verify(store:CrmStore, id:string, expected:CreateCustomerInput) {
  const {customer:c} = await store.getCustomer360(id);
  return c.id === id && c.status === 'active' && !c.deleted_at && c.source_type === expected.source_type &&
    c.name === expected.name && c.gender === expected.gender && c.primary_phone === expected.primary_phone &&
    c.phones.length === 1 && c.phones[0].is_primary && c.phones[0].label === 'mobile' &&
    c.phones[0].value === expected.primary_phone &&
    c.birthday === expected.birthday && c.birthday_source === expected.birthday_source &&
    c.address === expected.address && (expected.id_no
      ? c.id_no_checksum_ok === true && (await store.getDecryptedIdMap([id])).get(id) === expected.id_no
      : c.id_no_masked === null);
}

function stop(reply:FastifyReply, status:number, message:string) {
  return reply.code(status).send({message,write_state:'not_committed'});
}

export function registerFamilyCardRoutes(api:FastifyInstance, store:CrmStore,
  actorOf:(req:FastifyRequest)=>ActorContext, bearer:boolean) {
  // Only opaque IDs and keyed fingerprints survive a response. No card image,
  // OCR transcript or unconfirmed form fields in storage, URLs or ordinary logs.
  const tickets = new Map<string, Ticket>();
  const active = new Set<string>();
  const key = randomBytes(32);
  const digest = (f:FamilyCardFields) => createHmac('sha256',key).update(JSON.stringify(f)).digest('hex');
  const purge = () => {
    for (const [id, ticket] of tickets) if (ticket.expires <= Date.now()) tickets.delete(id);
  };
  api.register(async app => {
    const timer = setInterval(purge,60_000).unref();
    app.addHook('onClose',async()=>{clearInterval(timer);tickets.clear();});
    app.addHook('onRequest',async (_req,reply)=>{reply.header('Cache-Control','no-store');});
    app.addHook('preHandler',async(req, reply)=>{
      if (actorOf(req).actorType !== 'human') return stop(reply,403,'仅顾问可使用家庭卡。');
    });
    app.setErrorHandler((error,_req,reply)=>{
      const status = error instanceof Error && 'statusCode' in error ? error.statusCode : undefined;
      if (status === 413) return stop(reply,413,'图片过大，请重新选图。');
      if (status === 400) return stop(reply,400,'请求格式错误，请重新核对。');
      return reply.code(500).send({message:'家庭卡服务异常，请核对当前状态。'});
    });
    app.get('/status',async () => {
      const {reason,providers} = settings(bearer);
      return {enabled:!reason,reason,providers:reason ? [] : providers};
    });
    app.post('/recognize',{bodyLimit:MAX_IMAGE_STRING + 1024},async (req,reply) => {
      const input = recognition.safeParse(req.body);
      if (!input.success) return stop(reply,400,'请选好照片、模型并确认本次识别授权。');
      const {ocr,providers,reason} = settings(bearer);
      if (reason || !ocr) return stop(reply,503,reason ?? '识别服务未连接。');
      if (!providers.some(p=>p.id===input.data.provider)) return stop(reply,400,'请重新选择可用的语义模型。');
      const prompt = configuredJsonPrompt(input.data.provider);
      if (!prompt) return stop(reply,503,'所选模型已离线。');
      const image = cardImage(input.data.image);
      if (!image) return stop(reply,400,'家庭卡图片无效，请重拍或重新选择。');
      const actor = actorOf(req).actorId;
      purge();
      if (active.has(actor) || active.size >= 3 || tickets.size >= 500) return stop(reply,429,'识别任务繁忙，请稍后再试。');
      active.add(actor);
      try {
        const payload = await ocr(image);
        if (reply.raw.destroyed) return;
        const draft = await extractFamilyCard(payload,prompt);
        const draft_id = randomUUID();
        tickets.set(draft_id,{actor,expires:Date.now()+ttl});
        return {draft_id, ...draft,review_status:'PENDING_USER_CONFIRMATION'};
      } catch (err) {
        const message = err instanceof FamilyCardOcrError || err instanceof FamilyCardModelError
          ? err.message : '本次识别未完成，请检查服务连接。';
        return stop(reply,502,message);
      } finally { active.delete(actor); }
    });
    function owned(req:FastifyRequest, id:string) {
      const ticket = tickets.get(id);
      if (ticket && ticket.actor === actorOf(req).actorId && ticket.expires > Date.now()) return ticket;
    }
    app.post('/check',async (req,reply)=>{
      const parsed = check.safeParse(req.body);
      if (!parsed.success) return stop(reply,400,'请核对家庭卡字段。');
      const {draft_id,fields} = parsed.data;
      const ticket = owned(req,draft_id);
      if (!ticket) return stop(reply,410,'家庭卡已失效，请重新识别。');
      if (ticket.review?.submitted || ticket.checking) return reply.code(409).send({message:'正在处理，请先核实本次结果。'});
      ticket.review = undefined;
      const issue = familyCardIssues(fields)[0];
      if (issue) return stop(reply,422,issue);
      ticket.checking = true;
      try {
        const matches = await store.findFamilyCardDuplicates(crmInput(fields));
        const duplicates = matches.slice(0,20).map(c=>({id:c.id,name:c.name,phone_tail:c.primary_phone?.slice(-4)??null}));
        if (!matches.length) ticket.review = {id:randomUUID(),digest:digest(fields),submitted:false};
        return {duplicates,review_id:ticket.review?.id};
      } catch { return stop(reply,503,'查重未完成，请稍后重新查重。'); }
      finally { ticket.checking = false; }
    });
    async function finish(req:FastifyRequest, reply:FastifyReply, create:boolean) {
      const parsed = (create ? commit : readback).safeParse(req.body);
      if (!parsed.success) return stop(reply,400,'请逐项核对并明确确认建档。');
      const {draft_id,review_id,fields} = parsed.data;
      const ticket = owned(req,draft_id);
      if (!ticket) return reply.code(410).send({message:'核对记录已失效，请先在客户名单核实原档。'});
      const review = ticket.review;
      if (!review || review.id !== review_id || review.digest !== digest(fields)) {
        return stop(reply,409,'资料或查重结果已变化，请重新查重。');
      }
      const expected = crmInput(fields);
      if (create && !review.submitted) {
        const issue = familyCardIssues(fields)[0];
        if (issue) return stop(reply,422,issue);
        // Reserve before any await. Never replay a write whose outcome is unknown.
        review.submitted = true;
        ticket.expires = Date.now()+ttl;
        try {
          const result = await store.createCustomer(expected,actorOf(req));
          if (!result.created) {
            ticket.review = undefined;
            return stop(reply,409,'建档前发现已有客户，请重新查重并查看原档。');
          }
          review.customerId = result.customer.id;
        } catch {
          return reply.code(503).send({message:'建档结果未明，请在客户名单中核实，不要重复提交。'});
        }
      }
      if (!review.customerId) return reply.code(409).send({message:'暂未收到建档回执，请稍后回读或在名单中核实。'});
      try {
        if (await verify(store,review.customerId,expected)) return {customer_id:review.customerId};
      } catch {
        return reply.code(503).send({message:'已建档，暂时无法回读，请稍后再次核对。'});
      }
      return reply.code(409).send({message:'已建档，回读资料有差异，请在客户名单核实。'});
    }
    app.post('/commit',(req,reply)=>finish(req,reply,true));
    app.post('/readback',(req,reply)=>finish(req,reply,false));
  },{prefix:'/family-card'});
}
