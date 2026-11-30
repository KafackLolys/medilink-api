const dotenv = require('dotenv');

dotenv.config({ quiet: true });

const required = [
  'DATABASE_URL',
  'SUPABASE_URL',
  'SUPABASE_PUBLISHABLE_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_STORAGE_BUCKET',
  'FIREBASE_PROJECT_ID',
  'FIREBASE_CLIENT_EMAIL',
  'FIREBASE_PRIVATE_KEY',
  'NOVU_API_BASE_URL',
  'NOVU_SECRET_KEY',
  'NOVU_WORKFLOW_ID',
];
const placeholderPattern = /your[-_ ]|placeholder|example|<[^>]+>/i;
const missing = required.filter((key) => {
  const value = process.env[key]?.trim();
  return !value || placeholderPattern.test(value);
});

const strict = process.env.VERCEL === '1' || process.argv.includes('--strict');
if (!strict) {
  console.log(
    'Vérification de déploiement ignorée hors Vercel. Utilisez `npm run deploy:check` pour la lancer explicitement.',
  );
  process.exit(0);
}

for (const key of ['DATABASE_URL']) {
  const value = process.env[key]?.trim();
  if (!value) continue;
  try {
    const url = new URL(value);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname) {
      missing.push(`${key} (URL PostgreSQL invalide)`);
    }
  } catch {
    missing.push(`${key} (URL PostgreSQL invalide)`);
  }
}

for (const key of ['SUPABASE_URL', 'NOVU_API_BASE_URL']) {
  const value = process.env[key]?.trim();
  if (!value) continue;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !url.hostname) missing.push(`${key} (URL HTTPS)`);
  } catch {
    missing.push(`${key} (URL invalide)`);
  }
}

if (process.env.FIREBASE_PRIVATE_KEY?.trim() &&
    !process.env.FIREBASE_PRIVATE_KEY.includes('PRIVATE KEY')) {
  missing.push('FIREBASE_PRIVATE_KEY (clé de compte de service invalide)');
}

if (missing.length > 0) {
  console.error(
    `Déploiement bloqué : variables MediLink API absentes ou exemples à configurer :\n- ${[...new Set(missing)].join('\n- ')}`,
  );
  process.exit(1);
}

console.log('Configuration de déploiement MediLink API vérifiée.');
