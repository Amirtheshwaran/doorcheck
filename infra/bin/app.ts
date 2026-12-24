#!/usr/bin/env node
// Copyright (c) 2026 Amazon
// SPDX-License-Identifier: MIT-0
// Adapted for DoorCheck: one stack per stage (staging, prod).

import "dotenv/config";
import * as path from "path";
import * as dotenv from "dotenv";
import * as cdk from "aws-cdk-lib";
import { DoorCheckStack } from "../lib/doorcheck-stack";

// Load the project-root .env for the settings below. Secrets don't pass through here.
dotenv.config({ path: path.resolve(__dirname, "../../.env") });

// The example values from .env.example. Deploying with one of them left in
// would only fail later (at Ring or SES) with a less obvious error, so stop
// here instead. (Defined before the stack below, which reads it.)
const PLACEHOLDERS: Record<string, string> = {
  RING_CLIENT_ID: "your_client_id",
  SES_FROM_EMAIL: "noreply@your-verified-domain.com",
  SUPPORT_EMAIL: "support@your-domain.com",
};

const app = new cdk.App();
const stage = resolveStage();

new DoorCheckStack(app, `DoorCheck-${stage}`, {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION || process.env.AWS_REGION || "us-east-2",
  },
  stage,
  ringClientId: requireEnv("RING_CLIENT_ID"),
  sesFromEmail: requireEnv("SES_FROM_EMAIL"),
  supportEmail: requireEnv("SUPPORT_EMAIL"),
  listingUrl: optionalUrl("RING_LISTING_URL"),
});

// Which copy of the app to deploy. Staging and prod get separate stacks,
// tables, and URLs, so testing never touches real families' data.
function resolveStage(): string {
  const value = (process.env.DOORCHECK_STAGE || "staging").trim().toLowerCase();
  if (!/^[a-z][a-z0-9-]{0,19}$/.test(value)) {
    throw new Error(
      "DOORCHECK_STAGE must start with a letter and use only lowercase letters, numbers, and hyphens (for example staging or prod)."
    );
  }
  return value;
}

function optionalUrl(name: string): string {
  const value = process.env[name]?.trim() ?? "";
  if (value && !value.startsWith("https://")) throw new Error(`${name} must start with https://.`);
  return value;
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(
      `Missing ${name}. Copy .env.example to .env and fill in every value before deploying (see Setup in the README).`
    );
  }
  if (value === PLACEHOLDERS[name]) {
    throw new Error(
      `${name} is still the example value from .env.example. Replace it in .env (see Setup in the README).`
    );
  }
  return value;
}
