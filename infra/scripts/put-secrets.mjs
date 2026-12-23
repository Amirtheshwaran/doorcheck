// Saves this stage's secrets from .env to SSM Parameter Store, encrypted.
// Run it before the first deploy and whenever a secret changes, then deploy
// again so running Lambdas pick up the new values. Prints names, never values.
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { SSMClient, PutParameterCommand } from "@aws-sdk/client-ssm";

const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(here, "../../.env") });

const REQUIRED = ["RING_CLIENT_SECRET", "RING_HMAC_SIGNING_KEY"];
const OPTIONAL = ["SESSION_SECRET", "VISIT_LINK_SIGNING_KEY"];

const stage = (process.env.DOORCHECK_STAGE || "staging").trim().toLowerCase();
const ssm = new SSMClient({ region: process.env.AWS_REGION || "us-east-2" });

function read(name) {
  const value = process.env[name]?.trim();
  return value && !value.startsWith("your_") ? value : undefined;
}

async function put(name, value, overwrite = true) {
  await ssm.send(
    new PutParameterCommand({
      Name: `/doorcheck/${stage}/${name}`,
      Value: value,
      Type: "SecureString",
      Overwrite: overwrite,
    })
  );
}

const missing = REQUIRED.filter((name) => !read(name));
if (missing.length) {
  console.error(`Set ${missing.join(", ")} in .env first.`);
  process.exit(1);
}

for (const name of [...REQUIRED, ...OPTIONAL]) {
  const value = read(name);
  if (!value) continue;
  await put(name, value);
  console.log(`${stage}: saved ${name}`);
}

// Created once and never replaced: stored Ring tokens can't be read without it.
try {
  await put("TOKEN_ENCRYPTION_KEY", crypto.randomBytes(32).toString("base64"), false);
  console.log(`${stage}: created TOKEN_ENCRYPTION_KEY`);
} catch (err) {
  if (err.name !== "ParameterAlreadyExists") throw err;
  console.log(`${stage}: kept the existing TOKEN_ENCRYPTION_KEY`);
}
