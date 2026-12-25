import { registerAssistantMcp } from './routes/assistant-mcp.js';
import { AgentService } from './services/agent-service.js';
import { AssistantConnectionsStore, type AssistantOptions } from './services/assistant-connections.js';
import type {Pool} from 'pg';
import {AppleDeliveryJournal} from './services/apple-deliveries.js';
import {ContactDeliveryWorker} from './services/contact-delivery.js';
import {CampaignDeliveryWorker} from './services/campaign-delivery.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { IdVault } from './crypto/id-vault.js';
import { createDbClient } from './db/client.js';
import { migrateCrmDatabase } from './db/migrate.js';
import { registerApiRoutes } from './routes/api.js';
import { registerHealthRoutes } from './routes/health.js';
import {CloudAppleNotes} from './services/apple-notes.js';
import {registerAppleNotesWorker} from './routes/apple-notes-worker.js';
import {registerIntakeWorkerRoutes} from './routes/intake-worker.js';
import { registerMcpRoute } from './routes/mcp.js';
import { CallAsrClient } from './services/call-recording.js';
import { HttpWeixinMcpClient, type WeixinMcpTransport } from './services/weixin-mcp-client.js';
import { WechatOpportunityService } from './services/wechat-opportunities.js';
import { type CardDavTransport, DirectIcloudCardDavClient } from './services/carddav-client.js';
import { type GoogleSyncOptions, GoogleSyncService } from './services/google-sync.js';
import { GoogleWriteGuard, PostgresWriteJournal } from './services/google-write-guard.js';
import { googleWritePilotSchema } from './services/google-write-pilot.js';
import {
  HttpIcloudMcpTransport,
  type IcloudMcpTransport,
  IcloudSyncService,
  NoopIcloudMcpTransport,
} from './services/icloud-sync.js';
import { KjgxWritebackService } from './services/kjgx-worker-api.js';
import { RemindersSyncService } from './services/reminders-sync.js';
import {PlannerIntake} from './services/planner-intake.js';
import {IntakeJournal} from './services/intake-journal.js';
import {configuredIntakeModel,configuredJsonPrompt,type IntakeModel,type JsonPrompt} from './services/intake-model.js';
import {AppleWorkCalendar,type WorkCalendar} from './services/work-calendar.js';
import { type CrmStore, InMemoryDemoStore, PostgresStore } from './services/store.js';

export interface BuildAppOptions {
  storage?: 'memory' | 'postgres';
  databaseUrl?: string;
  authMode?: 'bearer' | 'dev';
  agentKeys?: Record<string, string>;
  assistant?: AssistantOptions;
  expectedBundleHash?: string;
  icloudTransport?: IcloudMcpTransport;
  cardDav?: CardDavTransport;
  icloudContactsWriteEnabled?: boolean;
  icloudRemindersWriteEnabled?: boolean;
  remindersBridgeUrl?: string;
  remindersBridgeToken?: string;
  remindersFetch?: typeof fetch;
  remindersAutoSyncIntervalSec?: number;
  workCalendar?: WorkCalendar;
  calendarWriteEnabled?: boolean;
  calendarCreateEnabled?: boolean;
  contactBackgroundEnabled?: boolean;
  campaignBackgroundEnabled?: boolean;
  deliveryIntervalSeconds?: number;
  intakeModel?: IntakeModel;
  todayQueryPrompt?: JsonPrompt;
  notesWorkerToken?: string;
  notesBridgeUrl?: string;
  notesBridgeToken?: string;
  notesFetch?: typeof fetch;
  asrBridgeUrl?: string;
  asrBridgeToken?: string;
  asrFetch?: typeof fetch;
  weixinClient?: WeixinMcpTransport;
  weixinAutoScanIntervalSec?: number;
  googleSync?: GoogleSyncOptions;
  vault?: IdVault;
  logger?: boolean;
}

