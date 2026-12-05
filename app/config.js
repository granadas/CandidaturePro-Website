// Configuration publique de l'application web.
// Cette clé est volontairement publishable. Ne jamais placer de clé service_role ici.
window.CANDIDATURE_PRO_CONFIG = Object.freeze({
  supabaseUrl: "https://jmzyomfflghwwrqceopm.supabase.co",
  supabasePublishableKey: "sb_publishable_8gtDlFx3bhIToi_1EyCFZw_1PIEPJeg",
  // Keep false until the server RPC migration, tests, and rollout permissions are approved.
  singleDeviceSessionsEnabled: false
});
