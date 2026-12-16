// Branding as a setting: every brand string, colour, sender name, course and campaign name comes from one JSON
// file (BRAND_CONFIG, default config/brand.json). Swap the file and the assets folder to rebrand the product.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

const course = z.object({
  code: z.string(), name: z.string(), short: z.string(), tagMatch: z.string().default(''),
  path: z.string().default('/'), nextBatch: z.string().default(''), both: z.boolean().default(false),
});
const profile = z.object({
  match: z.string(), also: z.string().optional(), not: z.string().optional(), tag: z.string(),
  course: z.string().default(''), code: z.string().default(''), campaign: z.string(), content: z.string(), label: z.string().default(''),
});
const schema = z.object({
  name: z.string(), shortName: z.string(), tagline: z.string().default(''), siteUrl: z.string(), logo: z.string(),
  colors: z.record(z.string(), z.string()), address: z.string(), timezone: z.string(), teamDomain: z.string(),
  teamEmails: z.array(z.string()).default([]), testInbox: z.array(z.string()).default([]), testWhatsApp: z.string(),
  email: z.object({ fromName: z.string(), fromAddress: z.string(), replyTo: z.string(), teamAlertsTo: z.string(),
    senderBySet: z.record(z.string(), z.string()).default({}) }),
  counsellorWhatsApp: z.string(),
  home: z.object({ country: z.string(), dialCode: z.string(), iso: z.string(), mobileRegex: z.string() }),
  regions: z.array(z.object({ code: z.string(), label: z.string(), timezone: z.string(), sendTime: z.string(),
    default: z.boolean().optional(), countries: z.array(z.string()).optional() })).min(1),
  mainCourse: z.string(),
  courses: z.array(course).min(1),
  courseRules: z.array(z.tuple([z.string(), z.string()])),
  allowedFormTags: z.array(z.string()),
  webinarTags: z.array(z.string()),
  datedWebinarTags: z.array(z.string()).default([]),
  actionLabels: z.record(z.string(), z.string()).default({}),
  adFormProfiles: z.array(profile).default([]),
  adFormDefault: z.object({ tag: z.string(), campaign: z.string(), content: z.string() }),
  capi: z.object({ since: z.string(), until: z.string(), confirmedTagRegex: z.string(), eventIdPrefix: z.string() }),
  crm: z.object({ name: z.string() }),
  waTemplates: z.record(z.string(), z.object({ segment: z.string(), category: z.enum(['UTILITY', 'MARKETING']),
    webinar: z.boolean(), lang: z.string(), image: z.string().optional(), text: z.string(), copyCode: z.string().optional() })),
});

let cached;
export function loadBrand(file = process.env.BRAND_CONFIG || 'config/brand.json') {
  const raw = JSON.parse(readFileSync(resolve(file), 'utf8'));
  const b = schema.parse(raw);
  // compiled helpers
  b.courseRulesCompiled = b.courseRules.map(([re, code]) => [new RegExp(re, 'i'), code]);
  b.adFormProfilesCompiled = b.adFormProfiles.map((p) => ({
    ...p, matchRe: new RegExp(p.match, 'i'), alsoRe: p.also ? new RegExp(p.also, 'i') : null, notRe: p.not ? new RegExp(p.not, 'i') : null,
  }));
  b.homeMobileRe = new RegExp(b.home.mobileRegex);
  b.capiConfirmedRe = new RegExp(b.capi.confirmedTagRegex);
  b.courseByCode = Object.fromEntries(b.courses.map((c) => [c.code.toUpperCase(), c]));
  return b;
}

export function brand() {
  if (!cached) cached = loadBrand();
  return cached;
}