function parseAgentKeyMap(raw?: Record<string, string>): Map<string, string> {
  const map = new Map<string, string>();
  let source = raw;
  if (!source && process.env.AGENT_ACCESS_KEYS_JSON) {
    try {
      source = JSON.parse(process.env.AGENT_ACCESS_KEYS_JSON) as Record<string, string>;
    } catch {
      source = {};
    }
  }
  for (const [actorId, token] of Object.entries(source ?? {})) {
    if (token && token !== 'replace-me') {
      map.set(token, actorId);
    }
  }
  return map;
}

export async function buildApp(opts: BuildAppOptions = {}): Promise<{
  app: FastifyInstance;
  store: CrmStore;
  close: () => Promise<void>;
}> {
  const storage = opts.storage ?? (process.env.CRM_STORAGE === 'postgres' ? 'postgres' : 'memory');
  const authMode = opts.authMode ?? (process.env.AUTH_MODE === 'dev' ? 'dev' : 'bearer');
  const vault = opts.vault ?? IdVault.fromEnv();
  const keyMap = parseAgentKeyMap(opts.agentKeys);
  const configuredPilot = process.env.GOOGLE_WRITE_PILOT_JSON?.trim();
  const googleWriteMode: 'pilot' | 'production' =
    opts.googleSync?.writeMode ??
    (process.env.GOOGLE_WRITE_MODE?.trim().toLowerCase() === 'production' ? 'production' : 'pilot');
  const writePilot = googleWritePilotSchema.optional().parse(
    opts.googleSync?.writePilot ?? (configuredPilot ? JSON.parse(configuredPilot) : undefined),
  );
  const environmentWriteChannels = {
    contacts: opts.googleSync?.contactsWriteEnabled === undefined && process.env.GOOGLE_CONTACTS_WRITE_ENABLED === 'true',
    calendar: opts.googleSync?.calendarWriteEnabled === undefined && process.env.GOOGLE_CALENDAR_WRITE_ENABLED === 'true',
    tasks: opts.googleSync?.tasksWriteEnabled === undefined && process.env.GOOGLE_TASKS_WRITE_ENABLED === 'true',
  };
  const anyEnvironmentGoogleWrite =
    environmentWriteChannels.contacts || environmentWriteChannels.calendar || environmentWriteChannels.tasks;
  if (googleWriteMode === 'production') {
    if (anyEnvironmentGoogleWrite && authMode !== 'bearer') {
      throw new Error('Google 生产写入模式需要 bearer 鉴权模式');
    }
  } else {
    for (const channel of ['contacts', 'calendar', 'tasks'] as const) {
      if (environmentWriteChannels[channel] && !writePilot?.[channel]) {
        throw new Error(`Google ${channel} 写入开关需要 GOOGLE_WRITE_PILOT_JSON 中对应的试点范围`);
      }
    }
  }
  if (writePilot && (authMode !== 'bearer' || ![...keyMap.values()].includes(writePilot.actorId))) {
    throw new Error('Google 写入试点需要 bearer 模式和已配置的执行身份');
  }

  const campaignsBackground=opts.campaignBackgroundEnabled ?? process.env.ICLOUD_CAMPAIGN_BACKGROUND_ENABLED==='true';
  const contactsBackground=opts.contactBackgroundEnabled ?? process.env.ICLOUD_CONTACTS_BACKGROUND_ENABLED==='true';
  let poolForWork:Pool|undefined;
  let deliveries=new AppleDeliveryJournal();
  let store: CrmStore;
  let googleWriteGuard: GoogleWriteGuard | undefined;
  let intakeJournal=new IntakeJournal();
  let pgPoolEnd: (() => Promise<void>) | undefined;

  if (storage === 'postgres') {
    const connStr = opts.databaseUrl ?? process.env.DATABASE_URL;
    if (!connStr) {
      throw new Error('DATABASE_URL is required when CRM_STORAGE=postgres');
    }
    const { pool, db } = createDbClient(connStr);
    try {
      await migrateCrmDatabase(pool);
    } catch (error) {
      await pool.end();
      throw error;
    }
    poolForWork=pool;
    deliveries=new AppleDeliveryJournal(pool);
    store = new PostgresStore(db, vault,contactsBackground,campaignsBackground);
    googleWriteGuard = new GoogleWriteGuard(new PostgresWriteJournal(pool));
    intakeJournal=new IntakeJournal(pool);
    pgPoolEnd = () => pool.end();
  } else {
    store = new InMemoryDemoStore(vault,contactsBackground?deliveries:undefined,campaignsBackground?deliveries:undefined);
  }

  let icloudTransport = opts.icloudTransport;
  if (!icloudTransport) {
    const endpoint = process.env.ICLOUD_MCP_ENDPOINT;
    const accessKey = process.env.ICLOUD_ACCESS_KEY;
    if (endpoint && accessKey && !endpoint.includes('example.ts.net') && accessKey !== 'replace-me') {
      icloudTransport = new HttpIcloudMcpTransport(endpoint, accessKey);
    } else {
      icloudTransport = new NoopIcloudMcpTransport();
    }
  }

  const contactsWriteEnabled =
    opts.icloudContactsWriteEnabled ?? process.env.ICLOUD_CONTACTS_WRITE_ENABLED === 'true';
  const remindersWriteEnabled =
    opts.icloudRemindersWriteEnabled ?? process.env.ICLOUD_REMINDERS_WRITE_ENABLED === 'true';

  let cardDav = opts.cardDav;
  if (!cardDav) {
    const email = process.env.ICLOUD_ACCOUNT_EMAIL?.trim() ?? '';
    const appPassword = process.env.ICLOUD_CARDDAV_APP_PASSWORD?.trim() ?? '';
    if (email && appPassword && !email.includes('example.com') && appPassword !== 'replace-me') {
      cardDav = new DirectIcloudCardDavClient({ email, appPassword });
    }
  }

  const icloudSync = new IcloudSyncService(store, icloudTransport, {
    contactsWriteEnabled,
    remindersWriteEnabled,
    cardDav,
  });
  const remindersSync = new RemindersSyncService(store, {
    bridgeUrl: opts.remindersBridgeUrl ?? process.env.PYICLOUD_REMINDERS_BRIDGE_URL,
    bridgeToken: opts.remindersBridgeToken ?? process.env.PYICLOUD_REMINDERS_BRIDGE_TOKEN,
    writeEnabled: remindersWriteEnabled,
    fetchImpl: opts.remindersFetch,
    backgroundStartAt: process.env.ICLOUD_DELIVERY_START_AT,
  });
  icloudSync.setDeliveryJournal(deliveries);
  remindersSync.setDeliveryJournal(deliveries);
  const autoSyncSec =
    opts.remindersAutoSyncIntervalSec ?? Number(process.env.REMINDERS_AUTO_SYNC_INTERVAL_SEC ?? 0);
  if (Number.isFinite(autoSyncSec) && autoSyncSec >= 30) {
    remindersSync.startAutoSync(Math.trunc(autoSyncSec));
  }
  const googleSync = new GoogleSyncService(store, {
    clientId: opts.googleSync?.clientId ?? process.env.GOOGLE_CLIENT_ID,
    clientSecret: opts.googleSync?.clientSecret ?? process.env.GOOGLE_CLIENT_SECRET,
    refreshToken: opts.googleSync?.refreshToken ?? process.env.GOOGLE_REFRESH_TOKEN,
    enabled: opts.googleSync?.enabled ?? process.env.GOOGLE_SYNC_ENABLED === 'true',
    contactsWriteEnabled:
      opts.googleSync?.contactsWriteEnabled ?? process.env.GOOGLE_CONTACTS_WRITE_ENABLED === 'true',
    calendarWriteEnabled:
      opts.googleSync?.calendarWriteEnabled ?? process.env.GOOGLE_CALENDAR_WRITE_ENABLED === 'true',
    tasksWriteEnabled:
      opts.googleSync?.tasksWriteEnabled ?? process.env.GOOGLE_TASKS_WRITE_ENABLED === 'true',
    workCalendarName: opts.googleSync?.workCalendarName ?? process.env.GOOGLE_WORK_CALENDAR_NAME,
    birthdayCalendarName: opts.googleSync?.birthdayCalendarName ?? process.env.GOOGLE_BIRTHDAY_CALENDAR_NAME,
    clientGroupName: opts.googleSync?.clientGroupName ?? process.env.GOOGLE_CLIENT_GROUP_NAME,
    contactLookupWithinGroup: opts.googleSync?.contactLookupWithinGroup,
    taskListNames: opts.googleSync?.taskListNames,
    writeMode: googleWriteMode,
    writePilot,
    fetchImpl: opts.googleSync?.fetchImpl,
  }, googleWriteGuard);

  const kjgxService = new KjgxWritebackService(store, opts.expectedBundleHash ?? process.env.KJGX_EXPECTED_BUNDLE_HASH ?? '');
  await kjgxService.hydrateFromStore();

  let connections:AssistantConnectionsStore;
  try {
    connections=new AssistantConnectionsStore(opts.assistant,poolForWork,keyMap,authMode,[
      opts.notesWorkerToken,opts.notesBridgeToken,opts.remindersBridgeToken,process.env.CRM_INTAKE_WORKER_TOKEN,
      process.env.CRM_NOTES_WORKER_TOKEN,process.env.PYICLOUD_BRIDGE_TOKEN,process.env.ICLOUD_ACCESS_KEY,
      process.env.CRM_MODEL_KEY,process.env.CRM_DEEPSEEK_API_KEY,process.env.CRM_MODEL_WORKER_TOKEN,
      process.env.WEIXIN_MCP_TOKEN,
    ]);
  } catch(error) {
    remindersSync.stopAutoSync();
    if(pgPoolEnd)await pgPoolEnd();
    throw error;
  }
  const assistant={connections,service:new AgentService(store,poolForWork)};
  const app = Fastify({ logger: opts.logger ?? false });
  await app.register(cors, { origin: true });
  registerHealthRoutes(app, poolForWork);
  registerIntakeWorkerRoutes(app);
  const notesToken = (opts.notesWorkerToken ?? process.env.CRM_NOTES_WORKER_TOKEN ?? '').trim();
  if (notesToken && (notesToken === 'replace-me' || keyMap.has(notesToken) || notesToken === process.env.CRM_INTAKE_WORKER_TOKEN)) {
    throw new Error('Apple Notes requires its own work-machine credential');
  }
  const notesWorker = registerAppleNotesWorker(app, notesToken);

  const notesBridgeUrl=(opts.notesBridgeUrl ?? process.env.PYICLOUD_NOTES_BRIDGE_URL ?? '').trim();
  const notesBridgeToken=(opts.notesBridgeToken ?? process.env.PYICLOUD_NOTES_BRIDGE_TOKEN ?? '').trim();
  const legacyNotes=notesToken ? notesWorker : undefined;
  let notes:CloudAppleNotes | typeof legacyNotes = legacyNotes;
  if (notesBridgeUrl || notesBridgeToken) {
    const forbiddenTokens=[notesToken,'replace-me',opts.remindersBridgeToken,process.env.PYICLOUD_BRIDGE_TOKEN,
      process.env.PYICLOUD_REMINDERS_BRIDGE_TOKEN,process.env.CRM_INTAKE_WORKER_TOKEN];
    if (notesBridgeUrl && notesBridgeToken && !keyMap.has(notesBridgeToken) && !forbiddenTokens.includes(notesBridgeToken)) {
      notes=new CloudAppleNotes(notesBridgeUrl,notesBridgeToken,opts.notesFetch,legacyNotes);
    } else {
      app.log.warn('Notes bridge URL and a dedicated credential are required; Apple Notes is unavailable');
      notes=undefined;
    }
  }

  const email=process.env.ICLOUD_ACCOUNT_EMAIL?.trim(), appPassword=process.env.ICLOUD_CARDDAV_APP_PASSWORD?.trim();
  const calendar=opts.workCalendar ?? (email && appPassword && !email.includes('example.com') && appPassword!=='replace-me'
    ? new AppleWorkCalendar(email,appPassword) : undefined);
  const model:NonNullable<ConstructorParameters<typeof PlannerIntake>[0]['model']> =
    provider=>opts.intakeModel??configuredIntakeModel(provider);
  const calendarWrites=opts.calendarWriteEnabled??process.env.ICLOUD_CALENDAR_WRITE_ENABLED==='true';
  const campaignWorker=new CampaignDeliveryWorker(store,deliveries,calendar,campaignsBackground && calendarWrites);
  const contactWorker=new ContactDeliveryWorker(deliveries,store,cardDav,contactsWriteEnabled && contactsBackground);
  const interval=opts.deliveryIntervalSeconds ?? Number(process.env.ICLOUD_DELIVERY_INTERVAL_SEC ?? (storage==='postgres'?15:0));
  const planner=new PlannerIntake({store,journal:intakeJournal,calendar,cardDav,notes,deliveries,contactsWrite:contactsWriteEnabled,
    calendarCreate:opts.calendarCreateEnabled??process.env.ICLOUD_CALENDAR_CREATE_ENABLED==='true',
    calendarWrite:calendarWrites,reminders:remindersSync,model});
  planner.startQueue(interval);
  contactWorker.start(interval);
  campaignWorker.start(interval);
  const asrClient = new CallAsrClient({
    url: opts.asrBridgeUrl ?? process.env.CRM_ASR_BRIDGE_URL,
    token: opts.asrBridgeToken ?? process.env.CRM_ASR_BRIDGE_TOKEN,
    fetchImpl: opts.asrFetch,
  });
  const weixinClient = opts.weixinClient ?? new HttpWeixinMcpClient({
    url: process.env.WEIXIN_MCP_URL,
    token: process.env.WEIXIN_MCP_TOKEN,
  });
  const todayQueryPrompt = (preferred?: Parameters<typeof configuredJsonPrompt>[0]) =>
    opts.todayQueryPrompt ?? configuredJsonPrompt(preferred);
  const wechatOpportunities = new WechatOpportunityService({
    client: weixinClient,
    store,
    googleSync,
    pool: poolForWork,
    jsonPrompt: todayQueryPrompt,
  });
  const weixinScanInterval =
    opts.weixinAutoScanIntervalSec ?? Number(process.env.WEIXIN_AUTO_SCAN_INTERVAL_SEC ?? 0);
  if (Number.isFinite(weixinScanInterval) && weixinScanInterval >= 300) {
    wechatOpportunities.startAutoScan(weixinScanInterval);
  }
  registerApiRoutes(app, { assistant,store, icloudSync, remindersSync, googleSync, kjgxService, authMode, keyMap,planner, asrClient,
    wechatOpportunities, todayQueryPrompt,deliveries,intakeJournal,contactWorker,campaignWorker,pool:poolForWork });
  const { version: serverVersion } = JSON.parse(
    fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
  ) as { version: string };
  registerAssistantMcp(app, connections, assistant.service, serverVersion);
  registerMcpRoute(app, { store, icloudSync, remindersSync, googleSync, kjgxService, authMode, keyMap, planner, wechatOpportunities, serverVersion });

  // Serve built React PWA when present
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const webDist = path.resolve(__dirname, '../../web/dist');
  if (fs.existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist, prefix: '/' });
    app.setNotFoundHandler(async (req, reply) => {
      if (req.url.startsWith('/api/') || req.url.startsWith('/crm-mcp') || req.url.startsWith('/crm-agent-mcp') || req.url.startsWith('/.well-known/')) {
        return reply.code(404).send({ error: 'NOT_FOUND' });
      }
      return reply.sendFile('index.html');
    });
  }

  return {
    app,
    store,
    close: async () => {
      remindersSync.stopAutoSync();
      wechatOpportunities.stopAutoScan();
      await planner.stopQueue();
      await contactWorker.stop();
      await campaignWorker.stop();
      await app.close();
      if (pgPoolEnd) await pgPoolEnd();
    },
  };
}
