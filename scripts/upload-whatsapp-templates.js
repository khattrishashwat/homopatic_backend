/**
 * Bulk-create Meta WhatsApp Cloud API Utility templates from whatsapp-templates.meta.json.
 *
 * Usage:
 *   node scripts/upload-whatsapp-templates.js --status    # List existing Meta templates
 *   node scripts/upload-whatsapp-templates.js --dry-run   # Validate locally without calling POST
 *   node scripts/upload-whatsapp-templates.js             # Create any missing templates on Meta
 */

const fs = require('fs');
const path = require('path');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const TEMPLATES_FILE = path.resolve(__dirname, 'whatsapp-templates.meta.json');

function getConfig() {
  const wabaId = (process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || '').trim();
  const accessToken = (process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
  const rawVersion = (process.env.WHATSAPP_GRAPH_API_VERSION || 'v21.0').trim();
  const version = /^v\d+\.\d+$/.test(rawVersion) ? rawVersion : 'v21.0';
  return { wabaId, accessToken, version };
}

function loadTemplates() {
  const raw = fs.readFileSync(TEMPLATES_FILE, 'utf8');
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error('whatsapp-templates.meta.json must be a JSON array');
  }
  return parsed;
}

function validateTemplateShape(tpl) {
  if (!tpl || typeof tpl !== 'object') return 'Template entry must be an object';
  if (!tpl.name || !/^[a-z0-9_]+$/.test(tpl.name)) return `Invalid template name: ${tpl?.name}`;
  if (!tpl.language) return `Missing language for ${tpl.name}`;
  if (!tpl.category) return `Missing category for ${tpl.name}`;
  const body = Array.isArray(tpl.components) ? tpl.components.find((c) => c.type === 'BODY') : null;
  if (!body || !body.text) return `Missing BODY component for ${tpl.name}`;

  const placeholders = [...body.text.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
  const maxVar = placeholders.length ? Math.max(...placeholders) : 0;
  const exampleRow = body.example?.body_text?.[0] || [];
  if (maxVar !== exampleRow.length) {
    return `${tpl.name}: BODY has {{1}}..{{${maxVar}}} but example.body_text[0] has ${exampleRow.length} values`;
  }
  return null;
}

async function fetchExistingTemplates({ wabaId, accessToken, version }) {
  const existing = new Map();
  let nextUrl = `https://graph.facebook.com/${version}/${encodeURIComponent(
    wabaId
  )}/message_templates?fields=id,name,status,category,language,rejected_reason&limit=100`;

  while (nextUrl) {
    const res = await fetch(nextUrl, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(`Meta GET failed (${res.status}): ${data?.error?.message || JSON.stringify(data)}`);
    }
    for (const item of data.data || []) {
      existing.set(`${item.name}:${item.language}`, item);
    }
    nextUrl = data?.paging?.next || null;
  }

  return existing;
}

async function createMetaTemplate({ wabaId, accessToken, version }, tpl) {
  const url = `https://graph.facebook.com/${version}/${encodeURIComponent(wabaId)}/message_templates`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(tpl),
  });
  const data = await res.json();
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      error: data?.error?.error_user_msg || data?.error?.message || JSON.stringify(data),
      code: data?.error?.code,
      subcode: data?.error?.error_subcode,
    };
  }
  return { ok: true, id: data.id, status: data.status || 'PENDING', category: data.category };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run');
  const statusOnly = args.has('--status');

  const templates = loadTemplates();
  for (const tpl of templates) {
    const err = validateTemplateShape(tpl);
    if (err) {
      console.error(`Validation failed: ${err}`);
      process.exit(1);
    }
  }

  if (dryRun) {
    console.log(`Dry run OK: ${templates.length} templates validated from ${path.basename(TEMPLATES_FILE)}`);
    for (const tpl of templates) {
      const body = tpl.components.find((c) => c.type === 'BODY');
      const btn = tpl.components.find((c) => c.type === 'BUTTONS')?.buttons?.[0];
      console.log(`- ${tpl.name} (${tpl.language}, ${tpl.category}) | vars=${body.example.body_text[0].length} | btn=${btn?.url || 'none'}`);
    }
    return;
  }

  const config = getConfig();
  if (!config.wabaId || !config.accessToken) {
    console.error('Missing WHATSAPP_BUSINESS_ACCOUNT_ID or WHATSAPP_ACCESS_TOKEN in backend/.env');
    process.exit(1);
  }

  console.log(`Checking existing Meta templates for WABA ${config.wabaId} (${config.version})...`);
  const existing = await fetchExistingTemplates(config);

  if (statusOnly) {
    console.log(`Found ${existing.size} templates on Meta:`);
    for (const item of existing.values()) {
      const extra = item.rejected_reason ? ` | rejected_reason=${item.rejected_reason}` : '';
      console.log(`- ${item.name} (${item.language}) -> ${item.status} [${item.category}]${extra}`);
    }
    return;
  }

  let created = 0;
  let skipped = 0;
  let failed = 0;

  for (const tpl of templates) {
    const key = `${tpl.name}:${tpl.language}`;
    if (existing.has(key)) {
      const cur = existing.get(key);
      console.log(`[SKIP] ${tpl.name} (${tpl.language}) already exists -> status: ${cur.status}`);
      skipped += 1;
      continue;
    }

    const result = await createMetaTemplate(config, tpl);
    if (result.ok) {
      console.log(`[CREATED] ${tpl.name} (${tpl.language}) -> id=${result.id}, status=${result.status}`);
      created += 1;
    } else {
      console.error(`[FAILED] ${tpl.name} (${tpl.language}) -> (${result.status}) ${result.error}`);
      failed += 1;
    }
  }

  console.log(`\nSummary: created=${created}, skipped=${skipped}, failed=${failed}`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Error:', err.message);
  process.exit(1);
});
