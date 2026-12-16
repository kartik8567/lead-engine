// Job kinds -> functions. Every Apps Script time trigger of the original is one schedule here (see SCHEDULES).
import { q } from '../db/pool.js';
import { syncSources } from '../ingest/sync.js';
import { ingestNewEvents } from '../engine/enrol.js';
import { processDue } from '../engine/drip.js';
import { rebuildClean } from '../clean/leadsClean.js';
import { bounceSweep } from '../suppression/bounces.js';
import { stopRequestsTick } from '../suppression/stopRequests.js';
import { nurtureTick } from '../nurture/tick.js';
import { buildAudience } from '../nurture/audience.js';
import { buildWaAudience } from '../nurture/waAudience.js';
import { waSendTemplate } from '../nurture/waSend.js';
import { capiTick } from '../capi/capi.js';
import { crmPush } from '../crm/push.js';
import { leadGuardTick, backupIfDue } from '../jobs/leadGuard.js';

export const HANDLERS = {
  'sync-sources': () => syncSources(),                    // LeadsToFinalDb + MetaFormToFinalDb (5 min)
  'engine-ingest': () => ingestNewEvents(),               // engine: new raw rows -> follow-ups
  'engine-tick': () => processDue(),                      // engine: send due drip steps
  'leads-clean': () => rebuildClean(),                    // LeadsClean (15 min)
  'lead-guard': () => leadGuardTick(),                    // LeadGuard rescue + watch (5 min)
  backup: (p) => backupIfDue({ force: Boolean(p?.force) }), // LeadGuard nightly backup
  'bounce-sweep': () => bounceSweep(),                    // EmailBounceGuard (30 min)
  'stop-requests': () => stopRequestsTick(),              // StopRequests (hourly)
  'nurture-tick': () => nurtureTick(),                    // Nurture (15 min)
  'nurture-audience': () => buildAudience(),
  'wa-audience': () => buildWaAudience(),                 // nurtureWaBuildLists
  'wa-send': (p) => waSendTemplate(p.template),           // nurtWaSendTemplate_ (scheduled by an admin)
  capi: () => capiTick(),                                 // MetaCapiLeads (5 min)
  'crm-push': () => crmPush(),                            // call queue -> CRM webhook
  cleanup: async () => ({
    jobs: (await q(`delete from jobs where status in ('done', 'dead') and coalesce(finished_at, created_at) < now() - interval '7 days'`)).rowCount,
    sessions: (await q('delete from sessions where expires_at < now()')).rowCount,
    otp: (await q(`delete from otp_codes where expires_at < now() - interval '1 day'`)).rowCount,
    rateKeys: (await q('delete from rate_keys where until < now()')).rowCount,
  }),
};

// name, cron (business time zone), job kind
export const SCHEDULES = [
  ['sync-sources', '*/5 * * * *', 'sync-sources'],
  ['engine-ingest', '*/5 * * * *', 'engine-ingest'],
  ['engine-tick', '*/5 * * * *', 'engine-tick'],
  ['lead-guard', '*/5 * * * *', 'lead-guard'],
  ['capi', '*/5 * * * *', 'capi'],
  ['crm-push', '*/5 * * * *', 'crm-push'],
  ['leads-clean', '*/15 * * * *', 'leads-clean'],
  ['nurture-tick', '*/15 * * * *', 'nurture-tick'],
  ['bounce-sweep', '*/30 * * * *', 'bounce-sweep'],
  ['stop-requests', '7 * * * *', 'stop-requests'],
  ['wa-audience', '20 * * * *', 'wa-audience'],
  ['backup', '30 2 * * *', 'backup'],
  ['cleanup', '45 3 * * *', 'cleanup'],
];
