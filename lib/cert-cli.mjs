// CLI entry points of the certificate commands (bin/exhumo.mjs loads this module only for them):
//   exhumo certify | check-cert | cert-notify. Their boolean flags are registered before argv is parsed.
import { BOOL } from "./args.mjs";
for (const k of ["all", "rebuild", "send", "force", "no-capsules", "from-capsules"]) BOOL.add(k);
export { cmdCertify, cmdCheckCert } from "./cert-run.mjs";
export { cmdCertNotify } from "./cert-notify.mjs";
