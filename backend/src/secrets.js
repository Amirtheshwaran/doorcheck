import { SSMClient, GetParametersByPathCommand } from "@aws-sdk/client-ssm";

/**
 * Loads secrets from SSM Parameter Store at startup.
 *
 * `npm run secrets` saves each one as an encrypted parameter named
 * <SECRETS_PATH>/<NAME>, for example /doorcheck/staging/RING_CLIENT_SECRET.
 * They're copied into process.env, so the rest of the code reads them the same
 * way locally and on AWS. A value that's already set wins, which lets .env
 * override a single secret in local dev.
 */

const REQUIRED = ["RING_CLIENT_SECRET", "RING_HMAC_SIGNING_KEY", "TOKEN_ENCRYPTION_KEY", "VAPID_PRIVATE_KEY"];

export async function loadSecrets({ env = process.env, client } = {}) {
  const path = env.SECRETS_PATH;
  if (path && REQUIRED.some((name) => !env[name])) {
    const ssm = client || new SSMClient({ region: env.AWS_REGION || "us-east-2" });
    let NextToken;
    do {
      const page = await ssm.send(
        new GetParametersByPathCommand({ Path: path, WithDecryption: true, NextToken })
      );
      for (const { Name, Value } of page.Parameters || []) {
        const name = Name.slice(path.length + 1);
        if (!env[name]) env[name] = Value;
      }
      NextToken = page.NextToken;
    } while (NextToken);
  }

  const missing = REQUIRED.filter((name) => !env[name]);
  if (missing.length) {
    throw new Error(`Missing ${missing.join(", ")}. Run \`npm run secrets\` for this stage.`);
  }
}
